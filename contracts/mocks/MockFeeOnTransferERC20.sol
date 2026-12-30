// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {MockERC20} from "./MockERC20.sol";

/**
 * @title MockFeeOnTransferERC20
 * @notice Burns 1 % of every transfer, as USDT could if its fee switch were turned on. Tests that a contract credits
 *         what arrived, not what was asked for (AgentRegistryV2).
 */
contract MockFeeOnTransferERC20 is MockERC20 {
    constructor(string memory name_, string memory symbol_, uint8 decimals_) MockERC20(name_, symbol_, decimals_) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}
