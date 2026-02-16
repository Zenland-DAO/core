// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IEscrow} from "../interfaces/IEscrow.sol";
import {IAgentRegistry} from "../interfaces/IAgentRegistry.sol";
import {EscrowTypes} from "../libraries/EscrowTypes.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";

/**
 * @title EscrowImplementation
 * @author Zenland
 * @notice Individual escrow contract logic deployed as minimal proxy clones
 * @dev Each escrow holds funds for a single transaction between buyer and seller.
 *      This contract is the implementation for EIP-1167 clones deployed by EscrowFactory.
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    STATE MACHINE
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 *   PENDING ── accept() ───────────────────────────────────────────► ACTIVE
 *     │                                                             │
 *     │ decline()                                                    │
 *     ▼                                                             │
 *   REFUNDED (terminal)                                             │
 *                                                                   │
 *   PENDING ── cancelExpired() ─────────────────────────────────────┘
 *
 *   ACTIVE ─────────────────────────────────────────────────────────► RELEASED
 *     │                                                                    ▲
 *     │ confirmFulfillment()                                               │
 *     ▼                                                                    │
 *   FULFILLED ───────────────────────────────────────────────────────► RELEASED
 *     │                                                                    ▲
 *     │ openDispute()                                                      │
 *     ▼                                                                    │
 *   DISPUTED ◄─────────────────────────────────────────┐                   │
 *     │                                                │                   │
 *     │ inviteAgent()                                  │ claimAgentTimeout()
 *     ▼                                                │                   │
 *   AGENT_INVITED ─────────────────────────────────────┘                   │
 *     │                                                                    │
 *     │ agentResolve()                                                     │
 *     ▼                                                                    │
 *   AGENT_RESOLVED                                                         │
 *                                                                          │
 *   (Any non-terminal) ───────────── sellerRefund() ─────────────► REFUNDED
 *                                                                          
 *   (Any non-terminal) ─── proposeSplit() + approveSplit() ──────► SPLIT
 * 
 * Terminal states: RELEASED, AGENT_RESOLVED, REFUNDED, SPLIT
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    KEY FEATURES
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. Starts at PENDING (atomic create+fund), seller must accept to become ACTIVE
 * 2. Two-stage agent validation (creation + invitation)
 * 3. Fee-first payout for agent resolution
 * 4. Mutual split with auto-execute
 * 5. Seller can unilaterally refund
 * 6. Agent timeout returns to DISPUTED (locked negotiation)
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    SECURITY NOTES
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * - Uses checks-effects-interactions pattern throughout
 * - ReentrancyGuard on all state-changing functions
 * - SafeERC20 for all token transfers
 * - State transitions are strictly enforced
 * - Split approval requires expected values to prevent front-running
 */
contract EscrowImplementation is Initializable, ReentrancyGuardUpgradeable, IEscrow {
    using SafeERC20 for IERC20;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    CONSTANTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Basis points denominator (100% = 10000)
    uint256 private constant BPS_DENOMINATOR = 10000;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                     STORAGE
    // ═══════════════════════════════════════════════════════════════════════════════════

    // Participants
    address public override buyer;
    address public override seller;
    address public override agent;

    // Contract details
    address public override token;
    uint256 public override amount;
    uint256 public override buyerProtectionTime;
    bytes32 public override termsHash;
    uint256 public override contractValueWad;

    // State tracking
    EscrowTypes.EscrowState public override state;
    uint256 public override fundedAt;
    uint256 public override fulfilledAt;

    // Seller acceptance
    uint256 public override sellerAcceptTimeSnapshot;
    uint256 public override sellerAcceptDeadline;

    // Agent invite tracking
    uint256 public override agentInvitedAt;
    uint256 public override agentResponseTimeSnapshot;

    // External references
    address public override factory;
    address public override feeManager;
    address public override agentRegistry;

    // Split proposal state
    bool public override buyerApprovedSplit;
    bool public override sellerApprovedSplit;
    uint256 public override proposedBuyerBps;
    uint256 public override proposedSellerBps;
    address public override splitProposer;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    MODIFIERS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Restricts function to buyer only
     */
    modifier onlyBuyer() {
        if (msg.sender != buyer) {
            revert EscrowErrors.Escrow__NotBuyer();
        }
        _;
    }

    /**
     * @notice Restricts function to seller only
     */
    modifier onlySeller() {
        if (msg.sender != seller) {
            revert EscrowErrors.Escrow__NotSeller();
        }
        _;
    }

    /**
     * @notice Restricts function to agent only
     */
    modifier onlyAgent() {
        if (msg.sender != agent) {
            revert EscrowErrors.Escrow__NotAgent();
        }
        _;
    }

    /**
     * @notice Restricts function to buyer or seller
     */
    modifier onlyParty() {
        if (msg.sender != buyer && msg.sender != seller) {
            revert EscrowErrors.Escrow__NotParty();
        }
        _;
    }

    /**
     * @notice Ensures escrow is not in a terminal state
     * @dev Terminal states: RELEASED, AGENT_RESOLVED, REFUNDED, SPLIT
     */
    modifier notTerminal() {
        if (_isTerminalState(state)) {
            revert EscrowErrors.Escrow__AlreadyFinalized();
        }
        _;
    }

    /**
     * @notice Ensures escrow is not in PENDING state
     * @dev Used to prevent funds-moving actions before seller acceptance.
     */
    modifier notPending() {
        if (state == EscrowTypes.EscrowState.PENDING) {
            revert EscrowErrors.Escrow__InvalidState(uint8(state), "ACTIVE or later");
        }
        _;
    }

    /**
     * @notice Ensures escrow is in a specific state
     * @param requiredState The required state
     */
    modifier inState(EscrowTypes.EscrowState requiredState) {
        if (state != requiredState) {
            revert EscrowErrors.Escrow__InvalidState(uint8(state), _stateToString(requiredState));
        }
        _;
    }

    /**
     * @notice Ensures escrow is in one of the allowed states
     * @param state1 First allowed state
     * @param state2 Second allowed state
     */
    modifier inEitherState(EscrowTypes.EscrowState state1, EscrowTypes.EscrowState state2) {
        if (state != state1 && state != state2) {
            revert EscrowErrors.Escrow__InvalidState(
                uint8(state),
                string(abi.encodePacked(_stateToString(state1), " or ", _stateToString(state2)))
            );
        }
        _;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                   CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Disable initializers on implementation contract
     * @dev Prevents initialization of the implementation itself (security best practice)
     * @custom:oz-upgrades-unsafe-allow constructor
     */
    constructor() {
        _disableInitializers();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 INITIALIZATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrow
     * @dev Called by Factory after clone deployment and fund transfer.
     *      The escrow contract already holds the funds at this point.
     */
    function initialize(EscrowTypes.EscrowInitParams calldata params) external override initializer {
        __ReentrancyGuard_init();

        // Store participants
        buyer = params.buyer;
        seller = params.seller;
        agent = params.agent;

        // Store contract details
        token = params.token;
        amount = params.amount;
        buyerProtectionTime = params.buyerProtectionTime;
        termsHash = params.termsHash;
        contractValueWad = params.contractValueWad;

        // Store references
        factory = params.factory;
        feeManager = params.feeManager;
        agentRegistry = params.agentRegistry;

        // Store snapshotted values
        agentResponseTimeSnapshot = params.agentResponseTime;
        sellerAcceptTimeSnapshot = params.sellerAcceptTime;

        // Compute accept deadline (0 means disabled)
        sellerAcceptDeadline = sellerAcceptTimeSnapshot == 0 ? 0 : (block.timestamp + sellerAcceptTimeSnapshot);

        // Set initial state (funds are already transferred by Factory)
        state = EscrowTypes.EscrowState.PENDING;
        fundedAt = block.timestamp;

        emit EscrowEvents.EscrowPending(buyer, amount, sellerAcceptDeadline);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                            SELLER ACCEPTANCE FLOW
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrow
     */
    function accept() external override onlySeller inState(EscrowTypes.EscrowState.PENDING) nonReentrant {
        state = EscrowTypes.EscrowState.ACTIVE;
        emit EscrowEvents.SellerAccepted(seller, block.timestamp);
    }

    /**
     * @inheritdoc IEscrow
     */
    function decline() external override onlySeller inState(EscrowTypes.EscrowState.PENDING) nonReentrant {
        state = EscrowTypes.EscrowState.REFUNDED;
        IERC20(token).safeTransfer(buyer, amount);
        emit EscrowEvents.SellerDeclined(seller, block.timestamp);
        emit EscrowEvents.Refunded(buyer, amount);
    }

    /**
     * @inheritdoc IEscrow
     */
    function cancelExpired() external override onlyBuyer inState(EscrowTypes.EscrowState.PENDING) nonReentrant {
        // If acceptance window is disabled, buyer can never cancelExpired.
        if (sellerAcceptDeadline == 0 || block.timestamp < sellerAcceptDeadline) {
            revert EscrowErrors.Escrow__AcceptanceWindowActive(block.timestamp, sellerAcceptDeadline);
        }

        state = EscrowTypes.EscrowState.REFUNDED;
        IERC20(token).safeTransfer(buyer, amount);
        emit EscrowEvents.EscrowCancelledExpired(buyer, amount);
        emit EscrowEvents.Refunded(buyer, amount);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 STANDARD FLOW
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrow
     */
    function confirmFulfillment() 
        external 
        override 
        onlySeller 
        inState(EscrowTypes.EscrowState.ACTIVE) 
        nonReentrant 
    {
        // Update state
        state = EscrowTypes.EscrowState.FULFILLED;
        fulfilledAt = block.timestamp;

        emit EscrowEvents.FulfillmentConfirmed(seller, block.timestamp);
    }

    /**
     * @inheritdoc IEscrow
     * @dev Two release paths:
     *      1. Buyer can release anytime (ACTIVE, FULFILLED, DISPUTED, AGENT_INVITED)
     *      2. Seller can claim after protection period (FULFILLED only)
     */
    function release() external override nonReentrant notTerminal {
        // Disallow release during PENDING
        if (state == EscrowTypes.EscrowState.PENDING) {
            revert EscrowErrors.Escrow__InvalidState(uint8(state), "ACTIVE or later");
        }

        if (msg.sender == buyer) {
            // Buyer can always release to seller in non-terminal states
            _releaseToSeller();
        } else if (msg.sender == seller) {
            // Seller can only claim in FULFILLED state after protection period
            if (state != EscrowTypes.EscrowState.FULFILLED) {
                revert EscrowErrors.Escrow__InvalidState(uint8(state), "FULFILLED");
            }
            
            uint256 protectionExpiry = fulfilledAt + buyerProtectionTime;
            if (block.timestamp < protectionExpiry) {
                revert EscrowErrors.Escrow__ProtectionPeriodActive(block.timestamp, protectionExpiry);
            }
            
            _releaseToSeller();
        } else {
            revert EscrowErrors.Escrow__NotParty();
        }
    }

    /**
     * @inheritdoc IEscrow
     */
    function sellerRefund() external override onlySeller notTerminal notPending nonReentrant {
        // If agent was invited, close the case
        if (state == EscrowTypes.EscrowState.AGENT_INVITED && agent != address(0)) {
            IAgentRegistry(agentRegistry).onCaseClosed(agent, true);
        }

        // Update state before transfer (CEI)
        state = EscrowTypes.EscrowState.REFUNDED;

        // Transfer full amount to buyer
        IERC20(token).safeTransfer(buyer, amount);

        emit EscrowEvents.Refunded(buyer, amount);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 DISPUTE FLOW
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrow
     */
    function openDispute() 
        external 
        override 
        onlyBuyer 
        inEitherState(EscrowTypes.EscrowState.ACTIVE, EscrowTypes.EscrowState.FULFILLED) 
        nonReentrant 
    {
        state = EscrowTypes.EscrowState.DISPUTED;
        emit EscrowEvents.DisputeOpened(buyer);
    }

    /**
     * @inheritdoc IEscrow
     * @dev Re-validates agent eligibility at invitation time (two-stage validation).
     *      This prevents attacks where agent unstakes between creation and dispute.
     */
    function inviteAgent() 
        external 
        override 
        onlyParty 
        inState(EscrowTypes.EscrowState.DISPUTED) 
        nonReentrant 
    {
        // Require agent was assigned at creation
        if (agent == address(0)) {
            revert EscrowErrors.Escrow__NoAgentAssigned();
        }

        // Re-validate agent (MAV, availability, no pending unstake)
        bool isValid = IAgentRegistry(agentRegistry).validateAgentForContract(agent, contractValueWad);
        if (!isValid) {
            revert EscrowErrors.Escrow__AgentUnavailable();
        }

        // Clear any pending split proposals (state transition invalidates negotiations)
        _clearSplitProposal();

        // Update state
        state = EscrowTypes.EscrowState.AGENT_INVITED;
        agentInvitedAt = block.timestamp;

        // Notify AgentRegistry (increments activeCases)
        IAgentRegistry(agentRegistry).onCaseOpened(agent);

        emit EscrowEvents.AgentInvited(msg.sender, agent);
    }

    /**
     * @inheritdoc IEscrow
     * @dev Fee-first payout: agent fee deducted first, then remainder split.
     */
    function agentResolve(uint256 buyerBps, uint256 sellerBps) 
        external 
        override 
        onlyAgent 
        inState(EscrowTypes.EscrowState.AGENT_INVITED) 
        nonReentrant 
    {
        // Validate split percentages
        if (buyerBps + sellerBps != BPS_DENOMINATOR) {
            revert EscrowErrors.Escrow__InvalidSplitPercentages(buyerBps, sellerBps);
        }

        // Get agent fee from registry
        uint256 agentFeeBps = IAgentRegistry(agentRegistry).getAgentDisputeFeeBps(agent);
        if (agentFeeBps >= BPS_DENOMINATOR) {
            revert EscrowErrors.Escrow__InvalidAgentFee(agentFeeBps);
        }

        // Calculate payouts (fee-first)
        uint256 agentFeeAmount = (amount * agentFeeBps) / BPS_DENOMINATOR;
        uint256 remaining = amount - agentFeeAmount;
        uint256 buyerAmount = (remaining * buyerBps) / BPS_DENOMINATOR;
        uint256 sellerAmount = remaining - buyerAmount; // Avoid rounding issues

        // Update state before transfers (CEI)
        state = EscrowTypes.EscrowState.AGENT_RESOLVED;

        // Notify AgentRegistry (decrements activeCases, updates reputation)
        IAgentRegistry(agentRegistry).onCaseClosed(agent, false);

        // Transfer funds
        if (agentFeeAmount > 0) {
            IERC20(token).safeTransfer(agent, agentFeeAmount);
        }
        if (buyerAmount > 0) {
            IERC20(token).safeTransfer(buyer, buyerAmount);
        }
        if (sellerAmount > 0) {
            IERC20(token).safeTransfer(seller, sellerAmount);
        }

        emit EscrowEvents.AgentResolved(buyerBps, sellerBps, agentFeeAmount);
    }

    /**
     * @inheritdoc IEscrow
     * @dev After timeout, escrow becomes "locked" (agent = address(0)).
     *      Parties must settle via SPLIT or sellerRefund().
     */
    function claimAgentTimeout() 
        external 
        override 
        onlyParty 
        inState(EscrowTypes.EscrowState.AGENT_INVITED) 
        nonReentrant 
    {
        // Check timeout has passed
        uint256 timeoutAt = agentInvitedAt + agentResponseTimeSnapshot;
        if (block.timestamp < timeoutAt) {
            revert EscrowErrors.Escrow__AgentTimeoutNotReached(block.timestamp, timeoutAt);
        }

        // Store agent address for event before clearing
        address timedOutAgent = agent;

        // Notify AgentRegistry
        IAgentRegistry(agentRegistry).onCaseClosed(agent, true);

        // Clear agent reference (escrow becomes "locked")
        agent = address(0);

        // Return to DISPUTED state
        state = EscrowTypes.EscrowState.DISPUTED;

        emit EscrowEvents.AgentTimedOut(timedOutAgent);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              MUTUAL SPLIT FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrow
     * @dev Proposer auto-approves their own proposal. New proposals overwrite previous ones.
     */
    function proposeSplit(uint256 buyerBps, uint256 sellerBps) 
        external 
        override 
        onlyParty 
        notTerminal
        notPending
        nonReentrant 
    {
        // Validate percentages
        if (buyerBps + sellerBps != BPS_DENOMINATOR) {
            revert EscrowErrors.Escrow__InvalidSplitPercentages(buyerBps, sellerBps);
        }

        // Emit cancellation if overwriting existing proposal
        if (splitProposer != address(0)) {
            emit EscrowEvents.SplitProposalCancelled(splitProposer, proposedBuyerBps, proposedSellerBps);
        }

        // Store new proposal
        proposedBuyerBps = buyerBps;
        proposedSellerBps = sellerBps;
        splitProposer = msg.sender;

        // Reset both approvals
        buyerApprovedSplit = false;
        sellerApprovedSplit = false;

        // Proposer auto-approves their own proposal
        if (msg.sender == buyer) {
            buyerApprovedSplit = true;
        } else {
            sellerApprovedSplit = true;
        }

        emit EscrowEvents.SplitProposed(msg.sender, buyerBps, sellerBps);
    }

    /**
     * @inheritdoc IEscrow
     * @dev Auto-executes if both parties have approved. Uses expected values to prevent front-running.
     */
    function approveSplit(uint256 expectedBuyerBps, uint256 expectedSellerBps) 
        external 
        override 
        onlyParty 
        notTerminal
        notPending
        nonReentrant 
    {
        // Check there's a proposal
        if (splitProposer == address(0)) {
            revert EscrowErrors.Escrow__NoSplitProposal();
        }

        // Cannot approve own proposal
        if (msg.sender == splitProposer) {
            revert EscrowErrors.Escrow__CannotApproveOwnProposal();
        }

        // Verify proposal hasn't changed (front-running protection)
        if (proposedBuyerBps != expectedBuyerBps || proposedSellerBps != expectedSellerBps) {
            revert EscrowErrors.Escrow__SplitProposalChanged(expectedBuyerBps, proposedBuyerBps);
        }

        // Record approval
        if (msg.sender == buyer) {
            buyerApprovedSplit = true;
        } else {
            sellerApprovedSplit = true;
        }

        emit EscrowEvents.SplitApproved(msg.sender);

        // Auto-execute if both approved
        if (buyerApprovedSplit && sellerApprovedSplit) {
            _executeSplit();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                INTERNAL FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Release full amount to seller
     * @dev No fee deduction - protocol fee was paid at creation
     */
    function _releaseToSeller() internal {
        // If agent was invited, close the case
        if (state == EscrowTypes.EscrowState.AGENT_INVITED && agent != address(0)) {
            IAgentRegistry(agentRegistry).onCaseClosed(agent, true);
        }

        // Update state before transfer (CEI)
        state = EscrowTypes.EscrowState.RELEASED;

        // Transfer full amount to seller
        IERC20(token).safeTransfer(seller, amount);

        emit EscrowEvents.FundsReleased(seller, amount, 0);
    }

    /**
     * @notice Execute the approved split
     * @dev Called internally when both parties have approved
     */
    function _executeSplit() internal {
        // Calculate amounts
        uint256 buyerAmount = (amount * proposedBuyerBps) / BPS_DENOMINATOR;
        uint256 sellerAmount = amount - buyerAmount; // Avoid rounding issues

        // If agent was invited, close the case
        if (state == EscrowTypes.EscrowState.AGENT_INVITED && agent != address(0)) {
            IAgentRegistry(agentRegistry).onCaseClosed(agent, true);
        }

        // Update state before transfers (CEI)
        state = EscrowTypes.EscrowState.SPLIT;

        // Transfer funds
        if (buyerAmount > 0) {
            IERC20(token).safeTransfer(buyer, buyerAmount);
        }
        if (sellerAmount > 0) {
            IERC20(token).safeTransfer(seller, sellerAmount);
        }

        emit EscrowEvents.SplitExecuted(buyerAmount, sellerAmount);
    }

    /**
     * @notice Clear pending split proposal
     * @dev Called when state transition invalidates negotiations
     */
    function _clearSplitProposal() internal {
        splitProposer = address(0);
        buyerApprovedSplit = false;
        sellerApprovedSplit = false;
        proposedBuyerBps = 0;
        proposedSellerBps = 0;
    }

    /**
     * @notice Check if a state is terminal
     * @param _state The state to check
     * @return True if the state is terminal
     */
    function _isTerminalState(EscrowTypes.EscrowState _state) internal pure returns (bool) {
        return _state == EscrowTypes.EscrowState.RELEASED ||
               _state == EscrowTypes.EscrowState.AGENT_RESOLVED ||
               _state == EscrowTypes.EscrowState.REFUNDED ||
               _state == EscrowTypes.EscrowState.SPLIT;
    }

    /**
     * @notice Convert state enum to string for error messages
     * @param _state The state to convert
     * @return String representation of the state
     */
    function _stateToString(EscrowTypes.EscrowState _state) internal pure returns (string memory) {
        if (_state == EscrowTypes.EscrowState.PENDING) return "PENDING";
        if (_state == EscrowTypes.EscrowState.ACTIVE) return "ACTIVE";
        if (_state == EscrowTypes.EscrowState.FULFILLED) return "FULFILLED";
        if (_state == EscrowTypes.EscrowState.RELEASED) return "RELEASED";
        if (_state == EscrowTypes.EscrowState.DISPUTED) return "DISPUTED";
        if (_state == EscrowTypes.EscrowState.AGENT_INVITED) return "AGENT_INVITED";
        if (_state == EscrowTypes.EscrowState.AGENT_RESOLVED) return "AGENT_RESOLVED";
        if (_state == EscrowTypes.EscrowState.REFUNDED) return "REFUNDED";
        if (_state == EscrowTypes.EscrowState.SPLIT) return "SPLIT";
        return "UNKNOWN";
    }
}
