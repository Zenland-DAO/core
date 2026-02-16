// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {ERC20PermitUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20PermitUpgradeable.sol";
import {ERC20VotesUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20VotesUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {NoncesUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/NoncesUpgradeable.sol";

/**
 * @title DAOToken
 * @author Zenland
 * @notice ERC20 governance token with voting capabilities, designed for minimal proxy (EIP-1167) deployment
 * @dev Implementation contract for DAO governance tokens deployed via DAOFactory
 * 
 * Features:
 * - ERC20Votes: Tracks voting power with historical checkpoints for governance
 * - ERC20Permit: Gasless approvals via EIP-2612 signatures
 * - Auto-delegation: First-time token recipients automatically self-delegate
 * - 18 decimals (standard ERC20)
 */
contract DAOToken is 
    Initializable, 
    ERC20Upgradeable, 
    ERC20PermitUpgradeable, 
    ERC20VotesUpgradeable 
{
    /// @notice Tracks addresses that have received tokens (for auto-delegation)
    mapping(address => bool) private _hasReceivedTokens;

    /**
     * @notice Disables initialization on the implementation contract
     * @custom:oz-upgrades-unsafe-allow constructor
     */
    constructor() {
        _disableInitializers();
    }

    /**
     * @notice Initializes a new DAO governance token (called once per clone)
     * @param name_ The name of the token (e.g., "MyDAO Token")
     * @param symbol_ The symbol of the token (e.g., "MDT")
     * @param totalSupply_ Total supply to mint in wei
     * @param mintTo_ Address to receive the initial supply
     */
    function initialize(
        string memory name_,
        string memory symbol_,
        uint256 totalSupply_,
        address mintTo_
    ) external initializer {
        __ERC20_init(name_, symbol_);
        __ERC20Permit_init(name_);
        __ERC20Votes_init();

        _mint(mintTo_, totalSupply_);
    }

    /**
     * @notice Returns the current clock value for governance (timestamp)
     * @return Current block timestamp as uint48
     */
    function clock() public view override returns (uint48) {
        return uint48(block.timestamp);
    }

    /**
     * @notice Returns the clock mode description
     * @return Mode string indicating timestamp-based timing
     */
    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    /**
     * @dev Internal update function with auto-delegation feature
     */
    function _update(
        address from,
        address to,
        uint256 value
    ) internal override(ERC20Upgradeable, ERC20VotesUpgradeable) {
        super._update(from, to, value);

        // Auto-delegate to self on first receive
        if (to != address(0) && !_hasReceivedTokens[to]) {
            _hasReceivedTokens[to] = true;
            _delegate(to, to);
        }
    }

    /**
     * @dev Override for ERC20Permit nonces
     */
    function nonces(
        address owner
    ) public view override(ERC20PermitUpgradeable, NoncesUpgradeable) returns (uint256) {
        return super.nonces(owner);
    }
}
