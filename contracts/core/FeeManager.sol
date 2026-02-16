// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IFeeManager} from "../interfaces/IFeeManager.sol";
import {EscrowTypes} from "../libraries/EscrowTypes.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";

/**
 * @title FeeManager
 * @author Zenland
 * @notice Manages token whitelist and fee calculation for the Zenland escrow protocol
 * @dev This contract is responsible for:
 *      - Maintaining a whitelist of accepted tokens
 *      - Enforcing minimum escrow amounts per token
 *      - Calculating protocol fees with min/max bounds
 *      - Storing the treasury address for fee collection
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    KEY DESIGN DECISIONS
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. Fee Bounds as Absolute Values:
 *    - minFee and maxFee are stored in token units (not bps)
 *    - This allows precise control across tokens with different decimals
 *    - Example: $0.50 USDC = 500000 (6 decimals), $0.50 DAI = 500000000000000000 (18 decimals)
 * 
 * 2. No Fee Collection:
 *    - FeeManager only calculates fees and stores configuration
 *    - EscrowFactory handles actual fee transfers to treasury
 *    - This simplifies trust boundaries and reduces external calls
 * 
 * 3. DAO Ownership:
 *    - All administrative functions require DAO (owner) approval
 *    - Ownership should be transferred to DAO Timelock after deployment
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    FEE CALCULATION
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * fee = max(minFee, min(maxFee, amount * feeBps / 10000))
 * 
 * Examples (with feeBps=100, minFee=$0.50, maxFee=$50):
 * - $25 trade → $0.25 calculated → $0.50 (min applied)
 * - $100 trade → $1.00 calculated → $1.00
 * - $10,000 trade → $100 calculated → $50 (max applied)
 */
contract FeeManager is IFeeManager, Ownable {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    CONSTANTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Maximum fee percentage allowed (100% = 10000 bps)
    uint256 public constant MAX_FEE_BPS = 10000;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                     STORAGE
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Treasury address where protocol fees are sent
    /// @dev Should be the DAO Timelock or a multisig
    address public override treasury;

    /// @notice Configuration for each token
    /// @dev Maps token address to its configuration (whitelist status, fees, minimum)
    mapping(address => EscrowTypes.TokenConfig) private _tokenConfigs;

    /// @notice Array of all whitelisted tokens for enumeration
    /// @dev Used by frontend to display available tokens
    address[] private _whitelistedTokens;

    /// @notice Index of each token in the whitelist array (1-indexed for existence check)
    /// @dev Maps token address to its index in _whitelistedTokens + 1
    mapping(address => uint256) private _tokenIndex;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                   CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Initialize the FeeManager with initial owner and treasury
     * @dev Owner should be deployer initially, then transferred to DAO Timelock
     * 
     * @param initialOwner Address of the initial owner (typically deployer)
     * @param treasury_ Address where protocol fees will be sent
     */
    constructor(address initialOwner, address treasury_) Ownable(initialOwner) {
        if (treasury_ == address(0)) {
            revert EscrowErrors.Fee__TreasuryIsZeroAddress();
        }
        treasury = treasury_;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  FEE CALCULATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IFeeManager
     * @dev Implements bounded fee calculation: max(minFee, min(maxFee, amount * feeBps / 10000))
     *      Reverts if token is not whitelisted.
     */
    function calculateFee(
        address token,
        uint256 amount
    ) external view override returns (uint256 fee) {
        EscrowTypes.TokenConfig storage config = _tokenConfigs[token];
        
        // Validate token is whitelisted
        if (!config.isWhitelisted) {
            revert EscrowErrors.Fee__TokenNotWhitelisted(token);
        }

        // Calculate percentage-based fee
        uint256 percentFee = (amount * config.feeBps) / MAX_FEE_BPS;

        // Apply min/max bounds
        if (percentFee < config.minFee) {
            return config.minFee;
        }
        if (percentFee > config.maxFee) {
            return config.maxFee;
        }
        return percentFee;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 TOKEN VALIDATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IFeeManager
     */
    function validateToken(address token) external view override returns (bool isValid) {
        return _tokenConfigs[token].isWhitelisted;
    }

    /**
     * @inheritdoc IFeeManager
     * @dev Returns 0 if token is not whitelisted
     */
    function getTokenMinimum(address token) external view override returns (uint256 minimum) {
        return _tokenConfigs[token].minimum;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IFeeManager
     */
    function getTokenConfig(
        address token
    ) external view override returns (EscrowTypes.TokenConfig memory config) {
        return _tokenConfigs[token];
    }

    /**
     * @inheritdoc IFeeManager
     * @dev Returns a copy of the array, safe for frontend enumeration
     */
    function getWhitelistedTokens() external view override returns (address[] memory tokens) {
        return _whitelistedTokens;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              ADMIN FUNCTIONS (DAO)
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IFeeManager
     * @dev Validates all parameters before adding:
     *      - Token address cannot be zero
     *      - Token must not already be whitelisted
     *      - Minimum must be greater than zero
     *      - minFee must be <= maxFee
     *      - feeBps must be <= MAX_FEE_BPS
     */
    function addWhitelistedToken(
        address token,
        uint256 minimum,
        uint256 feeBps,
        uint256 minFee,
        uint256 maxFee
    ) external override onlyOwner {
        // Validate inputs
        if (token == address(0)) {
            revert EscrowErrors.Fee__TokenIsZeroAddress();
        }
        if (_tokenConfigs[token].isWhitelisted) {
            revert EscrowErrors.Fee__TokenAlreadyWhitelisted(token);
        }
        if (minimum == 0) {
            revert EscrowErrors.Fee__MinimumIsZero();
        }
        if (minFee > maxFee) {
            revert EscrowErrors.Fee__MinFeeExceedsMaxFee(minFee, maxFee);
        }
        if (feeBps > MAX_FEE_BPS) {
            revert EscrowErrors.Fee__FeeBpsExceedsMax(feeBps);
        }

        // Store configuration
        _tokenConfigs[token] = EscrowTypes.TokenConfig({
            isWhitelisted: true,
            minimum: minimum,
            feeBps: feeBps,
            minFee: minFee,
            maxFee: maxFee
        });

        // Add to enumerable array (1-indexed for existence check)
        _whitelistedTokens.push(token);
        _tokenIndex[token] = _whitelistedTokens.length;

        emit EscrowEvents.TokenWhitelisted(token, minimum);
    }

    /**
     * @inheritdoc IFeeManager
     * @dev Removes token from whitelist but existing escrows continue to function.
     *      Uses swap-and-pop for gas-efficient array removal.
     */
    function removeWhitelistedToken(address token) external override onlyOwner {
        // Validate token is whitelisted
        if (!_tokenConfigs[token].isWhitelisted) {
            revert EscrowErrors.Fee__TokenNotWhitelisted(token);
        }

        // Clear configuration
        delete _tokenConfigs[token];

        // Remove from array using swap-and-pop
        uint256 index = _tokenIndex[token] - 1; // Convert to 0-indexed
        uint256 lastIndex = _whitelistedTokens.length - 1;

        if (index != lastIndex) {
            // Swap with last element
            address lastToken = _whitelistedTokens[lastIndex];
            _whitelistedTokens[index] = lastToken;
            _tokenIndex[lastToken] = index + 1; // Store 1-indexed
        }

        // Remove last element
        _whitelistedTokens.pop();
        delete _tokenIndex[token];

        emit EscrowEvents.TokenRemoved(token);
    }

    /**
     * @inheritdoc IFeeManager
     */
    function updateTokenMinimum(address token, uint256 minimum) external override onlyOwner {
        // Validate token is whitelisted
        if (!_tokenConfigs[token].isWhitelisted) {
            revert EscrowErrors.Fee__TokenNotWhitelisted(token);
        }
        if (minimum == 0) {
            revert EscrowErrors.Fee__MinimumIsZero();
        }

        uint256 oldMinimum = _tokenConfigs[token].minimum;
        _tokenConfigs[token].minimum = minimum;

        emit EscrowEvents.TokenMinimumUpdated(token, oldMinimum, minimum);
    }

    /**
     * @inheritdoc IFeeManager
     */
    function updateTokenFeeConfig(
        address token,
        uint256 feeBps,
        uint256 minFee,
        uint256 maxFee
    ) external override onlyOwner {
        // Validate token is whitelisted
        if (!_tokenConfigs[token].isWhitelisted) {
            revert EscrowErrors.Fee__TokenNotWhitelisted(token);
        }
        if (minFee > maxFee) {
            revert EscrowErrors.Fee__MinFeeExceedsMaxFee(minFee, maxFee);
        }
        if (feeBps > MAX_FEE_BPS) {
            revert EscrowErrors.Fee__FeeBpsExceedsMax(feeBps);
        }

        // Update fee configuration
        _tokenConfigs[token].feeBps = feeBps;
        _tokenConfigs[token].minFee = minFee;
        _tokenConfigs[token].maxFee = maxFee;

        emit EscrowEvents.TokenFeeConfigUpdated(token, feeBps, minFee, maxFee);
    }

    /**
     * @inheritdoc IFeeManager
     */
    function setTreasury(address newTreasury) external override onlyOwner {
        if (newTreasury == address(0)) {
            revert EscrowErrors.Fee__TreasuryIsZeroAddress();
        }

        address oldTreasury = treasury;
        treasury = newTreasury;

        emit EscrowEvents.TreasuryUpdated(oldTreasury, newTreasury);
    }
}
