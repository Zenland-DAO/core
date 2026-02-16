// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title EscrowTypes
 * @author Zenland
 * @notice Shared type definitions for the Zenland V2 Escrow System
 * @dev This library contains all enums and structs used across the escrow contracts.
 *      Centralized here to ensure consistency and enable easy imports.
 * 
 */
library EscrowTypes {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                     ENUMS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Escrow lifecycle states
     * @dev State transitions are strictly controlled by the EscrowImplementation contract.
     *      Terminal states: RELEASED, AGENT_RESOLVED, REFUNDED, SPLIT
     * 
     * State Machine:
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
     */
    enum EscrowState {
        PENDING,        // 0 - Escrow created + funded, waiting for seller accept/decline
        ACTIVE,         // 1 - Seller accepted; normal escrow flow starts
        FULFILLED,      // 2 - Seller confirmed delivery
        RELEASED,       // 3 - Funds released to seller (terminal)
        DISPUTED,       // 4 - Buyer opened dispute
        AGENT_INVITED,  // 5 - Agent invited to resolve
        AGENT_RESOLVED, // 6 - Agent resolved the dispute (terminal)
        REFUNDED,       // 7 - Refunded to buyer (terminal)
        SPLIT           // 8 - Mutual split executed (terminal)
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    STRUCTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Token configuration for whitelisted tokens in FeeManager
     * @dev All fee values are stored as absolute token units, not percentages.
     *      This allows precise control across tokens with different decimals (6 vs 18).
     * 
     * @param isWhitelisted Whether the token is currently accepted
     * @param minimum Minimum escrow amount for this token (in token units)
     * @param feeBps Protocol fee in basis points (e.g., 100 = 1%)
     * @param minFee Minimum fee in absolute token units (e.g., 500000 for $0.50 USDC)
     * @param maxFee Maximum fee in absolute token units (e.g., 50000000 for $50 USDC)
     */
    struct TokenConfig {
        bool isWhitelisted;
        uint256 minimum;
        uint256 feeBps;
        uint256 minFee;
        uint256 maxFee;
    }

    /**
     * @notice Agent information stored in AgentRegistry
     * @dev Implements dual staking model: stablecoin stake (for MAV) + DAO token stake (for alignment)
     * 
     * MAV Calculation:
     * - normalizedStakeWad = stablecoinStake * 10^(18 - stablecoinDecimals)
     * - MAV = normalizedStakeWad * mavMultiplier
     * 
     * Profile Fields:
     * - description: Agent bio, max 150 chars (e.g., "Bitcoin Forum member since 2015")
     * - contact: How to reach agent, max 50 chars (e.g., "telegram:@agentAlice")
     * 
     * @param isActive Whether the agent is registered and staked
     * @param isAvailable Agent-controlled toggle to temporarily disable selection
     * @param stablecoinToken Address of the stablecoin used for stake (USDC/USDT)
     * @param stablecoinDecimals Cached decimals of the stablecoin (6 or 18)
     * @param stablecoinStake Native units of stablecoin staked
     * @param normalizedStakeWad Stake normalized to 18-decimal WAD format
     * @param daoTokenStake Amount of DAO tokens staked for alignment
     * @param feeBps Agent's fee in basis points (e.g., 300 = 3%)
     * @param description Agent bio/background (max 150 chars)
     * @param contact Agent contact method (max 50 chars)
     * @param lastEngagementTimestamp Last time agent was involved in a case
     * @param totalResolved Total number of disputes resolved
     * @param registrationTime When the agent first registered
     * @param activeCases Number of currently open disputes for this agent
     */
    struct AgentInfo {
        bool isActive;
        bool isAvailable;
        address stablecoinToken;
        uint8 stablecoinDecimals;
        uint256 stablecoinStake;
        uint256 normalizedStakeWad;
        uint256 daoTokenStake;
        /// @notice Fee charged when agent resolves a dispute (basis points)
        uint256 disputeFeeBps;

        /// @notice Fee charged up-front when agent is assigned at escrow creation (basis points)
        uint256 assignmentFeeBps;
        string description;
        string contact;
        uint256 lastEngagementTimestamp;
        uint256 totalResolved;
        uint256 registrationTime;
        uint256 activeCases;
    }

    /**
     * @notice Parameters for creating a new escrow
     * @dev Used by EscrowFactory.createEscrow() to bundle parameters and avoid stack depth issues
     * 
     * @param userSalt User-provided salt for deterministic address generation
     * @param seller Address of the seller
     * @param agent Address of the agent (address(0) for locked escrow)
     * @param token ERC20 token address for payment
     * @param amount Net escrow amount (buyer pays this + creation fee)
     * @param buyerProtectionTime Duration seller must wait after fulfillment before claiming
     * @param termsHash Hash of the PDF contract terms
     * @param version Escrow implementation version (0 = use default)
     * @param expectedEscrow Expected escrow address (safety check against PDF mismatch)
     */
    struct CreateEscrowParams {
        bytes32 userSalt;
        address seller;
        address agent;
        address token;
        uint256 amount;
        uint256 buyerProtectionTime;
        bytes32 termsHash;
        uint256 version;
        address expectedEscrow;
    }

    /**
     * @notice ERC20 Permit signature parameters
     * @dev Used by EscrowFactory.createEscrowWithPermit() for gasless approval
     * 
     * @param deadline Permit signature deadline timestamp
     * @param v ECDSA signature component v
     * @param r ECDSA signature component r
     * @param s ECDSA signature component s
     */
    struct PermitParams {
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /**
     * @notice Return value from quoteCreateEscrow()
     * @dev Provides all information needed by frontend to generate PDF and submit transaction
     * 
     * @param predictedEscrow Deterministic address of the escrow that will be created
     * @param finalSalt The computed salt (keccak256(userSalt, buyer))
     * @param versionUsed The actual version that will be used (resolved from hint)
     * @param creationFee Protocol fee to be paid at creation
     */
    struct EscrowQuote {
        address predictedEscrow;
        bytes32 finalSalt;
        uint256 versionUsed;
        uint256 creationFee;

        /// @notice Up-front agent assignment fee (0 if agent not provided)
        uint256 assignmentFee;
    }

    /**
     * @notice Initialization parameters for EscrowImplementation
     * @dev Passed from Factory to Escrow during clone initialization
     * 
     * @param buyer Address of the buyer (escrow creator)
     * @param seller Address of the seller
     * @param agent Address of the agent (address(0) for locked escrow)
     * @param token ERC20 token address
     * @param amount Net escrowed amount
     * @param buyerProtectionTime Protection period duration
     * @param termsHash Hash of contract terms PDF
     * @param agentResponseTime Snapshotted timeout for agent response
     * @param contractValueWad Amount normalized to 18-decimal WAD
     * @param factory Address of the EscrowFactory
     * @param feeManager Address of the FeeManager
     * @param agentRegistry Address of the AgentRegistry
     */
    struct EscrowInitParams {
        address buyer;
        address seller;
        address agent;
        address token;
        uint256 amount;
        uint256 buyerProtectionTime;
        bytes32 termsHash;
        uint256 agentResponseTime;
        /// @notice Seller acceptance window (seconds), snapshotted from Factory at creation
        uint256 sellerAcceptTime;
        uint256 contractValueWad;
        address factory;
        address feeManager;
        address agentRegistry;
    }
}
