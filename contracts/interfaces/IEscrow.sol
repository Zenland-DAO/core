// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypes} from "../libraries/EscrowTypes.sol";

/**
 * @title IEscrow
 * @author Zenland
 * @notice Interface for the EscrowImplementation contract
 * @dev Individual escrow contract logic deployed as minimal proxy clones.
 *      Each escrow holds funds for a single transaction between buyer and seller.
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
 */
interface IEscrow {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 INITIALIZATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Initialize the escrow after clone deployment
     * @dev Called by Factory. Funds are already transferred to escrow before this call.
     *      Can only be called once (initializer pattern).
     * 
     * @param params Initialization parameters struct containing:
     *        - buyer: Address of the buyer
     *        - seller: Address of the seller
     *        - agent: Address of the agent (address(0) for locked escrow)
     *        - token: ERC20 token address
     *        - amount: Net escrowed amount
     *        - buyerProtectionTime: Protection period duration
     *        - termsHash: Hash of contract terms PDF
     *        - agentResponseTime: Snapshotted timeout for agent response
     *        - sellerAcceptTime: Snapshotted seller acceptance window
     *        - contractValueWad: Amount normalized to 18-decimal WAD
     *        - factory: EscrowFactory address
     *        - feeManager: FeeManager address
     *        - agentRegistry: AgentRegistry address
     */
    function initialize(EscrowTypes.EscrowInitParams calldata params) external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 STANDARD FLOW
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Seller accepts the escrow during the PENDING window
     * @dev Only callable by seller in PENDING state.
     *      Moves state to ACTIVE.
     */
    function accept() external;

    /**
     * @notice Seller declines the escrow during the PENDING window
     * @dev Only callable by seller in PENDING state.
     *      Refunds 100% to buyer and finalizes to REFUNDED.
     */
    function decline() external;

    /**
     * @notice Buyer cancels if seller never accepted within the acceptance window
     * @dev Only callable by buyer in PENDING state after sellerAcceptDeadline.
     *      Refunds 100% to buyer and finalizes to REFUNDED.
     */
    function cancelExpired() external;

    /**
     * @notice Seller confirms delivery/fulfillment of the contract terms
     * @dev Only callable by seller in ACTIVE state.
     *      Moves state to FULFILLED and starts the protection timer.
     */
    function confirmFulfillment() external;

    /**
     * @notice Release funds to seller
     * @dev Two paths:
     *      1. Buyer: Can call anytime in ACTIVE, FULFILLED, DISPUTED, or AGENT_INVITED state
     *         This allows buyer to resolve disputes by paying seller.
     *      2. Seller: Can call in FULFILLED state after buyerProtectionTime has passed.
     *      
     *      Transfers full amount to seller (no deductions - fee was paid at creation).
     */
    function release() external;

    /**
     * @notice Seller refunds 100% to buyer (unilateral, no approval needed)
     * @dev Only callable by seller in any non-terminal state.
     *      Use case: "No questions asked" return policy.
     *      If called during AGENT_INVITED, also releases the agent from the case.
     */
    function sellerRefund() external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 DISPUTE FLOW
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Buyer opens a dispute
     * @dev Only callable by buyer in ACTIVE or FULFILLED state.
     *      Moves state to DISPUTED. This is a prerequisite for inviteAgent().
     */
    function openDispute() external;

    /**
     * @notice Invite the pre-selected agent to resolve the dispute
     * @dev Only callable by buyer or seller in DISPUTED state.
     *      Requirements:
     *      - agent != address(0)
     *      - Agent must pass re-validation (active, available, MAV sufficient)
     *      
     *      If agent is no longer valid, reverts with "Agent unavailable".
     *      Clears any pending split proposals.
     *      Calls AgentRegistry.onCaseOpened(agent).
     */
    function inviteAgent() external;

    /**
     * @notice Agent resolves the dispute with a split decision
     * @dev Only callable by agent in AGENT_INVITED state.
     *      Fee-first payout:
     *      1. Agent fee is deducted from total amount
     *      2. Remainder is split according to buyerBps/sellerBps
     *      
     *      Calls AgentRegistry.onCaseClosed(agent, false).
     * 
     * @param buyerBps Percentage to buyer in basis points (0-10000)
     * @param sellerBps Percentage to seller in basis points (0-10000)
     *                  Must sum to 10000 (100%)
     */
    function agentResolve(uint256 buyerBps, uint256 sellerBps) external;

    /**
     * @notice Claim agent timeout and release agent from the case
     * @dev Only callable by buyer or seller in AGENT_INVITED state.
     *      Requirements:
     *      - block.timestamp >= agentInvitedAt + agentResponseTimeSnapshot
     *      
     *      Effects:
     *      - Calls AgentRegistry.onCaseClosed(agent, true)
     *      - Sets agent = address(0) (escrow becomes "locked")
     *      - Returns state to DISPUTED
     *      
     *      After timeout, parties must settle via SPLIT or sellerRefund().
     */
    function claimAgentTimeout() external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              MUTUAL SPLIT FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Propose a split of funds (mutual settlement)
     * @dev Callable by buyer or seller in any non-terminal state.
     *      Features:
     *      - Proposer auto-approves their own proposal
     *      - New proposals overwrite previous ones
     *      - No agent fee for mutual settlements
     *      - Does NOT block agentResolve() (whoever's tx mines first wins)
     * 
     * @param buyerBps Percentage to buyer in basis points (0-10000)
     * @param sellerBps Percentage to seller in basis points (0-10000)
     *                  Must sum to 10000 (100%)
     */
    function proposeSplit(uint256 buyerBps, uint256 sellerBps) external;

    /**
     * @notice Approve a split proposal
     * @dev Only callable by the party who didn't propose.
     *      Security: Must provide expected values to prevent front-running.
     *      Auto-executes the split if both parties have approved.
     * 
     * @param expectedBuyerBps Expected buyer percentage (must match proposal)
     * @param expectedSellerBps Expected seller percentage (must match proposal)
     */
    function approveSplit(uint256 expectedBuyerBps, uint256 expectedSellerBps) external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Get the current escrow state
     * @return Current EscrowState enum value
     */
    function state() external view returns (EscrowTypes.EscrowState);

    /**
     * @notice Get the buyer address
     * @return The buyer's address
     */
    function buyer() external view returns (address);

    /**
     * @notice Get the seller address
     * @return The seller's address
     */
    function seller() external view returns (address);

    /**
     * @notice Get the agent address
     * @return The agent's address (address(0) if no agent or after timeout)
     */
    function agent() external view returns (address);

    /**
     * @notice Get the token used for this escrow
     * @return The ERC20 token address
     */
    function token() external view returns (address);

    /**
     * @notice Get the escrowed amount
     * @return The amount held in escrow (in token units)
     */
    function amount() external view returns (uint256);

    /**
     * @notice Get the buyer protection time
     * @return Duration in seconds seller must wait after fulfillment
     */
    function buyerProtectionTime() external view returns (uint256);

    /**
     * @notice Get the contract terms hash
     * @return Hash of the PDF contract terms
     */
    function termsHash() external view returns (bytes32);

    /**
     * @notice Get the contract value in WAD format
     * @return Amount normalized to 18-decimal WAD (for agent validation)
     */
    function contractValueWad() external view returns (uint256);

    /**
     * @notice Get the timestamp when escrow was funded
     * @return Unix timestamp of funding
     */
    function fundedAt() external view returns (uint256);

    /**
     * @notice Get the timestamp when fulfillment was confirmed
     * @return Unix timestamp of fulfillment (0 if not fulfilled)
     */
    function fulfilledAt() external view returns (uint256);

    /**
     * @notice Get the timestamp when agent was invited
     * @return Unix timestamp of invitation (0 if not invited)
     */
    function agentInvitedAt() external view returns (uint256);

    /**
     * @notice Get the snapshotted agent response timeout
     * @return Timeout in seconds (snapshotted at creation)
     */
    function agentResponseTimeSnapshot() external view returns (uint256);

    /**
     * @notice Get the snapshotted seller acceptance window
     */
    function sellerAcceptTimeSnapshot() external view returns (uint256);

    /**
     * @notice Get the seller acceptance deadline timestamp
     */
    function sellerAcceptDeadline() external view returns (uint256);

    /**
     * @notice Get the factory address
     * @return The EscrowFactory address
     */
    function factory() external view returns (address);

    /**
     * @notice Get the fee manager address
     * @return The FeeManager address
     */
    function feeManager() external view returns (address);

    /**
     * @notice Get the agent registry address
     * @return The AgentRegistry address
     */
    function agentRegistry() external view returns (address);

    // Split proposal state
    /**
     * @notice Check if buyer has approved the current split
     * @return True if buyer approved
     */
    function buyerApprovedSplit() external view returns (bool);

    /**
     * @notice Check if seller has approved the current split
     * @return True if seller approved
     */
    function sellerApprovedSplit() external view returns (bool);

    /**
     * @notice Get the proposed buyer percentage
     * @return Buyer's share in basis points
     */
    function proposedBuyerBps() external view returns (uint256);

    /**
     * @notice Get the proposed seller percentage
     * @return Seller's share in basis points
     */
    function proposedSellerBps() external view returns (uint256);

    /**
     * @notice Get the address of the current split proposer
     * @return Proposer's address (address(0) if no proposal)
     */
    function splitProposer() external view returns (address);
}
