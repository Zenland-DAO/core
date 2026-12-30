// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {FeeManager} from "./FeeManager.sol";

/**
 * @title FeeManagerV2
 * @author Zenland
 * @notice The fee manager every v2 deployment uses: v1's FeeManager, unchanged, except that ownership can't be
 *         given up. FeeManager.sol stays as the source of the live v1 contract.
 *
 * Rule a future edit must keep (test in test/solidity/FeeManagerV2.t.sol):
 * - renounceOwnership always reverts. Without an owner no token could be listed, unlisted or re-priced and the
 *   treasury could never move again; on Arbitrum, Base and Polygon the owner is the DAO's alias / Fx receiver, which
 *   nothing could restore. Ownership still moves with transferOwnership.
 */
contract FeeManagerV2 is FeeManager {
    error Fee__RenounceDisabled();

    constructor(address initialOwner, address treasury_) FeeManager(initialOwner, treasury_) {}

    function renounceOwnership() public pure override {
        revert Fee__RenounceDisabled();
    }
}
