// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Test-only: an agent registry that reverts on every call. Escrow v2 must never call a registry.
contract MockRevertingRegistry {
    fallback() external {
        revert("registry called");
    }
}
