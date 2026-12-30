// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

import {EscrowFactoryV2} from "../../contracts/core/EscrowFactoryV2.sol";
import {EscrowFactory} from "../../contracts/core/EscrowFactory.sol";
import {FeeManagerV2} from "../../contracts/core/FeeManagerV2.sol";
import {EscrowImplementation} from "../../contracts/escrow/EscrowImplementation.sol";
import {EscrowImplementationV2} from "../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypesV2} from "../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../../contracts/libraries/EscrowErrors.sol";
import {EscrowErrorsV2} from "../../contracts/libraries/EscrowErrorsV2.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {MockRevertingRegistry} from "../../contracts/mocks/MockRevertingRegistry.sol";

/// @dev Answers escrowApiVersion() with any number.
contract MockApi {
    uint256 public immutable escrowApiVersion;

    constructor(uint256 api) {
        escrowApiVersion = api;
    }
}

/// @dev Reverts on escrowApiVersion() (v1-like: the factory reads that as API 1).
contract MockApiReverts {
    function escrowApiVersion() external pure returns (uint256) {
        revert("no api");
    }
}

/// @dev Answers every call with one byte: not a uint256.
contract MockApiShortReturn {
    fallback() external {
        assembly {
            mstore(0, 0x0200000000000000000000000000000000000000000000000000000000000000)
            return(0, 1)
        }
    }
}

/**
 * @title FreshOnlyFactoryV2Test
 * @notice Spec D23 (v2-plan Z21), pinned by fuzzing (v2-plan F1t): (1) registerImplementation never stores anything
 *         but an API-2 escrow, never overwrites, and latestVersion is the highest version stored; (2) initializeFresh
 *         never runs twice, never on a proxy that has an owner (a v1-storage proxy upgraded to this code, as the
 *         testnet stacks are), not even inside the owner's upgradeToAndCall; (3) slots 2 and 3 are never written;
 *         (4) every escrow the factory makes is recorded in isEscrow, and nothing else.
 */
contract FreshOnlyFactoryV2Test is Test {
    MockERC20 usdc;
    FeeManagerV2 feeManager;
    Erc6492Deployer sigDeployer;
    EscrowImplementationV2 escrowV2;
    EscrowFactoryV2 factoryImpl;
    EscrowFactoryV2 factory;

    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    uint256 sellerKey = 0xA11CE;
    address seller;
    address buyer = makeAddr("buyer");
    address agent = makeAddr("agent");

    uint8 constant KINDS = 7;
    uint256 constant VERSIONS = 8; // small, so a fuzz run hits the same version more than once

    function setUp() public {
        seller = vm.addr(sellerKey);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        feeManager = new FeeManagerV2(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        sigDeployer = new Erc6492Deployer();
        escrowV2 = new EscrowImplementationV2();
        factoryImpl = new EscrowFactoryV2(address(sigDeployer));
        bytes memory init =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(escrowV2), 7 days));
        factory = EscrowFactoryV2(address(new ERC1967Proxy(address(factoryImpl), init)));
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// @dev Candidate implementations: only kind 0 (a real escrow v2) and kind 1 (answers 2) are API 2.
    function _candidate(uint8 kind, uint256 api) internal returns (address) {
        kind = kind % KINDS;
        if (kind == 0) return address(new EscrowImplementationV2());
        if (kind == 1) return address(new MockApi(2));
        if (kind == 2) return address(new MockApi(api == 2 ? 3 : api));
        if (kind == 3) return address(new EscrowImplementation()); // v1: no escrowApiVersion()
        if (kind == 4) return address(new MockApiReverts());
        if (kind == 5) return address(new MockApiShortReturn());
        return makeAddr(string(abi.encode("no code", api))); // an address without code
    }

    function _isApi2(address impl) internal view returns (bool) {
        return impl.code.length > 0 && EscrowImplementationV2(impl).escrowApiVersion() == 2;
    }

    /// @dev A proxy made with v1 storage (owner dao, defaultVersion 1, a registry in slot 3), upgraded to this code
    ///      by a plain upgradeToAndCall, as T7b does to the testnet factories: _initialized stays 1.
    function _upgradedV1Proxy() internal returns (EscrowFactoryV2 f, address registry) {
        registry = address(new MockRevertingRegistry());
        EscrowFactory v1Impl = new EscrowFactory();
        bytes memory init = abi.encodeCall(EscrowFactory.initialize, (registry, address(feeManager), dao));
        EscrowFactory v1 = EscrowFactory(address(new ERC1967Proxy(address(v1Impl), init)));
        vm.startPrank(dao);
        v1.registerImplementation(1, address(new EscrowImplementation()));
        v1.setDefaultVersion(1);
        v1.setSellerAcceptTime(1 hours);
        f = EscrowFactoryV2(address(v1));
        f.upgradeToAndCall(address(factoryImpl), "");
        f.registerImplementation(2, address(escrowV2));
        vm.stopPrank();
    }

    function _offer(EscrowFactoryV2 f, bytes32 salt) internal view returns (EscrowTypesV2.Offer memory o, bytes memory sig) {
        o.seller = seller;
        o.token = address(usdc);
        o.amount = 100e6;
        o.agent = agent;
        o.agentAssignmentFeeBps = 100;
        o.agentDisputeFeeBps = 300;
        o.buyerProtectionTime = 3 days;
        o.termsHash = keccak256("terms");
        o.title = "Fuzz offer";
        o.salt = salt;
        o.validUntil = block.timestamp + 1 days;
        o.version = 2;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sellerKey, f.hashOffer(o));
        sig = abi.encodePacked(r, s, v);
    }

    function _order(bytes32 salt, address s, bool openMarket) internal view returns (EscrowTypesV2.OrderParams memory p) {
        p.salt = salt;
        p.seller = s;
        p.token = address(usdc);
        p.amount = 100e6;
        p.agent = agent;
        p.agentAssignmentFeeBps = 100;
        p.agentDisputeFeeBps = 300;
        p.buyerProtectionTime = 3 days;
        p.termsHash = keccak256("order terms");
        p.title = "Fuzz order";
        p.version = 2;
        p.openMarket = openMarket;
    }

    function _fundBuyer(EscrowFactoryV2 f) internal {
        usdc.mint(buyer, 1_000e6);
        vm.prank(buyer);
        usdc.approve(address(f), type(uint256).max);
    }

    // ───────────────────────────── (1) registerImplementation: API 2 only ─────────────────────────────

    function testFuzz_registerImplementation_onlyApi2(uint256 version, uint8 kind, uint256 api) public {
        version = bound(version, 0, VERSIONS);
        address impl = _candidate(kind, api);
        address storedBefore = factory.escrowImplementations(version);

        vm.prank(dao);
        try factory.registerImplementation(version, impl) {
            assertTrue(version != 0, "version 0 stored");
            assertEq(storedBefore, address(0), "a registered version was overwritten");
            assertEq(factory.escrowImplementations(version), impl);
            assertTrue(_isApi2(impl), "a non-API-2 implementation was stored");
        } catch (bytes memory reason) {
            assertEq(factory.escrowImplementations(version), storedBefore, "a failed call changed the version");
            uint8 k = kind % KINDS;
            if (version == 0) {
                assertEq(bytes4(reason), EscrowErrors.Factory__VersionZeroReserved.selector);
            } else if (storedBefore != address(0)) {
                assertEq(reason, abi.encodeWithSelector(EscrowErrorsV2.Factory__VersionAlreadyRegistered.selector, version));
            } else if (k == 2 || k == 3 || k == 4) {
                // Answers another number, or reverts (read as API 1, as v1 escrows): the version's own error.
                assertEq(reason, abi.encodeWithSelector(EscrowErrorsV2.Factory__NotApi2.selector, version));
            } else {
                // Kinds 5 and 6 (a reply that isn't a uint256, no code): the read itself fails, which refuses too.
                assertTrue(k == 5 || k == 6, "an API-2 escrow was refused");
            }
        }
    }

    /// @notice Any sequence of attempts: every stored version is API 2, nothing is ever overwritten, latestVersion is
    ///         the highest version stored, and the owner is the only one who can store anything.
    function testFuzz_registerImplementation_sequence(uint8[8] calldata versions, uint8[8] calldata kinds, uint256 api, address caller)
        public
    {
        vm.assume(caller != dao);
        address[VERSIONS + 1] memory seen;
        seen[2] = address(escrowV2);
        for (uint256 i = 0; i < versions.length; i++) {
            uint256 version = versions[i] % (VERSIONS + 1);
            address impl = _candidate(kinds[i], api ^ i);

            vm.prank(caller);
            try factory.registerImplementation(version, impl) {
                revert("a stranger registered an implementation");
            } catch {}

            vm.prank(dao);
            try factory.registerImplementation(version, impl) {
                assertEq(seen[version], address(0), "overwritten");
                seen[version] = impl;
            } catch {}
        }
        uint256 highest;
        for (uint256 v = 0; v <= VERSIONS; v++) {
            address stored = factory.escrowImplementations(v);
            assertEq(stored, seen[v], "stored set differs from the successful calls");
            if (stored != address(0)) {
                assertTrue(_isApi2(stored), "a non-API-2 implementation is stored");
                highest = v;
            }
        }
        assertEq(factory.escrowImplementations(0), address(0), "version 0 is reserved");
        assertEq(factory.latestVersion(), highest, "latestVersion is the highest version stored");
    }

    // ───────────────────────────── (2) initializeFresh: once, and never on an owned proxy ─────────────────────────────

    function testFuzz_initializeFresh_neverTwice(address caller, address fm, address owner_, address escrow, uint256 acceptTime)
        public
    {
        vm.prank(caller);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        factory.initializeFresh(fm, owner_, escrow, acceptTime);
        assertEq(factory.owner(), dao);
        assertEq(factory.feeManager(), address(feeManager));
        assertEq(factory.sellerAcceptTime(), 7 days);
    }

    function testFuzz_initializeFresh_neverOnTheImplementation(address caller, address owner_, uint256 acceptTime) public {
        acceptTime = bound(acceptTime, 1 hours, 30 days);
        vm.assume(owner_ != address(0));
        vm.prank(caller);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        factoryImpl.initializeFresh(address(feeManager), owner_, address(escrowV2), acceptTime);
    }

    /// @notice A v1-storage proxy upgraded by plain upgradeToAndCall keeps _initialized = 1, so reinitializer(2) would
    ///         let initializeFresh in: the owner check is what refuses it, for any caller and any arguments.
    function testFuzz_initializeFresh_neverOnAnOwnedProxy(address caller, address fm, address owner_, address escrow, uint256 acceptTime)
        public
    {
        (EscrowFactoryV2 f, ) = _upgradedV1Proxy();
        assertEq(uint64(uint256(vm.load(address(f), 0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00))), 1);
        vm.prank(caller);
        vm.expectRevert(EscrowErrorsV2.Factory__AlreadyInitialised.selector);
        f.initializeFresh(fm, owner_, escrow, acceptTime);
        assertEq(f.owner(), dao);
        assertEq(f.feeManager(), address(feeManager));
        assertEq(f.sellerAcceptTime(), 1 hours);
    }

    /// @notice Not even inside the owner's upgrade: the whole upgrade reverts and the old code stays.
    function test_initializeFresh_refusedInsideTheOwnersUpgrade() public {
        EscrowFactory v1Impl = new EscrowFactory();
        bytes memory v1Init =
            abi.encodeCall(EscrowFactory.initialize, (address(new MockRevertingRegistry()), address(feeManager), dao));
        address proxy = address(new ERC1967Proxy(address(v1Impl), v1Init));
        bytes memory fresh =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), makeAddr("new owner"), address(escrowV2), 1 hours));
        vm.prank(dao);
        vm.expectRevert(EscrowErrorsV2.Factory__AlreadyInitialised.selector);
        EscrowFactory(proxy).upgradeToAndCall(address(factoryImpl), fresh);
        bytes32 implSlot = vm.load(proxy, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc);
        assertEq(address(uint160(uint256(implSlot))), address(v1Impl), "still the v1 code");
        assertEq(EscrowFactory(proxy).owner(), dao);
    }

    // ───────────────────────────── (3) slots 2 and 3 are never written ─────────────────────────────

    /// @notice Every writing function of the new code, with fuzzed settings, leaves v1's slots 2 and 3 as they were.
    function testFuzz_slots2And3_neverWritten(uint256 responseTime, uint256 acceptTime, string calldata semver, bytes32 salt)
        public
    {
        (EscrowFactoryV2 f, address registry) = _upgradedV1Proxy();
        bytes32 slot2 = vm.load(address(f), bytes32(uint256(2)));
        bytes32 slot3 = vm.load(address(f), bytes32(uint256(3)));
        assertEq(uint256(slot2), 1);
        assertEq(address(uint160(uint256(slot3))), registry);

        vm.startPrank(dao);
        f.setAgentResponseTime(bound(responseTime, 1 days, 30 days));
        f.setSellerAcceptTime(bound(acceptTime, 1 hours, 30 days));
        f.setImplementationSemver(2, semver);
        f.registerImplementation(3, address(new EscrowImplementationV2()));
        f.setFeeManager(address(feeManager));
        f.transferOwnership(makeAddr("new dao"));
        vm.stopPrank();

        _fundBuyer(f);
        (EscrowTypesV2.Offer memory o, bytes memory sig) = _offer(f, salt);
        vm.prank(seller); // a private offer: only its seller publishes it (audit A-28)
        f.publishOffer(o, sig, "text");
        vm.prank(buyer);
        f.acceptOffer(o, sig);
        (EscrowTypesV2.Offer memory o2, ) = _offer(f, keccak256(abi.encode(salt)));
        bytes32 h = f.hashOffer(o2);
        vm.prank(seller);
        f.approveOffer(h);
        vm.prank(seller);
        f.revokeOffer(h);
        vm.prank(buyer);
        f.createOrder(_order(salt, address(0), true), "text");
        vm.prank(buyer);
        f.createOrder(_order(keccak256(abi.encode(salt)), seller, false), "");

        assertEq(vm.load(address(f), bytes32(uint256(2))), slot2, "slot 2 written");
        assertEq(vm.load(address(f), bytes32(uint256(3))), slot3, "slot 3 written");
    }

    // ───────────────────────────── (4) isEscrow: every escrow made here, nothing else ─────────────────────────────

    function testFuzz_isEscrow_exactlyTheEscrowsMadeHere(bytes32 salt, address someone) public {
        _fundBuyer(factory);
        (EscrowTypesV2.Offer memory o, bytes memory sig) = _offer(factory, salt);
        address predicted = factory.predictEscrow(factory.ROLE_OFFER(), salt, seller, 2);
        vm.assume(someone != predicted);
        assertFalse(factory.isEscrow(predicted), "recorded before it exists");

        // A refused accept records nothing.
        bytes memory badSig = bytes.concat(sig); // a copy: sig stays valid
        badSig[0] = badSig[0] ^ 0x01;
        vm.prank(buyer);
        vm.expectRevert();
        factory.acceptOffer(o, badSig);
        assertFalse(factory.isEscrow(predicted), "recorded by a reverted accept");

        // publish / approve make no escrow.
        vm.prank(seller);
        factory.publishOffer(o, sig, "");
        assertFalse(factory.isEscrow(predicted), "recorded by publishOffer");

        vm.prank(buyer);
        assertEq(factory.acceptOffer(o, sig), predicted);
        assertTrue(factory.isEscrow(predicted), "offer escrow recorded");

        EscrowTypesV2.OrderParams memory open = _order(salt, address(0), true);
        EscrowTypesV2.OrderParams memory named = _order(keccak256(abi.encode(salt)), seller, false);
        address openAt = factory.quoteOrder(open, buyer).escrow;
        address namedAt = factory.quoteOrder(named, buyer).escrow;
        vm.startPrank(buyer);
        factory.createOrder(open, "");
        factory.createOrder(named, "");
        vm.stopPrank();
        assertTrue(factory.isEscrow(openAt), "open order recorded");
        assertTrue(factory.isEscrow(namedAt), "named order recorded");

        // The implementations and anything else are not escrows.
        if (someone != openAt && someone != namedAt) assertFalse(factory.isEscrow(someone));
        assertFalse(factory.isEscrow(address(escrowV2)));
        assertFalse(factory.isEscrow(address(factory)));
    }
}
