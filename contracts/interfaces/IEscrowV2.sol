// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypesV2} from "../libraries/EscrowTypesV2.sol";

/// @notice What EscrowFactoryV2 needs from an escrow implementation of API version 2.
interface IEscrowV2 {
    function initialize(EscrowTypesV2.EscrowInitParams calldata params) external;
    function escrowApiVersion() external pure returns (uint256);
}
