// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {EscrowFactoryV2} from "../../contracts/core/EscrowFactoryV2.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";
import {EscrowImplementationV2} from "../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypesV2} from "../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../../contracts/libraries/EscrowErrors.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/**
 * @title FactoryBoundsV2Test
 * @notice Bounds on values that would otherwise freeze money or admin for good (docs/v2-spec.md §3.5, §6.4):
 *         - sellerAcceptTime in [1 hour, 30 days], in setSellerAcceptTime and initializeFresh: at 0 a named order's
 *           seller could stay silent forever and the buyer could never cancel;
 *         - buyerProtectionTime ≤ 365 days for offers and orders: in an order the buyer writes it, and the seller
 *           can't claim before it ends;
 *         - renounceOwnership is refused: on Arbitrum, Base and Polygon nobody could upgrade or configure again.
 */
contract FactoryBoundsV2Test is Test {
    MockERC20 usdc;
    FeeManager feeManager;
    Erc6492Deployer sigDeployer;
    EscrowImplementationV2 escrowV2;
    EscrowFactoryV2 factory;

    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    address buyer = makeAddr("buyer");
    address seller = makeAddr("seller");
    uint256 sellerKey = 0x5E11E8;

    uint256 constant AMOUNT = 1_000e6;

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        feeManager = new FeeManager(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        sigDeployer = new Erc6492Deployer();
        escrowV2 = new EscrowImplementationV2();
        factory = _fresh(7 days);
    }

    function _fresh(uint256 acceptTime) internal returns (EscrowFactoryV2) {
        EscrowFactoryV2 impl = new EscrowFactoryV2(address(sigDeployer));
        bytes memory init =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(escrowV2), acceptTime));
        return EscrowFactoryV2(address(new ERC1967Proxy(address(impl), init)));
    }

    function _order(uint256 protection) internal view returns (EscrowTypesV2.OrderParams memory p) {
        p.salt = keccak256(abi.encode("order", protection));
        p.token = address(usdc);
        p.amount = AMOUNT;
        p.buyerProtectionTime = protection;
        p.termsHash = keccak256("order terms");
        p.title = "Translate 20 pages";
        p.version = 2;
    }

    function _create(EscrowTypesV2.OrderParams memory p) internal returns (address) {
        usdc.mint(buyer, factory.quoteOrder(p, buyer).total);
        vm.startPrank(buyer);
        usdc.approve(address(factory), type(uint256).max);
        address e = factory.createOrder(p, "");
        vm.stopPrank();
        return e;
    }

    // ───────────── sellerAcceptTime ─────────────

    function test_setSellerAcceptTime_refusesOutsideTheWindow() public {
        uint256 min = 1 hours; // MIN_SELLER_ACCEPT_TIME (internal: the test build of the factory is near 24 KB)
        uint256 max = 30 days; // MAX_SELLER_ACCEPT_TIME
        vm.startPrank(dao);
        for (uint256 i; i < 4; i++) {
            uint256 bad = [uint256(0), min - 1, max + 1, 3650 days][i];
            vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__SellerAcceptTimeOutOfRange.selector, bad));
            factory.setSellerAcceptTime(bad);
        }
        factory.setSellerAcceptTime(min); // Ethereum's ZIP-002 value
        assertEq(factory.sellerAcceptTime(), 1 hours);
        factory.setSellerAcceptTime(max);
        assertEq(factory.sellerAcceptTime(), 30 days);
        vm.stopPrank();
    }

    function test_setSellerAcceptTime_onlyOwner() public {
        vm.prank(buyer);
        vm.expectRevert();
        factory.setSellerAcceptTime(2 days);
    }

    function test_initializeFresh_refusesOutsideTheWindow() public {
        EscrowFactoryV2 impl = new EscrowFactoryV2(address(sigDeployer));
        uint256[3] memory bad = [uint256(0), 1 hours - 1, 30 days + 1];
        for (uint256 i; i < bad.length; i++) {
            bytes memory init =
                abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(escrowV2), bad[i]));
            vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__SellerAcceptTimeOutOfRange.selector, bad[i]));
            new ERC1967Proxy(address(impl), init);
        }
        assertEq(_fresh(1 hours).sellerAcceptTime(), 1 hours);
        assertEq(_fresh(30 days).sellerAcceptTime(), 30 days);
    }

    /// With the window bounded, a named order's buyer always gets out when the seller stays silent.
    function test_namedOrder_buyerGetsOutAfterTheWindow() public {
        EscrowTypesV2.OrderParams memory p = _order(3 days);
        p.seller = seller;
        uint256 total = factory.quoteOrder(p, buyer).total;
        EscrowImplementationV2 e = EscrowImplementationV2(_create(p));
        assertEq(usdc.balanceOf(address(e)), total);

        vm.warp(block.timestamp + 7 days + 1);
        vm.prank(buyer);
        e.cancelExpired();
        assertEq(usdc.balanceOf(buyer), total, "full refund, held fees included");
        assertEq(usdc.balanceOf(address(e)), 0);
    }

    // ───────────── buyerProtectionTime ─────────────

    function test_order_protectionTimeBounded() public {
        uint256 max = 365 days; // MAX_BUYER_PROTECTION_TIME
        _create(_order(max)); // the edge is fine

        uint256[2] memory bad = [max + 1, type(uint256).max];
        for (uint256 i; i < bad.length; i++) {
            EscrowTypesV2.OrderParams memory p = _order(bad[i]);
            usdc.mint(buyer, 2 * AMOUNT);
            vm.prank(buyer);
            vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__ProtectionTimeTooLong.selector, bad[i], max));
            factory.createOrder(p, "");
        }
        // The lower bound is unchanged.
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrors.Factory__ProtectionTimeTooShort.selector, 1 days - 1, 1 days)
        );
        factory.createOrder(_order(1 days - 1), "");
    }

    function test_offer_protectionTimeBounded() public {
        address s = vm.addr(sellerKey);
        EscrowTypesV2.Offer memory o;
        o.seller = s;
        o.token = address(usdc);
        o.amount = AMOUNT;
        o.buyerProtectionTime = 365 days + 1;
        o.termsHash = keccak256("terms");
        o.title = "Logo";
        o.salt = keccak256("offer");
        o.validUntil = block.timestamp + 7 days;
        o.version = 2;
        o.openMarket = true;
        (uint8 v, bytes32 r, bytes32 sg) = vm.sign(sellerKey, factory.hashOffer(o));
        bytes memory sig = abi.encodePacked(r, sg, v);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowFactoryV2.Factory__ProtectionTimeTooLong.selector, 365 days + 1, 365 days)
        );
        factory.publishOffer(o, sig, "");
        usdc.mint(buyer, 2 * AMOUNT);
        vm.startPrank(buyer);
        usdc.approve(address(factory), type(uint256).max);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowFactoryV2.Factory__ProtectionTimeTooLong.selector, 365 days + 1, 365 days)
        );
        factory.acceptOffer(o, sig);
        vm.stopPrank();
    }

    // ───────────── ownership ─────────────

    function test_renounceOwnership_refused() public {
        vm.prank(dao);
        vm.expectRevert(EscrowFactoryV2.Factory__RenounceDisabled.selector);
        factory.renounceOwnership();
        assertEq(factory.owner(), dao);
    }

    function test_renounceOwnership_refusedForAnyone() public {
        vm.prank(buyer);
        vm.expectRevert(EscrowFactoryV2.Factory__RenounceDisabled.selector);
        factory.renounceOwnership();
        assertEq(factory.owner(), dao);
    }

    function test_transferOwnership_stillWorks() public {
        address next = makeAddr("next");
        vm.prank(dao);
        factory.transferOwnership(next);
        assertEq(factory.owner(), next);
        vm.prank(next);
        factory.setSellerAcceptTime(2 days);
        assertEq(factory.sellerAcceptTime(), 2 days);
    }
}
