// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TimelockControllerUpgradeable} from "@openzeppelin/contracts-upgradeable/governance/TimelockControllerUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

/**
 * @title DAOTimelock
 * @author Zenland
 * @notice TimelockController for DAO treasury management, designed for minimal proxy (EIP-1167) deployment
 * @dev Implementation contract for DAO timelocks deployed via DAOFactory
 * 
 * Features:
 * - Inherits all TimelockController functionality (scheduling, execution, delays)
 * - PROPOSER_ROLE: Governor can propose/schedule operations
 * - EXECUTOR_ROLE: Anyone can execute (set to address(0))
 * - CANCELLER_ROLE: Governor can cancel operations
 * - Fixed minimum delay configured during initialization
 */
contract DAOTimelock is Initializable, TimelockControllerUpgradeable {
    /**
     * @notice Disables initialization on the implementation contract
     * @custom:oz-upgrades-unsafe-allow constructor
     */
    constructor() {
        _disableInitializers();
    }

    /**
     * @notice Initializes a new DAO Timelock (called once per clone)
     * @param minDelay_ The minimum delay in seconds for timelock operations
     * @param admin_ The initial admin address (typically the factory, which renounces after setup)
     */
    function initialize(
        uint256 minDelay_,
        address admin_
    ) external initializer {
        // Empty arrays for proposers and executors - will be set up by factory
        address[] memory proposers = new address[](0);
        address[] memory executors = new address[](1);
        executors[0] = address(0); // Anyone can execute

        __TimelockController_init(minDelay_, proposers, executors, admin_);
    }
}
