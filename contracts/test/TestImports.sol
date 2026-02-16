// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title TestImports
 * @notice This file exists solely to force compilation of OpenZeppelin contracts
 *         that are needed for testing but not imported elsewhere in the codebase.
 */

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {EscrowFactory} from "../core/EscrowFactory.sol";

/**
 * @title TestEscrowFactory
 * @notice A testable version of EscrowFactory that can be deployed directly without a proxy.
 * @dev This contract removes the _disableInitializers() call from the constructor,
 *      allowing it to be initialized directly for testing purposes.
 *      DO NOT USE IN PRODUCTION - this is only for testing.
 */
contract TestEscrowFactory is EscrowFactory {
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // Empty constructor - don't call _disableInitializers()
        // This allows the contract to be initialized directly for testing
    }
}
