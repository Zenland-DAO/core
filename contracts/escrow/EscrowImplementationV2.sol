// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IEscrowV2} from "../interfaces/IEscrowV2.sol";
import {EscrowTypesV2} from "../libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowErrorsV2} from "../libraries/EscrowErrorsV2.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";
import {EscrowEventsV2} from "../libraries/EscrowEventsV2.sol";

/**
 * @title EscrowImplementationV2
 * @author Zenland
 * @notice One deal between a buyer and a seller, as an EIP-1167 clone made by EscrowFactoryV2.
 *         Full specification: docs/v2-spec.md.
 *
 *   offer ──acceptOffer──► ACTIVE
 *   order, seller set ──► PENDING ──accept──► ACTIVE              (held fees paid out)
 *                            └──decline / cancelExpired──► REFUNDED (amount + held fees back)
 *   order, no seller ───► OPEN ──assignSeller──► ACTIVE           (held fees paid out)
 *                            └──cancelOrder──► REFUNDED            (amount + held fees back)
 *   ACTIVE ─confirmFulfillment─► FULFILLED ─sellerClaim (after protection)─► RELEASED
 *   ACTIVE/FULFILLED/DISPUTED/AGENT_INVITED ─release (buyer only)─► RELEASED
 *   ACTIVE/FULFILLED ─openDispute─► DISPUTED ─inviteAgent─► AGENT_INVITED ─agentResolve (before deadline)─► AGENT_RESOLVED
 *   AGENT_INVITED ─claimAgentTimeout (after deadline)─► DISPUTED (agent cleared: "locked")
 *   committed, non-terminal ─sellerRefund─► REFUNDED; ─proposeSplit + approveSplit─► SPLIT
 *
 * Invariants (each has a test in test/solidity/EscrowImplementationV2.t.sol):
 * - Solvency: while non-terminal, token.balanceOf(this) >= amount + heldProtocolFee + heldAssignmentFee.
 * - Held fees leave the escrow exactly once: to treasury/agent when the seller commits, or back to the buyer.
 * - No registry call anywhere: any address can be the agent; its power ends at the agent deadline.
 * - No payout direction is chosen by arguments: release() is buyer-only, sellerClaim() pays the caller.
 * - No immutables, no constructor arguments: the same bytecode and CREATE2 address on every chain.
 */
contract EscrowImplementationV2 is Initializable, ReentrancyGuardUpgradeable, IEscrowV2 {
    using SafeERC20 for IERC20;

    uint256 private constant BPS_DENOMINATOR = 10000;
    /// @notice Agent fee cap per fee, same as the v1 registry's MAX_ALLOWED_FEE_BPS. The factory checks it too.
    uint256 public constant MAX_AGENT_FEE_BPS = 1000;
    uint256 public constant MAX_NOTE_LENGTH = 280;
    bytes32 public constant ROLE_OFFER = keccak256("zenland.v2.offer");
    bytes32 public constant ROLE_ORDER = keccak256("zenland.v2.order");

    // Parties
    address public buyer;
    address public seller; // 0 while OPEN
    address public agent;  // cleared by claimAgentTimeout

    // Terms
    address public token;
    uint256 public amount;
    uint256 public buyerProtectionTime;
    bytes32 public termsHash;
    uint256 public agentDisputeFeeBps;
    bytes32 public role;

    // State
    EscrowTypesV2.EscrowState public state;
    uint256 public fundedAt;
    uint256 public fulfilledAt;
    uint256 public sellerAcceptTimeSnapshot;
    uint256 public sellerAcceptDeadline; // 0 = no deadline (OPEN, offers, or sellerAcceptTime 0)
    uint256 public agentInvitedAt;
    uint256 public agentResponseTimeSnapshot;

    // Fees held until the seller commits (orders only)
    address public treasury;
    uint256 public heldProtocolFee;
    uint256 public heldAssignmentFee;

    // Split (as v1)
    bool public buyerApprovedSplit;
    bool public sellerApprovedSplit;
    uint256 public proposedBuyerBps;
    uint256 public proposedSellerBps;
    address public splitProposer;

    // Orders
    mapping(address => bool) public applied;

    // Refs
    address public factory;

    modifier onlyBuyer() {
        if (msg.sender != buyer) revert EscrowErrors.Escrow__NotBuyer();
        _;
    }

    /// @dev While OPEN, seller is 0; msg.sender is never 0, so this can't pass then.
    modifier onlySeller() {
        if (msg.sender != seller) revert EscrowErrors.Escrow__NotSeller();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert EscrowErrors.Escrow__NotAgent();
        _;
    }

    modifier onlyParty() {
        if (msg.sender != buyer && msg.sender != seller) revert EscrowErrors.Escrow__NotParty();
        _;
    }

    modifier inState(EscrowTypesV2.EscrowState required) {
        if (state != required) revert EscrowErrors.Escrow__InvalidState(uint8(state), _stateName(required));
        _;
    }

    /// @dev The seller is bound and the deal is not over: everything except PENDING, OPEN and the terminal states.
    modifier committedNotTerminal() {
        EscrowTypesV2.EscrowState s = state;
        if (_isTerminal(s)) revert EscrowErrors.Escrow__AlreadyFinalized();
        if (s == EscrowTypesV2.EscrowState.PENDING || s == EscrowTypesV2.EscrowState.OPEN) {
            revert EscrowErrors.Escrow__InvalidState(uint8(s), "ACTIVE or later");
        }
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @inheritdoc IEscrowV2
    function escrowApiVersion() external pure returns (uint256) {
        return 2;
    }

    /// @inheritdoc IEscrowV2
    /// @dev Called by the factory in the clone's creation transaction, after the funds arrived. The factory checks
    ///      the terms; this re-checks only what would break the escrow's own rules, and the solvency rule.
    function initialize(EscrowTypesV2.EscrowInitParams calldata p) external initializer {
        __ReentrancyGuard_init();

        bool isOffer = p.role == ROLE_OFFER;
        if (!isOffer && p.role != ROLE_ORDER) revert EscrowErrorsV2.Escrow__BadInitParams();
        if (isOffer && (p.heldProtocolFee != 0 || p.heldAssignmentFee != 0)) revert EscrowErrorsV2.Escrow__BadInitParams();
        if (p.buyer == address(0) || p.token == address(0) || (isOffer && p.seller == address(0))) {
            revert EscrowErrorsV2.Escrow__BadInitParams();
        }
        if (p.heldAssignmentFee != 0 && p.agent == address(0)) revert EscrowErrorsV2.Escrow__BadInitParams();
        if (p.heldProtocolFee != 0 && p.treasury == address(0)) revert EscrowErrorsV2.Escrow__BadInitParams();
        if (p.agentDisputeFeeBps > MAX_AGENT_FEE_BPS) revert EscrowErrors.Escrow__InvalidAgentFee(p.agentDisputeFeeBps);

        uint256 needed = p.amount + p.heldProtocolFee + p.heldAssignmentFee;
        uint256 balance = IERC20(p.token).balanceOf(address(this));
        if (balance < needed) revert EscrowErrorsV2.Escrow__BalanceTooLow(balance, needed);

        role = p.role;
        buyer = p.buyer;
        seller = p.seller;
        agent = p.agent;
        token = p.token;
        amount = p.amount;
        buyerProtectionTime = p.buyerProtectionTime;
        termsHash = p.termsHash;
        agentDisputeFeeBps = p.agentDisputeFeeBps;
        agentResponseTimeSnapshot = p.agentResponseTime;
        treasury = p.treasury;
        heldProtocolFee = p.heldProtocolFee;
        heldAssignmentFee = p.heldAssignmentFee;
        factory = msg.sender;
        fundedAt = block.timestamp;

        if (isOffer) {
            state = EscrowTypesV2.EscrowState.ACTIVE;
        } else if (p.seller == address(0)) {
            state = EscrowTypesV2.EscrowState.OPEN;
        } else {
            state = EscrowTypesV2.EscrowState.PENDING;
            sellerAcceptTimeSnapshot = p.sellerAcceptTime;
            sellerAcceptDeadline = p.sellerAcceptTime == 0 ? 0 : block.timestamp + p.sellerAcceptTime;
            emit EscrowEvents.EscrowPending(p.buyer, p.amount, sellerAcceptDeadline);
        }
    }

    // ─────────────────────────────── named-seller order (PENDING) ───────────────────────────────

    function accept() external onlySeller inState(EscrowTypesV2.EscrowState.PENDING) nonReentrant {
        state = EscrowTypesV2.EscrowState.ACTIVE;
        _payHeldFees();
        emit EscrowEvents.SellerAccepted(msg.sender, block.timestamp);
    }

    function decline() external onlySeller inState(EscrowTypesV2.EscrowState.PENDING) nonReentrant {
        state = EscrowTypesV2.EscrowState.REFUNDED;
        uint256 refunded = _refundAllToBuyer();
        emit EscrowEvents.SellerDeclined(msg.sender, block.timestamp);
        emit EscrowEvents.Refunded(buyer, refunded);
    }

    /// @notice Buyer takes everything back once the seller let the accept window pass. No window (0) = never.
    function cancelExpired() external onlyBuyer inState(EscrowTypesV2.EscrowState.PENDING) nonReentrant {
        if (sellerAcceptDeadline == 0 || block.timestamp < sellerAcceptDeadline) {
            revert EscrowErrors.Escrow__AcceptanceWindowActive(block.timestamp, sellerAcceptDeadline);
        }
        state = EscrowTypesV2.EscrowState.REFUNDED;
        uint256 refunded = _refundAllToBuyer();
        emit EscrowEvents.EscrowCancelledExpired(buyer, refunded);
        emit EscrowEvents.Refunded(buyer, refunded);
    }

    // ─────────────────────────────── open order (OPEN) ───────────────────────────────

    /// @notice Offer to be this order's seller. The note is emitted only (the interface may hide it).
    function applyToOrder(string calldata note) external inState(EscrowTypesV2.EscrowState.OPEN) nonReentrant {
        if (msg.sender == buyer || msg.sender == agent) revert EscrowErrorsV2.Escrow__CannotApply();
        if (bytes(note).length > MAX_NOTE_LENGTH) revert EscrowErrorsV2.Escrow__NoteTooLong(bytes(note).length);
        applied[msg.sender] = true;
        emit EscrowEventsV2.SellerApplied(msg.sender, note);
    }

    function withdrawApplication() external inState(EscrowTypesV2.EscrowState.OPEN) nonReentrant {
        if (!applied[msg.sender]) revert EscrowErrorsV2.Escrow__NotApplied(msg.sender);
        applied[msg.sender] = false;
        emit EscrowEventsV2.ApplicationWithdrawn(msg.sender);
    }

    /// @notice Buyer picks one applicant. Applying was the seller's consent, so the deal is ACTIVE at once.
    function assignSeller(address chosen) external onlyBuyer inState(EscrowTypesV2.EscrowState.OPEN) nonReentrant {
        if (!applied[chosen]) revert EscrowErrorsV2.Escrow__NotApplied(chosen);
        seller = chosen;
        state = EscrowTypesV2.EscrowState.ACTIVE;
        _payHeldFees();
        emit EscrowEventsV2.SellerAssigned(chosen);
    }

    /// @notice Buyer withdraws the order while no seller is assigned: everything comes back, fees included.
    function cancelOrder() external onlyBuyer inState(EscrowTypesV2.EscrowState.OPEN) nonReentrant {
        state = EscrowTypesV2.EscrowState.REFUNDED;
        uint256 refunded = _refundAllToBuyer();
        emit EscrowEventsV2.OrderCancelled(msg.sender, refunded);
        emit EscrowEvents.Refunded(msg.sender, refunded);
    }

    // ─────────────────────────────── normal flow ───────────────────────────────

    function confirmFulfillment() external onlySeller inState(EscrowTypesV2.EscrowState.ACTIVE) nonReentrant {
        state = EscrowTypesV2.EscrowState.FULFILLED;
        fulfilledAt = block.timestamp;
        emit EscrowEvents.FulfillmentConfirmed(msg.sender, block.timestamp);
    }

    /// @notice Buyer pays the seller now. Buyer only: the seller's own claim is sellerClaim().
    function release() external onlyBuyer committedNotTerminal nonReentrant {
        _releaseToSeller();
    }

    /// @notice Seller collects after delivery once the buyer's protection time has passed without a dispute.
    function sellerClaim() external onlySeller inState(EscrowTypesV2.EscrowState.FULFILLED) nonReentrant {
        uint256 protectionEnds = fulfilledAt + buyerProtectionTime;
        if (block.timestamp < protectionEnds) {
            revert EscrowErrors.Escrow__ProtectionPeriodActive(block.timestamp, protectionEnds);
        }
        emit EscrowEventsV2.SellerClaimed(msg.sender, amount);
        _releaseToSeller();
    }

    /// @notice Seller gives the buyer everything back (held fees are already 0 once committed).
    function sellerRefund() external onlySeller committedNotTerminal nonReentrant {
        state = EscrowTypesV2.EscrowState.REFUNDED;
        IERC20(token).safeTransfer(buyer, amount);
        emit EscrowEvents.Refunded(buyer, amount);
    }

    // ─────────────────────────────── disputes ───────────────────────────────

    function openDispute() external onlyBuyer nonReentrant {
        if (state != EscrowTypesV2.EscrowState.ACTIVE && state != EscrowTypesV2.EscrowState.FULFILLED) {
            revert EscrowErrors.Escrow__InvalidState(uint8(state), "ACTIVE or FULFILLED");
        }
        state = EscrowTypesV2.EscrowState.DISPUTED;
        emit EscrowEvents.DisputeOpened(msg.sender);
    }

    /// @notice Either party calls in the agent named in the terms. No registry check.
    function inviteAgent() external onlyParty inState(EscrowTypesV2.EscrowState.DISPUTED) nonReentrant {
        if (agent == address(0)) revert EscrowErrors.Escrow__NoAgentAssigned();
        _clearSplitProposal();
        state = EscrowTypesV2.EscrowState.AGENT_INVITED;
        agentInvitedAt = block.timestamp;
        emit EscrowEvents.AgentInvited(msg.sender, agent);
    }

    /// @notice Agent decides before its deadline. Its fee (from the terms) comes off the top, then the split.
    function agentResolve(uint256 buyerBps, uint256 sellerBps)
        external
        onlyAgent
        inState(EscrowTypesV2.EscrowState.AGENT_INVITED)
        nonReentrant
    {
        uint256 deadline = agentInvitedAt + agentResponseTimeSnapshot;
        if (block.timestamp >= deadline) revert EscrowErrorsV2.Escrow__AgentDeadlinePassed(block.timestamp, deadline);
        if (buyerBps + sellerBps != BPS_DENOMINATOR) {
            revert EscrowErrors.Escrow__InvalidSplitPercentages(buyerBps, sellerBps);
        }

        uint256 agentFee = (amount * agentDisputeFeeBps) / BPS_DENOMINATOR;
        uint256 remaining = amount - agentFee;
        uint256 buyerAmount = (remaining * buyerBps) / BPS_DENOMINATOR;
        uint256 sellerAmount = remaining - buyerAmount;

        state = EscrowTypesV2.EscrowState.AGENT_RESOLVED;

        if (agentFee > 0) IERC20(token).safeTransfer(agent, agentFee);
        if (buyerAmount > 0) IERC20(token).safeTransfer(buyer, buyerAmount);
        if (sellerAmount > 0) IERC20(token).safeTransfer(seller, sellerAmount);

        emit EscrowEvents.AgentResolved(buyerBps, sellerBps, agentFee);
    }

    /// @notice After the agent deadline, either party drops the agent; the deal is "locked" (split or refund only).
    function claimAgentTimeout() external onlyParty inState(EscrowTypesV2.EscrowState.AGENT_INVITED) nonReentrant {
        uint256 deadline = agentInvitedAt + agentResponseTimeSnapshot;
        if (block.timestamp < deadline) revert EscrowErrors.Escrow__AgentTimeoutNotReached(block.timestamp, deadline);
        address timedOut = agent;
        agent = address(0);
        state = EscrowTypesV2.EscrowState.DISPUTED;
        emit EscrowEvents.AgentTimedOut(timedOut);
    }

    // ─────────────────────────────── mutual split (as v1) ───────────────────────────────

    function proposeSplit(uint256 buyerBps, uint256 sellerBps) external onlyParty committedNotTerminal nonReentrant {
        if (buyerBps + sellerBps != BPS_DENOMINATOR) {
            revert EscrowErrors.Escrow__InvalidSplitPercentages(buyerBps, sellerBps);
        }
        if (splitProposer != address(0)) {
            emit EscrowEvents.SplitProposalCancelled(splitProposer, proposedBuyerBps, proposedSellerBps);
        }
        proposedBuyerBps = buyerBps;
        proposedSellerBps = sellerBps;
        splitProposer = msg.sender;
        buyerApprovedSplit = msg.sender == buyer;
        sellerApprovedSplit = msg.sender == seller;
        emit EscrowEvents.SplitProposed(msg.sender, buyerBps, sellerBps);
    }

    /// @notice The other party approves the exact proposal it saw (front-running guard); executes at once.
    function approveSplit(uint256 expectedBuyerBps, uint256 expectedSellerBps)
        external
        onlyParty
        committedNotTerminal
        nonReentrant
    {
        if (splitProposer == address(0)) revert EscrowErrors.Escrow__NoSplitProposal();
        if (msg.sender == splitProposer) revert EscrowErrors.Escrow__CannotApproveOwnProposal();
        if (proposedBuyerBps != expectedBuyerBps || proposedSellerBps != expectedSellerBps) {
            revert EscrowErrors.Escrow__SplitProposalChanged(expectedBuyerBps, proposedBuyerBps);
        }
        if (msg.sender == buyer) buyerApprovedSplit = true;
        else sellerApprovedSplit = true;
        emit EscrowEvents.SplitApproved(msg.sender);

        if (buyerApprovedSplit && sellerApprovedSplit) _executeSplit();
    }

    // ─────────────────────────────── internal ───────────────────────────────

    /// @dev Pays the held order fees once, when the seller commits. Fields are zeroed before the transfers.
    function _payHeldFees() private {
        uint256 protocolFee = heldProtocolFee;
        uint256 assignmentFee = heldAssignmentFee;
        if (protocolFee == 0 && assignmentFee == 0) return;
        heldProtocolFee = 0;
        heldAssignmentFee = 0;
        if (protocolFee > 0) IERC20(token).safeTransfer(treasury, protocolFee);
        if (assignmentFee > 0) IERC20(token).safeTransfer(agent, assignmentFee);
        emit EscrowEventsV2.FeesPaid(treasury, protocolFee, agent, assignmentFee);
    }

    /// @dev Sends amount + held fees to the buyer (decline, expiry, cancel). Returns what was sent.
    function _refundAllToBuyer() private returns (uint256 refunded) {
        refunded = amount + heldProtocolFee + heldAssignmentFee;
        heldProtocolFee = 0;
        heldAssignmentFee = 0;
        IERC20(token).safeTransfer(buyer, refunded);
    }

    function _releaseToSeller() private {
        state = EscrowTypesV2.EscrowState.RELEASED;
        IERC20(token).safeTransfer(seller, amount);
        emit EscrowEvents.FundsReleased(seller, amount, 0);
    }

    function _executeSplit() private {
        uint256 buyerAmount = (amount * proposedBuyerBps) / BPS_DENOMINATOR;
        uint256 sellerAmount = amount - buyerAmount;
        state = EscrowTypesV2.EscrowState.SPLIT;
        if (buyerAmount > 0) IERC20(token).safeTransfer(buyer, buyerAmount);
        if (sellerAmount > 0) IERC20(token).safeTransfer(seller, sellerAmount);
        emit EscrowEvents.SplitExecuted(buyerAmount, sellerAmount);
    }

    function _clearSplitProposal() private {
        splitProposer = address(0);
        buyerApprovedSplit = false;
        sellerApprovedSplit = false;
        proposedBuyerBps = 0;
        proposedSellerBps = 0;
    }

    function _isTerminal(EscrowTypesV2.EscrowState s) private pure returns (bool) {
        return s == EscrowTypesV2.EscrowState.RELEASED || s == EscrowTypesV2.EscrowState.AGENT_RESOLVED
            || s == EscrowTypesV2.EscrowState.REFUNDED || s == EscrowTypesV2.EscrowState.SPLIT;
    }

    function _stateName(EscrowTypesV2.EscrowState s) private pure returns (string memory) {
        if (s == EscrowTypesV2.EscrowState.PENDING) return "PENDING";
        if (s == EscrowTypesV2.EscrowState.ACTIVE) return "ACTIVE";
        if (s == EscrowTypesV2.EscrowState.FULFILLED) return "FULFILLED";
        if (s == EscrowTypesV2.EscrowState.DISPUTED) return "DISPUTED";
        if (s == EscrowTypesV2.EscrowState.AGENT_INVITED) return "AGENT_INVITED";
        if (s == EscrowTypesV2.EscrowState.OPEN) return "OPEN";
        return "UNKNOWN";
    }
}
