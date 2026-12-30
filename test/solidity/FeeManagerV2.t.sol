// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeManagerV2} from "../../contracts/core/FeeManagerV2.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/**
 * @title FeeManagerV2Test
 * @notice D23 (docs/v2-spec.md, v2-plan Z21): v1's FeeManager with renounceOwnership disabled. Everything else is
 *         v1's code, tested in FeeManager.t.sol; here only what differs and the owner-only rules around it.
 */
contract FeeManagerV2Test is Test {
    FeeManagerV2 feeManager;
    MockERC20 usdc;
    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    address stranger = makeAddr("stranger");

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        feeManager = new FeeManagerV2(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
    }

    function test_renounceOwnership_alwaysReverts() public {
        vm.prank(dao);
        vm.expectRevert(FeeManagerV2.Fee__RenounceDisabled.selector);
        feeManager.renounceOwnership();
        vm.prank(stranger);
        vm.expectRevert(FeeManagerV2.Fee__RenounceDisabled.selector);
        feeManager.renounceOwnership();
        assertEq(feeManager.owner(), dao);
    }

    function test_transferOwnership_stillWorks_onlyOwner() public {
        vm.prank(stranger);
        vm.expectRevert();
        feeManager.transferOwnership(stranger);
        vm.prank(dao);
        feeManager.transferOwnership(stranger);
        assertEq(feeManager.owner(), stranger);
    }

    function test_feesAndTreasuryAsV1() public {
        assertEq(feeManager.treasury(), treasury);
        assertEq(feeManager.calculateFee(address(usdc), 1_000e6), 10e6); // 1 %
        assertEq(feeManager.calculateFee(address(usdc), 10e6), 0.5e6); // min fee
        assertEq(feeManager.calculateFee(address(usdc), 100_000e6), 50e6); // max fee
        vm.prank(stranger);
        vm.expectRevert();
        feeManager.setTreasury(stranger);
        vm.prank(dao);
        feeManager.setTreasury(stranger);
        assertEq(feeManager.treasury(), stranger);
    }
}
