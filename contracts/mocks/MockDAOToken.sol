// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";

/**
 * @title MockDAOToken
 * @notice Mock ERC20Votes token for testing agent staking
 * @dev Simplified version of DAOToken for testing purposes
 *      - Has voting capabilities (ERC20Votes)
 *      - Supports gasless approvals (ERC20Permit)
 *      - Auto-delegates on first receive (like production DAOToken)
 */
contract MockDAOToken is ERC20, ERC20Permit, ERC20Votes {
    /// @notice Tracks addresses that have received tokens (for auto-delegation)
    mapping(address => bool) private _hasReceivedTokens;

    constructor(
        string memory name_,
        string memory symbol_
    ) ERC20(name_, symbol_) ERC20Permit(name_) {}

    /**
     * @notice Mint tokens to an address (for testing)
     * @param to Recipient address
     * @param amount Amount to mint
     */
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /**
     * @notice Burn tokens from an address (for testing)
     * @param from Address to burn from
     * @param amount Amount to burn
     */
    function burn(address from, uint256 amount) external {
        _burn(from, amount);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 CLOCK FUNCTIONS (ERC6372)
    // ═══════════════════════════════════════════════════════════════════════════════════

    function clock() public view override returns (uint48) {
        return uint48(block.timestamp);
    }

    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               INTERNAL OVERRIDES
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _update(
        address from,
        address to,
        uint256 value
    ) internal override(ERC20, ERC20Votes) {
        super._update(from, to, value);

        // Auto-delegate to self on first receive (like production DAOToken)
        if (to != address(0) && !_hasReceivedTokens[to]) {
            _hasReceivedTokens[to] = true;
            _delegate(to, to);
        }
    }

    function nonces(
        address owner
    ) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }
}
