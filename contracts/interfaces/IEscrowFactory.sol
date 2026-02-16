// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypes} from "../libraries/EscrowTypes.sol";

/**
 * @title IEscrowFactory
 * @author Zenland
 * @notice Interface for the EscrowFactory contract
 * @dev EscrowFactory deploys escrow contracts as minimal proxies (EIP-1167 clones)
 *      using CREATE2 for deterministic addresses.
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    KEY FEATURES
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. Deterministic Addresses: predictAddress() returns the escrow address BEFORE creation
 * 2. Atomic Create+Fund: Escrow is created and funded in a single transaction
 * 3. Version Management: Multiple escrow implementations can be registered
 * 4. Safety Guards: expectedEscrow parameter prevents PDF/address mismatch
 * 5. Seller acceptance window: escrows start in PENDING until seller accepts
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                  FRONTEND WORKFLOW
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. UI generates `userSalt` (random bytes32)
 * 2. UI calls `quoteCreateEscrow(...)` → gets `predictedEscrow`, `versionUsed`, `creationFee`
 * 3. UI generates PDF including `predictedEscrow` and all terms
 * 4. UI computes `termsHash = keccak256(pdfBytes)`
 * 5. User approves token for `amount + creationFee`
 * 6. UI submits `createEscrow(..., termsHash, versionUsed, expectedEscrow=predictedEscrow)`
 * 7. Factory creates escrow at predicted address, transfers funds atomically
 */
interface IEscrowFactory {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               ADDRESS PREDICTION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Predict the escrow address before creation
     * @dev Uses CREATE2 with: finalSalt = keccak256(userSalt, buyer)
     *      This ensures each buyer can use the same userSalt without collision.
     * 
     * @param userSalt User-provided salt for address generation
     * @param buyer Address of the buyer (msg.sender in createEscrow)
     * @param version Implementation version (0 = use default)
     * @return escrow The predicted escrow address
     */
    function predictAddress(
        bytes32 userSalt,
        address buyer,
        uint256 version
    ) external view returns (address escrow);

    /**
     * @notice Get all information needed to create an escrow
     * @dev Single source of truth for frontend. Returns predicted address, fee, etc.
     *      Note: Does NOT take termsHash because that requires the PDF (which needs
     *      predictedEscrow to generate).
     * 
     * @param userSalt User-provided salt
     * @param buyer Address of the buyer
     * @param token ERC20 token for payment
     * @param amount Net escrow amount
     * @param versionHint Desired version (0 = use default)
     * @return quote EscrowQuote struct with all creation details
     */
    function quoteCreateEscrow(
        bytes32 userSalt,
        address buyer,
        address token,
        uint256 amount,
        uint256 versionHint
    ) external view returns (EscrowTypes.EscrowQuote memory quote);

    /**
     * @notice Quote escrow creation including agent assignment fee
     * @dev Same as quoteCreateEscrow but includes agent so frontend can show
     *      the up-front assignmentFee (paid immediately to the agent).
     */
    function quoteCreateEscrowWithAgent(
        bytes32 userSalt,
        address buyer,
        address agent,
        address token,
        uint256 amount,
        uint256 versionHint
    ) external view returns (EscrowTypes.EscrowQuote memory quote);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               ESCROW CREATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Create a new escrow contract (ATOMIC: creates and funds in one tx)
     * @dev Buyer calls this after approving (amount + fee) tokens.
     *      The factory:
     *      1. Validates all parameters
     *      2. Deploys clone at deterministic address
     *      3. Transfers creation fee to treasury
     *      4. Transfers escrow amount to the new escrow
     *      5. Initializes the escrow
     * 
     * @param params CreateEscrowParams struct containing:
     *        - userSalt: User-provided salt for deterministic address
     *        - seller: Address of the seller
     *        - agent: Address of the agent (address(0) for locked escrow)
     *        - token: ERC20 token for payment
     *        - amount: Net escrow amount (buyer pays this + creation fee)
     *        - buyerProtectionTime: Duration seller must wait after fulfillment
     *        - termsHash: Hash of the PDF contract terms
     *        - version: Implementation version (0 = use default)
     *        - expectedEscrow: Expected escrow address (safety check)
     * @return escrow The created escrow address
     * 
     * @custom:requirements
     * - Token must be whitelisted
     * - Amount must be >= token minimum
     * - buyerProtectionTime must be >= MIN_BUYER_PROTECTION_TIME
     * - If agent != address(0), agent must pass validation
     * - Caller must have approved (amount + fee) tokens to factory
     * - expectedEscrow must match computed address
     */
    function createEscrow(
        EscrowTypes.CreateEscrowParams calldata params
    ) external returns (address escrow);

    /**
     * @notice Create escrow with ERC20Permit for gasless approval
     * @dev Same as createEscrow but uses permit signature for token approval.
     *      Falls back to traditional allowance if permit fails.
     * 
     * @param params CreateEscrowParams struct with escrow parameters
     * @param permit PermitParams struct with ERC20 permit signature
     * @return escrow The created escrow address
     */
    function createEscrowWithPermit(
        EscrowTypes.CreateEscrowParams calldata params,
        EscrowTypes.PermitParams calldata permit
    ) external returns (address escrow);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Get implementation address for a version
     * @param version The version number
     * @return implementation The implementation contract address
     */
    function escrowImplementations(uint256 version) external view returns (address implementation);

    /**
     * @notice Get the latest registered version number
     * @return The latest version
     */
    function latestVersion() external view returns (uint256);

    /**
     * @notice Get the default version used when version=0
     * @return The default version number
     */
    function defaultVersion() external view returns (uint256);

    /**
     * @notice Check if an address is a registered escrow
     * @dev Used by AgentRegistry to validate escrow callbacks
     * 
     * @param escrow The address to check
     * @return isRegistered True if this is a registered escrow
     */
    function isEscrow(address escrow) external view returns (bool isRegistered);

    /**
     * @notice Get the agent registry address
     * @return The AgentRegistry contract address
     */
    function agentRegistry() external view returns (address);

    /**
     * @notice Get the fee manager address
     * @return The FeeManager contract address
     */
    function feeManager() external view returns (address);

    /**
     * @notice Get the current agent response timeout
     * @dev This value is snapshotted to each escrow at creation
     * 
     * @return The timeout in seconds
     */
    function agentResponseTime() external view returns (uint256);

    /**
     * @notice Get the current seller acceptance window
     * @dev This value is snapshotted to each escrow at creation
     */
    function sellerAcceptTime() external view returns (uint256);

    /**
     * @notice Get the minimum buyer protection time constant
     * @return The minimum protection time in seconds (1 day in V1)
     */
    function MIN_BUYER_PROTECTION_TIME() external view returns (uint256);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              ADMIN FUNCTIONS (DAO)
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Register a new escrow implementation version
     * @dev Only callable by DAO (owner). Version 0 is reserved.
     * 
     * @param version The version number to register
     * @param implementation The implementation contract address
     */
    function registerImplementation(uint256 version, address implementation) external;

    /**
     * @notice Set the default version used when version=0 is passed
     * @dev Only callable by DAO (owner)
     * 
     * @param version The version to use as default
     */
    function setDefaultVersion(uint256 version) external;

    /**
     * @notice Update the agent registry reference
     * @dev Only callable by DAO (owner)
     * 
     * @param agentRegistry_ New AgentRegistry address
     */
    function setAgentRegistry(address agentRegistry_) external;

    /**
     * @notice Update the fee manager reference
     * @dev Only callable by DAO (owner)
     * 
     * @param feeManager_ New FeeManager address
     */
    function setFeeManager(address feeManager_) external;

    /**
     * @notice Update the agent response timeout
     * @dev Only callable by DAO (owner). Only affects future escrows.
     * 
     * @param responseTime New timeout in seconds
     */
    function setAgentResponseTime(uint256 responseTime) external;

    /**
     * @notice Update the seller acceptance window for future escrows
     * @dev Only callable by DAO (owner). Only affects future escrows.
     */
    function setSellerAcceptTime(uint256 acceptTime) external;

    // ═══════════════════════════════════════════════════════════════════════════════
    //                           OPTIONAL VERSION METADATA
    // ═══════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Get the semver metadata for a numeric implementation version
     * @dev Optional, for off-chain UX/debugging. Returns empty string if unset.
     */
    function implementationSemver(uint256 version) external view returns (string memory);

    /**
     * @notice Set semver metadata for an existing registered version
     * @dev Only callable by DAO (owner)
     */
    function setImplementationSemver(uint256 version, string calldata semver) external;
}
