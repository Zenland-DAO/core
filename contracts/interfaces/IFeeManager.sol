// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypes} from "../libraries/EscrowTypes.sol";

/**
 * @title IFeeManager
 * @author Zenland
 * @dev dikobay
 * @notice Interface for the FeeManager contract
 * @dev FeeManager handles token whitelist management and fee calculation for the protocol.
 *      All fee values are stored as absolute token units (not percentages).
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    RESPONSIBILITIES
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. Token Whitelist: Controls which tokens can be used for escrows
 * 2. Fee Calculation: Calculates protocol fees with min/max bounds
 * 3. Token Minimums: Enforces minimum escrow amounts per token
 * 4. Treasury Management: Stores the treasury address for fee collection
 * 
 * NOTE: FeeManager does NOT collect fees directly.
 * The Factory transfers fees to treasury during createEscrow().
 */
interface IFeeManager {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  FEE CALCULATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Calculate the protocol fee for an escrow amount
     * @dev Fee formula: max(minFee, min(maxFee, amount * feeBps / 10000))
     *      This ensures fees are bounded within reasonable limits.
     * 
     * @param token The token address (must be whitelisted)
     * @param amount The escrow amount in token units
     * @return fee The calculated fee in token units
     * 
     * @custom:example For USDC with feeBps=100 (1%), minFee=$0.50, maxFee=$50:
     *   - $25 trade → $0.25 calculated, returns $0.50 (min applied)
     *   - $100 trade → $1.00 calculated, returns $1.00
     *   - $10,000 trade → $100 calculated, returns $50 (max applied)
     */
    function calculateFee(
        address token,
        uint256 amount
    ) external view returns (uint256 fee);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 TOKEN VALIDATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Check if a token is whitelisted for escrows
     * @param token The token address to validate
     * @return isValid True if the token is whitelisted
     */
    function validateToken(address token) external view returns (bool isValid);

    /**
     * @notice Get the minimum escrow amount for a token
     * @param token The token address
     * @return minimum The minimum amount in token units
     */
    function getTokenMinimum(address token) external view returns (uint256 minimum);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Get the treasury address where fees are sent
     * @return The treasury address (typically DAO Timelock)
     */
    function treasury() external view returns (address);

    /**
     * @notice Get full configuration for a token
     * @param token The token address
     * @return config The TokenConfig struct containing all settings
     */
    function getTokenConfig(
        address token
    ) external view returns (EscrowTypes.TokenConfig memory config);

    /**
     * @notice Get list of all whitelisted tokens
     * @return tokens Array of whitelisted token addresses
     */
    function getWhitelistedTokens() external view returns (address[] memory tokens);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              ADMIN FUNCTIONS (DAO)
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Add a token to the whitelist with full configuration
     * @dev Only callable by DAO (owner)
     * 
     * @param token The token address to whitelist
     * @param minimum Minimum escrow amount (must be > 0)
     * @param feeBps Fee percentage in basis points (e.g., 100 = 1%)
     * @param minFee Minimum fee in token units
     * @param maxFee Maximum fee in token units (must be >= minFee)
     */
    function addWhitelistedToken(
        address token,
        uint256 minimum,
        uint256 feeBps,
        uint256 minFee,
        uint256 maxFee
    ) external;

    /**
     * @notice Remove a token from the whitelist
     * @dev Only callable by DAO (owner). Existing escrows with this token
     *      will continue to function, but new escrows cannot be created.
     * 
     * @param token The token address to remove
     */
    function removeWhitelistedToken(address token) external;

    /**
     * @notice Update the minimum escrow amount for a token
     * @dev Only callable by DAO (owner)
     * 
     * @param token The token address
     * @param minimum New minimum amount (must be > 0)
     */
    function updateTokenMinimum(address token, uint256 minimum) external;

    /**
     * @notice Update fee configuration for a token
     * @dev Only callable by DAO (owner)
     * 
     * @param token The token address
     * @param feeBps New fee percentage in basis points
     * @param minFee New minimum fee in token units
     * @param maxFee New maximum fee in token units
     */
    function updateTokenFeeConfig(
        address token,
        uint256 feeBps,
        uint256 minFee,
        uint256 maxFee
    ) external;

    /**
     * @notice Update the treasury address
     * @dev Only callable by DAO (owner)
     * 
     * @param newTreasury The new treasury address (cannot be zero)
     */
    function setTreasury(address newTreasury) external;
}
