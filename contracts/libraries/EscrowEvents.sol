// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title EscrowEvents
 * @author Zenland
 * @notice Event definitions for the Zenland V2 Escrow System
 * @dev All events are defined here for consistency and to enable easy indexing.
 *      Events are emitted by the respective contracts but defined centrally.
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    EVENT DESIGN
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * - All monetary amounts are in token units (not normalized)
 * - Addresses involved in state changes are indexed for efficient filtering
 * - Events provide enough data for off-chain indexers to reconstruct state
 */
library EscrowEvents {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  FACTORY EVENTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Emitted when a new escrow is created
     * @dev The indexer should use this as the source of truth for escrow creation.
     *      Note: `amount` is the net escrowed amount; `creationFee` was paid on top.
     * 
     * @param escrow Address of the newly created escrow contract
     * @param buyer Address of the buyer (escrow creator)
     * @param seller Address of the seller
     * @param agent Address of the agent (address(0) for locked escrow)
     * @param token ERC20 token used for this escrow
     * @param amount Net amount held in escrow (max seller can receive)
     * @param creationFee Protocol fee paid at creation
     * @param version Escrow implementation version used
     */
    event EscrowCreated(
        address indexed escrow,
        address indexed buyer,
        address indexed seller,
        address agent,
        address token,
        uint256 amount,
        uint256 creationFee,
        uint256 version
    );

    /**
     * @notice Emitted when a new implementation version is registered
     * @param version The version number
     * @param implementation The implementation contract address
     */
    event ImplementationRegistered(
        uint256 indexed version,
        address implementation
    );

    /**
     * @notice Emitted when the default version is changed
     * @param version The new default version
     */
    event DefaultVersionSet(uint256 indexed version);

    /**
     * @notice Emitted when protocol fee is paid to treasury
     * @param payer Address that paid the fee (buyer)
     * @param token Token in which fee was paid
     * @param feeAmount Amount of fee paid
     */
    event ProtocolFeePaid(
        address indexed payer,
        address indexed token,
        uint256 feeAmount
    );

    /**
     * @notice Emitted when an up-front agent assignment fee is paid
     * @param payer Address that paid the fee (buyer)
     * @param agent Address receiving the fee
     * @param token Token in which fee was paid
     * @param feeAmount Amount of fee paid
     */
    event AgentAssignmentFeePaid(
        address indexed payer,
        address indexed agent,
        address indexed token,
        uint256 feeAmount
    );

    /**
     * @notice Emitted when agent response time is updated
     * @param oldValue Previous response time in seconds
     * @param newValue New response time in seconds
     */
    event AgentResponseTimeUpdated(uint256 oldValue, uint256 newValue);

    /**
     * @notice Emitted when seller acceptance window is updated
     * @param oldValue Previous acceptance window in seconds
     * @param newValue New acceptance window in seconds
     */
    event SellerAcceptTimeUpdated(uint256 oldValue, uint256 newValue);

    /// @notice Emitted when MAV multiplier is updated
    event MavMultiplierUpdated(uint256 oldValue, uint256 newValue);

    // ═══════════════════════════════════════════════════════════════════════════════
    //                              VERSIONING METADATA
    // ═══════════════════════════════════════════════════════════════════════════════

    /// @notice Human-readable semver metadata for a numeric implementation version
    event ImplementationSemverSet(uint256 indexed version, string semver);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  ESCROW EVENTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Emitted when escrow is created + funded and enters PENDING (during initialization)
     * @param buyer Address of the buyer
     * @param amount Amount funded
     * @param acceptDeadline Timestamp after which buyer may cancel if seller never accepts
     */
    event EscrowPending(address indexed buyer, uint256 amount, uint256 acceptDeadline);

    /**
     * @notice Emitted when seller accepts and escrow becomes ACTIVE
     * @param seller Address of the seller
     * @param timestamp Time of acceptance
     */
    event SellerAccepted(address indexed seller, uint256 timestamp);

    /**
     * @notice Emitted when seller declines the escrow in PENDING
     * @param seller Address of the seller
     * @param timestamp Time of decline
     */
    event SellerDeclined(address indexed seller, uint256 timestamp);

    /**
     * @notice Emitted when buyer cancels after acceptance window expires
     * @param buyer Address of the buyer
     * @param amount Amount refunded
     */
    event EscrowCancelledExpired(address indexed buyer, uint256 amount);

    /**
     * @notice Emitted when seller confirms fulfillment
     * @param seller Address of the seller
     * @param timestamp Time of confirmation
     */
    event FulfillmentConfirmed(address indexed seller, uint256 timestamp);

    /**
     * @notice Emitted when funds are released to seller
     * @dev In V1, fee is always 0 for release() since fee is charged at creation.
     *      This field is kept for forward compatibility.
     * 
     * @param to Recipient address (seller)
     * @param amount Amount released
     * @param fee Fee deducted (0 in V1 for standard release)
     */
    event FundsReleased(address indexed to, uint256 amount, uint256 fee);

    /**
     * @notice Emitted when buyer opens a dispute
     * @param buyer Address of the buyer
     */
    event DisputeOpened(address indexed buyer);

    /**
     * @notice Emitted when an agent is invited to resolve a dispute
     * @dev Off-chain systems should use this to notify the agent.
     * 
     * @param inviter Address that invited the agent (buyer or seller)
     * @param agent Address of the invited agent
     */
    event AgentInvited(address indexed inviter, address indexed agent);

    /**
     * @notice Emitted when agent resolves the dispute
     * @param buyerBps Percentage to buyer in basis points
     * @param sellerBps Percentage to seller in basis points
     * @param agentFeeAmount Fee paid to agent in token units
     */
    event AgentResolved(
        uint256 buyerBps,
        uint256 sellerBps,
        uint256 agentFeeAmount
    );

    /**
     * @notice Emitted when agent times out and is released from the case
     * @dev After this, escrow returns to DISPUTED state in locked mode.
     * 
     * @param agent Address of the timed-out agent
     */
    event AgentTimedOut(address indexed agent);

    /**
     * @notice Emitted when seller refunds the buyer (100%)
     * @param buyer Address receiving the refund
     * @param amount Full amount refunded
     */
    event Refunded(address indexed buyer, uint256 amount);

    /**
     * @notice Emitted when a split is proposed
     * @param proposer Address proposing the split
     * @param buyerBps Proposed buyer percentage in basis points
     * @param sellerBps Proposed seller percentage in basis points
     */
    event SplitProposed(
        address indexed proposer,
        uint256 buyerBps,
        uint256 sellerBps
    );

    /**
     * @notice Emitted when a previous split proposal is cancelled/overwritten
     * @param previousProposer Address of the previous proposer
     * @param previousBuyerBps Previous buyer percentage
     * @param previousSellerBps Previous seller percentage
     */
    event SplitProposalCancelled(
        address indexed previousProposer,
        uint256 previousBuyerBps,
        uint256 previousSellerBps
    );

    /**
     * @notice Emitted when a party approves a split proposal
     * @param approver Address approving the split
     */
    event SplitApproved(address indexed approver);

    /**
     * @notice Emitted when a split is executed
     * @param buyerAmount Amount sent to buyer
     * @param sellerAmount Amount sent to seller
     */
    event SplitExecuted(uint256 buyerAmount, uint256 sellerAmount);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              AGENT REGISTRY EVENTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Emitted when a new agent registers
     * @dev This event is designed to be sufficient for off-chain indexers to fully
     *      reconstruct the agent profile and fee configuration without additional
     *      contract reads.
     *
     * @param agent Address of the registered agent
     * @param stablecoinToken Stablecoin used for stake
     * @param stablecoinStake Amount of stablecoin staked (native units)
     * @param daoTokenStake Amount of DAO tokens staked
     * @param disputeFeeBps Dispute fee in basis points
     * @param assignmentFeeBps Assignment fee in basis points
     * @param description Agent description
     * @param contact Agent contact info
     */
    event AgentRegistered(
        address indexed agent,
        address stablecoinToken,
        uint256 stablecoinStake,
        uint256 daoTokenStake,
        uint8 stablecoinDecimals,
        uint256 disputeFeeBps,
        uint256 assignmentFeeBps,
        string description,
        string contact
    );

    /// @notice Emitted when agent updates their dispute fee
    event AgentDisputeFeeUpdated(
        address indexed agent,
        uint256 oldFeeBps,
        uint256 newFeeBps
    );

    /// @notice Emitted when agent updates their assignment fee
    event AgentAssignmentFeeUpdated(
        address indexed agent,
        uint256 oldFeeBps,
        uint256 newFeeBps
    );

    /**
     * @notice Emitted when agent increases stablecoin stake
     * @param agent Address of the agent
     * @param newTotal New total stablecoin stake
     */
    event StablecoinStakeIncreased(
        address indexed agent,
        uint256 newTotal
    );

    /**
     * @notice Emitted when agent increases DAO token stake
     * @param agent Address of the agent
     * @param newTotal New total DAO token stake
     */
    event DaoTokenStakeIncreased(
        address indexed agent,
        uint256 newTotal
    );

    /**
     * @notice Emitted when agent successfully unstakes
     * @param agent Address of the agent
     * @param stablecoinAmount Stablecoin returned
     * @param daoTokenAmount DAO tokens returned
     */
    event AgentUnstaked(
        address indexed agent,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount
    );

    /**
     * @notice Emitted when DAO slashes agent's stablecoin stake
     * @param agent Address of the slashed agent
     * @param amount Amount slashed
     * @param recipient Address receiving slashed funds
     */
    event StablecoinSlashed(
        address indexed agent,
        uint256 amount,
        address recipient
    );

    /**
     * @notice Emitted when DAO slashes agent's DAO token stake
     * @param agent Address of the slashed agent
     * @param amount Amount slashed
     * @param recipient Address receiving slashed tokens
     */
    event DaoTokenSlashed(
        address indexed agent,
        uint256 amount,
        address recipient
    );

    /**
     * @notice Emitted when a resolution is recorded
     * @param agent Address of the agent
     * @param timedOut Whether this was due to timeout
     */
    event ResolutionRecorded(
        address indexed agent,
        bool timedOut
    );

    /**
     * @notice Emitted when agent updates their profile
     * @param agent Address of the agent
     * @param description New description
     * @param contact New contact info
     */
    event AgentProfileUpdated(
        address indexed agent,
        string description,
        string contact
    );

    /**
     * @notice Emitted when agent changes availability
     * @param agent Address of the agent
     * @param available New availability status
     */
    event AgentAvailabilitySet(
        address indexed agent,
        bool available
    );

    /**
     * @notice Emitted when a DAO-controlled parameter is updated
     * @dev Generic event kept for future modules; prefer dedicated events when possible.
     * @param paramName Name of the parameter
     * @param newValue New value
     */
    event ParameterUpdated(string paramName, uint256 newValue);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                FEE MANAGER EVENTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Emitted when a token is added to whitelist
     * @param token Address of the whitelisted token
     * @param minimum Minimum escrow amount for this token
     */
    event TokenWhitelisted(address indexed token, uint256 minimum);

    /**
     * @notice Emitted when a token is removed from whitelist
     * @param token Address of the removed token
     */
    event TokenRemoved(address indexed token);

    /**
     * @notice Emitted when token minimum is updated
     * @param token Address of the token
     * @param oldMinimum Previous minimum
     * @param newMinimum New minimum
     */
    event TokenMinimumUpdated(
        address indexed token,
        uint256 oldMinimum,
        uint256 newMinimum
    );

    /**
     * @notice Emitted when treasury address is updated
     * @param oldTreasury Previous treasury address
     * @param newTreasury New treasury address
     */
    event TreasuryUpdated(address oldTreasury, address newTreasury);

    /**
     * @notice Emitted when token fee configuration is updated
     * @param token Address of the token
     * @param feeBps Fee in basis points
     * @param minFee Minimum fee in token units
     * @param maxFee Maximum fee in token units
     */
    event TokenFeeConfigUpdated(
        address indexed token,
        uint256 feeBps,
        uint256 minFee,
        uint256 maxFee
    );
}
