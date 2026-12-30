// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {EscrowFactoryV2} from "../../contracts/core/EscrowFactoryV2.sol";
import {EscrowFactory} from "../../contracts/core/EscrowFactory.sol";
import {FeeManagerV2} from "../../contracts/core/FeeManagerV2.sol";
import {EscrowImplementation} from "../../contracts/escrow/EscrowImplementation.sol";
import {EscrowImplementationV2} from "../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypes} from "../../contracts/libraries/EscrowTypes.sol";
import {EscrowTypesV2} from "../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../../contracts/libraries/EscrowErrors.sol";
import {EscrowErrorsV2} from "../../contracts/libraries/EscrowErrorsV2.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {MockSmartWallet, MockSmartWalletFactory} from "../../contracts/mocks/MockSmartWallet.sol";
import {MockRevertingRegistry} from "../../contracts/mocks/MockRevertingRegistry.sol";

/**
 * @title EscrowFactoryV2Test
 * @notice The factory's v2 rules (docs/v2-spec.md §2–§4, §6, §12 "Offers", "F1", "Orders", "Factory").
 *         `factory` is a fresh proxy (initializeFresh), as on every chain since D23. The last section upgrades a proxy
 *         made with v1 storage, as the testnet stacks are, to this code.
 */
contract EscrowFactoryV2Test is Test {
    bytes32 constant ROLE_OFFER = keccak256("zenland.v2.offer");
    bytes32 constant ROLE_ORDER = keccak256("zenland.v2.order");
    bytes32 constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;

    MockERC20 usdc;
    FeeManagerV2 feeManager;
    Erc6492Deployer sigDeployer;
    EscrowImplementationV2 escrowV2;
    EscrowFactoryV2 factoryImpl;
    EscrowFactoryV2 factory;
    MockSmartWalletFactory walletFactory;

    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    uint256 sellerKey = 0xA11CE;
    address seller;
    address buyer = makeAddr("buyer");
    address agent = makeAddr("agent");
    address stranger = makeAddr("stranger");

    uint256 constant AMOUNT = 1_000e6;
    uint256 constant PROTOCOL_FEE = 10e6; // 1 % of 1000, between min 0.5 and max 50
    uint256 constant ASSIGN_BPS = 200;    // 2 %
    uint256 constant ASSIGN_FEE = 20e6;
    uint256 constant TOTAL = AMOUNT + PROTOCOL_FEE + ASSIGN_FEE;

    function setUp() public {
        seller = vm.addr(sellerKey);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        feeManager = new FeeManagerV2(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        sigDeployer = new Erc6492Deployer();
        escrowV2 = new EscrowImplementationV2();
        factoryImpl = new EscrowFactoryV2(address(sigDeployer));
        factory = _freshProxy();
        walletFactory = new MockSmartWalletFactory();
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _freshProxy() internal returns (EscrowFactoryV2) {
        bytes memory init =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(escrowV2), 7 days));
        return EscrowFactoryV2(address(new ERC1967Proxy(address(factoryImpl), init)));
    }

    function _offer() internal view returns (EscrowTypesV2.Offer memory o) {
        o.seller = seller;
        o.buyer = address(0);
        o.token = address(usdc);
        o.amount = AMOUNT;
        o.agent = agent;
        o.agentAssignmentFeeBps = ASSIGN_BPS;
        o.agentDisputeFeeBps = 500;
        o.buyerProtectionTime = 3 days;
        o.termsHash = keccak256("terms pdf");
        o.title = "Logo and brand kit";
        o.salt = keccak256("salt-1");
        o.validUntil = block.timestamp + 7 days;
        o.version = 2;
        o.openMarket = false;
    }

    function _order(address s) internal pure returns (EscrowTypesV2.OrderParams memory p) {
        p.salt = keccak256("order-1");
        p.seller = s;
        p.token = address(0); // set by caller
        p.amount = AMOUNT;
        p.agentAssignmentFeeBps = ASSIGN_BPS;
        p.agentDisputeFeeBps = 500;
        p.buyerProtectionTime = 3 days;
        p.termsHash = keccak256("order terms");
        p.title = "Translate 20 pages EN to DE";
        p.version = 2;
    }

    function _orderFor(address s) internal view returns (EscrowTypesV2.OrderParams memory p) {
        p = _order(s);
        p.token = address(usdc);
        p.agent = agent;
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signOffer(EscrowTypesV2.Offer memory o) internal view returns (bytes memory) {
        return _sign(sellerKey, factory.hashOffer(o));
    }

    function _fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(factory), amount);
    }

    function _accept(EscrowTypesV2.Offer memory o, bytes memory sig) internal returns (address) {
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        return factory.acceptOffer(o, sig);
    }

    // ───────────────────────────── EIP-712 and addresses ─────────────────────────────

    function test_constantsMatchSpec() public view {
        assertEq(factory.ROLE_OFFER(), 0xf032fae8228384a8c56cf059b50c01b091dc4ab5bae320af6d97e70d1fc263b6);
        assertEq(factory.ROLE_ORDER(), 0x0ed387bc35f438730563bc595aa5216e610427d2031f66e5100208e70f74537e);
        assertEq(factory.OFFER_TYPEHASH(), 0xca40d6be13291cac85e380fd238127b15fdacfc6d9fabec51bae96a5ee0bc9b3);
        bytes32 slot = keccak256(abi.encode(uint256(keccak256("zenland.storage.EscrowFactoryV2")) - 1))
            & ~bytes32(uint256(0xff));
        assertEq(factory.FACTORY_V2_STORAGE_SLOT(), slot);
        assertEq(factory.SIG_DEPLOYER(), address(sigDeployer));
    }

    function test_eip712Domain() public view {
        (bytes1 fields, string memory name, string memory version, uint256 chainId, address vc, bytes32 salt, uint256[] memory ext) =
            factory.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "Zenland");
        assertEq(version, "2");
        assertEq(chainId, block.chainid);
        assertEq(vc, address(factory));
        assertEq(salt, bytes32(0));
        assertEq(ext.length, 0);
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Zenland"),
                keccak256("2"),
                block.chainid,
                address(factory)
            )
        );
        assertEq(factory.domainSeparator(), expected);
    }

    function test_predictEscrow() public view {
        bytes32 s = keccak256("x");
        address a = factory.predictEscrow(ROLE_OFFER, s, seller, 2);
        address b = factory.predictEscrow(ROLE_ORDER, s, seller, 2);
        assertTrue(a != b, "roles must give different addresses");
    }

    function test_predictEscrow_unknownRoleAndVersion() public {
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__UnknownRole.selector, bytes32("nope")));
        factory.predictEscrow(bytes32("nope"), bytes32(0), seller, 2);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Factory__VersionNotRegistered.selector, 3));
        factory.predictEscrow(ROLE_OFFER, bytes32(0), seller, 3);
    }

    // ───────────────────────────── offers: accept ─────────────────────────────

    function test_acceptOffer_eoaSignature() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        EscrowTypesV2.OfferQuote memory q = factory.quoteOffer(o, sig);
        assertTrue(q.authorised);
        assertEq(q.protocolFee, PROTOCOL_FEE);
        assertEq(q.assignmentFee, ASSIGN_FEE);
        assertEq(q.total, TOTAL);

        address escrow = _accept(o, sig);

        assertEq(escrow, q.escrow, "escrow at the predicted address");
        assertEq(escrow, factory.predictEscrow(ROLE_OFFER, o.salt, seller, 2));
        assertTrue(factory.isEscrow(escrow));
        // R6: exactly amount + fees left the buyer, nothing else
        assertEq(usdc.balanceOf(buyer), 0);
        assertEq(usdc.balanceOf(treasury), PROTOCOL_FEE);
        assertEq(usdc.balanceOf(agent), ASSIGN_FEE);
        assertEq(usdc.balanceOf(escrow), AMOUNT);
        assertEq(usdc.allowance(buyer, address(factory)), 0);

        EscrowImplementationV2 e = EscrowImplementationV2(escrow);
        assertEq(uint8(e.state()), uint8(EscrowTypesV2.EscrowState.ACTIVE));
        assertEq(e.buyer(), buyer);
        assertEq(e.seller(), seller);
        assertEq(e.agentDisputeFeeBps(), 500);
        assertEq(e.heldProtocolFee() + e.heldAssignmentFee(), 0);
        assertEq(e.agentResponseTimeSnapshot(), 7 days);
    }

    function test_acceptOffer_erc1271Wallet() public {
        MockSmartWallet wallet = new MockSmartWallet(seller);
        EscrowTypesV2.Offer memory o = _offer();
        o.seller = address(wallet);
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        address escrow = _accept(o, sig);
        assertEq(EscrowImplementationV2(escrow).seller(), address(wallet));
    }

    function test_acceptOffer_erc6492UndeployedWallet() public {
        bytes32 walletSalt = keccak256("wallet");
        address wallet = walletFactory.predict(seller, walletSalt);
        assertEq(wallet.code.length, 0);

        EscrowTypesV2.Offer memory o = _offer();
        o.seller = wallet;
        bytes memory inner = _sign(sellerKey, factory.hashOffer(o));
        bytes memory sig = abi.encodePacked(
            abi.encode(address(walletFactory), abi.encodeCall(MockSmartWalletFactory.deploy, (seller, walletSalt)), inner),
            ERC6492_MAGIC
        );

        // A view can't deploy the wallet, so the quote says "not yet"
        assertFalse(factory.quoteOffer(o, sig).authorised);

        address escrow = _accept(o, sig);
        assertGt(wallet.code.length, 0, "accept deployed the wallet");
        assertEq(EscrowImplementationV2(escrow).seller(), wallet);
    }

    function test_acceptOffer_erc6492AlreadyDeployedWallet() public {
        bytes32 walletSalt = keccak256("wallet");
        address wallet = walletFactory.deploy(seller, walletSalt);
        EscrowTypesV2.Offer memory o = _offer();
        o.seller = wallet;
        bytes memory inner = _sign(sellerKey, factory.hashOffer(o));
        bytes memory sig = abi.encodePacked(
            abi.encode(address(walletFactory), abi.encodeCall(MockSmartWalletFactory.deploy, (seller, walletSalt)), inner),
            ERC6492_MAGIC
        );
        assertTrue(factory.quoteOffer(o, sig).authorised);
        _accept(o, sig);
    }

    function test_acceptOffer_erc6492WrongInnerSignature() public {
        bytes32 walletSalt = keccak256("wallet");
        address wallet = walletFactory.predict(seller, walletSalt);
        EscrowTypesV2.Offer memory o = _offer();
        o.seller = wallet;
        bytes memory inner = _sign(0xBAD, factory.hashOffer(o));
        bytes memory sig = abi.encodePacked(
            abi.encode(address(walletFactory), abi.encodeCall(MockSmartWalletFactory.deploy, (seller, walletSalt)), inner),
            ERC6492_MAGIC
        );
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, sig);
    }

    function test_acceptOffer_byApproveOffer() public {
        MockSmartWallet wallet = new MockSmartWallet(seller);
        EscrowTypesV2.Offer memory o = _offer();
        o.seller = address(wallet);
        bytes32 h = factory.hashOffer(o);

        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, "");

        vm.prank(seller);
        wallet.execute(address(factory), abi.encodeCall(EscrowFactoryV2.approveOffer, (h)));
        assertEq(uint8(factory.offerStatus(address(wallet), h)), uint8(EscrowTypesV2.OfferStatus.APPROVED));
        assertTrue(factory.quoteOffer(o, "").authorised);

        vm.prank(buyer);
        factory.acceptOffer(o, "");
    }

    function test_approveOffer_onlyForYourself() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes32 h = factory.hashOffer(o);
        vm.prank(stranger);
        factory.approveOffer(h); // approves for the stranger, not the seller
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, "");
    }

    function test_revoke_killsSignedOffer() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        bytes32 h = factory.hashOffer(o);
        vm.prank(seller);
        factory.revokeOffer(h);
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferRevoked.selector);
        factory.acceptOffer(o, sig);
    }

    function test_revoke_beatsApprove() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes32 h = factory.hashOffer(o);
        vm.startPrank(seller);
        factory.approveOffer(h);
        factory.revokeOffer(h);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferRevoked.selector);
        factory.approveOffer(h); // revoked stays revoked
        vm.stopPrank();
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferRevoked.selector);
        factory.acceptOffer(o, "");
    }

    function test_acceptOffer_expiryBoundary() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        _fund(buyer, TOTAL);

        vm.warp(o.validUntil + 1);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrorsV2.Factory__OfferExpired.selector, o.validUntil, o.validUntil + 1)
        );
        factory.acceptOffer(o, sig);

        vm.warp(o.validUntil); // the last second still works
        vm.prank(buyer);
        factory.acceptOffer(o, sig);
    }

    function test_acceptOffer_namedBuyer() public {
        EscrowTypesV2.Offer memory o = _offer();
        o.buyer = buyer;
        bytes memory sig = _signOffer(o);
        _fund(stranger, TOTAL);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__OfferNotForYou.selector, buyer));
        factory.acceptOffer(o, sig);
        _accept(o, sig);
    }

    function test_acceptOffer_secondAcceptReverts() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        _accept(o, sig);
        _fund(stranger, TOTAL);
        vm.prank(stranger);
        vm.expectRevert(); // CREATE2 collision (D4)
        factory.acceptOffer(o, sig);
        assertEq(usdc.balanceOf(stranger), TOTAL);
    }

    function test_acceptOffer_crossChainReplay() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        vm.chainId(block.chainid + 1);
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, sig);
    }

    function test_acceptOffer_signatureForAnotherFactory() public {
        EscrowFactoryV2 other = _freshProxy();
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sigForOther = _sign(sellerKey, other.hashOffer(o));
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, sigForOther);
    }

    /// @notice D13: the title is signed, so a link whose title was edited no longer verifies.
    function test_acceptOffer_editedTitleIsRejected() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        o.title = "Something else entirely";
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, sig);
    }

    function test_acceptOffer_anyFieldEditedIsRejected() public {
        EscrowTypesV2.Offer memory base = _offer();
        bytes memory sig = _signOffer(base);
        _fund(buyer, TOTAL * 2);
        for (uint256 i = 0; i < 6; i++) {
            EscrowTypesV2.Offer memory o = _offer();
            if (i == 0) o.amount = AMOUNT - 1;
            if (i == 1) o.agentDisputeFeeBps = 0;
            if (i == 2) o.buyerProtectionTime = 1 days;
            if (i == 3) o.termsHash = bytes32(0);
            if (i == 4) o.agent = stranger;
            if (i == 5) o.openMarket = true;
            vm.prank(buyer);
            vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
            factory.acceptOffer(o, sig);
        }
    }

    function test_acceptOffer_termsChecks() public {
        _fund(buyer, TOTAL);
        EscrowTypesV2.Offer memory o;

        o = _offer();
        o.agentAssignmentFeeBps = 1001;
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrorsV2.Factory__FeeBpsTooHigh.selector, 1001));

        o = _offer();
        o.agentDisputeFeeBps = 1001;
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrorsV2.Factory__FeeBpsTooHigh.selector, 1001));

        o = _offer();
        o.agent = address(0);
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrorsV2.Factory__FeeWithoutAgent.selector));

        o = _offer();
        o.title = string(new bytes(121));
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrorsV2.Factory__TitleTooLong.selector, 121));

        o = _offer();
        o.amount = 1e6 - 1;
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrors.Factory__AmountBelowMinimum.selector, 1e6 - 1, 1e6));

        o = _offer();
        o.buyerProtectionTime = 1 days - 1;
        _expectAcceptRevert(
            o, abi.encodeWithSelector(EscrowErrors.Factory__ProtectionTimeTooShort.selector, 1 days - 1, 1 days)
        );

        o = _offer();
        o.token = address(new MockERC20("X", "X", 6));
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrors.Factory__TokenNotWhitelisted.selector, o.token));

        o = _offer();
        o.version = 3;
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrors.Factory__VersionNotRegistered.selector, 3));

        o = _offer();
        o.agent = buyer;
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrors.Factory__AgentIsBuyer.selector));

        o = _offer();
        o.agent = seller;
        _expectAcceptRevert(o, abi.encodeWithSelector(EscrowErrors.Factory__AgentIsSeller.selector));
    }

    function test_acceptOffer_titleAt120Bytes() public {
        EscrowTypesV2.Offer memory o = _offer();
        o.title = string(new bytes(120));
        _accept(o, _signOffer(o));
    }

    function test_acceptOffer_sellerCannotBuyOwnOffer() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        _fund(seller, TOTAL);
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Factory__SellerIsBuyer.selector);
        factory.acceptOffer(o, sig);
    }

    function test_acceptOffer_noAgentNoFees() public {
        EscrowTypesV2.Offer memory o = _offer();
        o.agent = address(0);
        o.agentAssignmentFeeBps = 0;
        o.agentDisputeFeeBps = 0;
        address escrow = _accept(o, _signOffer(o));
        assertEq(usdc.balanceOf(escrow), AMOUNT);
        assertEq(usdc.balanceOf(buyer), ASSIGN_FEE); // funded TOTAL; no assignment fee taken
    }

    function _expectAcceptRevert(EscrowTypesV2.Offer memory o, bytes memory err) internal {
        bytes memory sig = _signOffer(o);
        vm.prank(buyer);
        vm.expectRevert(err);
        factory.acceptOffer(o, sig);
    }

    // ───────────────────────────── F1: 6492 deploy call can't spend allowances ─────────────────────────────

    function test_F1_malicious6492CallCannotSpendAllowance() public {
        address victim = makeAddr("victim");
        address attacker = makeAddr("attacker");
        _fund(victim, 5_000e6); // victim has an open allowance to the factory

        bytes32 walletSalt = keccak256("never deployed");
        address fakeSeller = walletFactory.predict(attacker, walletSalt);
        EscrowTypesV2.Offer memory o = _offer();
        o.seller = fakeSeller;
        bytes memory drain = abi.encodeCall(usdc.transferFrom, (victim, attacker, 5_000e6));
        bytes memory sig = abi.encodePacked(abi.encode(address(usdc), drain, hex"00"), ERC6492_MAGIC);

        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, sig);

        // The helper makes exactly that call; it has no allowance, so nothing moves.
        sigDeployer.deploy(address(usdc), drain);
        assertEq(usdc.balanceOf(victim), 5_000e6);
        assertEq(usdc.balanceOf(attacker), 0);
        assertEq(usdc.allowance(victim, address(factory)), 5_000e6);
    }

    // ───────────────────────────── open market (spec §3.6) ─────────────────────────────

    function test_publishOffer_rules() public {
        EscrowTypesV2.Offer memory o = _offer();
        o.openMarket = true;
        bytes memory sig = _signOffer(o);
        vm.prank(stranger); // anyone may publish a signed offer
        factory.publishOffer(o, sig, "");
        vm.prank(stranger); // twice is fine (the SDK dedupes)
        factory.publishOffer(o, sig, "");

        // empty signature: only from the seller, and it approves
        vm.prank(stranger);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.publishOffer(o, "", "");
        vm.prank(seller);
        factory.publishOffer(o, "", "");
        assertEq(uint8(factory.offerStatus(seller, factory.hashOffer(o))), uint8(EscrowTypesV2.OfferStatus.APPROVED));

        vm.warp(o.validUntil + 1);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrorsV2.Factory__OfferExpired.selector, o.validUntil, o.validUntil + 1)
        );
        factory.publishOffer(o, sig, "");
    }

    function test_publishOffer_revokedRefused() public {
        EscrowTypesV2.Offer memory o = _offer();
        o.openMarket = true;
        bytes memory sig = _signOffer(o);
        bytes32 h = factory.hashOffer(o);
        vm.prank(seller);
        factory.revokeOffer(h);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferRevoked.selector);
        factory.publishOffer(o, sig, "");
    }

    function test_publishOffer_emitsEverythingToRebuildAccept() public {
        EscrowTypesV2.Offer memory o = _offer();
        o.openMarket = true;
        bytes memory sig = _signOffer(o);
        bytes32 h = factory.hashOffer(o);
        vm.recordLogs();
        factory.publishOffer(o, sig, "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[1], h);
        (EscrowTypesV2.Offer memory got, bytes memory gotSig) = abi.decode(logs[0].data, (EscrowTypesV2.Offer, bytes));
        assertEq(got.title, o.title);
        assertEq(gotSig, sig);
        // a taker rebuilds the accept call from the log alone
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        factory.acceptOffer(got, gotSig);
    }

    // ───────────────────────────── private offers on-chain (D22) ─────────────────────────────

    function test_publishOffer_private_emitsWithFlagFalse() public {
        EscrowTypesV2.Offer memory o = _offer(); // openMarket = false
        o.buyer = buyer;
        bytes memory sig = _signOffer(o);
        bytes32 h = factory.hashOffer(o);
        vm.recordLogs();
        vm.prank(seller); // only the seller makes a private offer public (audit A-28)
        factory.publishOffer(o, sig, "the terms");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 2, "OfferPublished + OfferTermsText");
        assertEq(logs[0].topics[1], h);
        (EscrowTypesV2.Offer memory got, bytes memory gotSig) = abi.decode(logs[0].data, (EscrowTypesV2.Offer, bytes));
        assertFalse(got.openMarket, "readers keep it off the market");
        assertEq(got.buyer, buyer);
        assertEq(gotSig, sig);
        assertEq(logs[1].topics[1], h);
        assertEq(abi.decode(logs[1].data, (string)), "the terms");

        // the named buyer pays it from the log alone; the escrow is the one the short link names
        address predicted = factory.predictEscrow(ROLE_OFFER, o.salt, seller, 2);
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        assertEq(factory.acceptOffer(got, gotSig), predicted);
    }

    function test_publishOffer_private_stillChecksAuthTermsAndParties() public {
        EscrowTypesV2.Offer memory o = _offer();

        // even the seller can't publish a private offer signed by someone else
        (, uint256 strangerKey) = makeAddrAndKey("not the seller");
        bytes32 h = factory.hashOffer(o);
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(strangerKey, h);
        vm.prank(seller);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.publishOffer(o, abi.encodePacked(r, s_, v), "");

        // the seller's empty signature approves and publishes, as for the market
        vm.prank(seller);
        factory.publishOffer(o, "", "");
        assertEq(uint8(factory.offerStatus(seller, h)), uint8(EscrowTypesV2.OfferStatus.APPROVED));

        // terms, parties, expiry and revocation are checked as for a listed offer
        EscrowTypesV2.Offer memory bad = _offer();
        bad.buyer = seller;
        bytes memory sig = _signOffer(bad);
        vm.expectRevert(EscrowErrors.Factory__SellerIsBuyer.selector);
        factory.publishOffer(bad, sig, "");

        bad = _offer();
        bad.agentDisputeFeeBps = 1001;
        sig = _signOffer(bad);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__FeeBpsTooHigh.selector, 1001));
        factory.publishOffer(bad, sig, "");

        bad = _offer();
        sig = _signOffer(bad);
        vm.warp(bad.validUntil + 1);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrorsV2.Factory__OfferExpired.selector, bad.validUntil, bad.validUntil + 1)
        );
        factory.publishOffer(bad, sig, "");
    }

    function test_publishOffer_private_revokedRefused() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        bytes32 h = factory.hashOffer(o);
        vm.prank(seller);
        factory.revokeOffer(h);
        vm.prank(seller);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferRevoked.selector);
        factory.publishOffer(o, sig, "");
    }

    /// Audit A-28: whoever holds a private offer's link (its buyer, a forwarded chat) can't put it and its terms text
    /// on-chain; only the seller chooses the short link. A listed offer may still be published by anyone.
    function test_publishOffer_private_onlyTheSeller() public {
        EscrowTypesV2.Offer memory o = _offer(); // openMarket = false, no named buyer
        bytes memory sig = _signOffer(o);
        address[3] memory others = [stranger, buyer, agent];
        for (uint256 i; i < others.length; i++) {
            vm.prank(others[i]);
            vm.expectRevert(EscrowFactoryV2.Factory__PrivateOfferNotFromSeller.selector);
            factory.publishOffer(o, sig, "private terms");
            vm.prank(others[i]);
            vm.expectRevert(EscrowFactoryV2.Factory__PrivateOfferNotFromSeller.selector);
            factory.publishOffer(o, "", "");
        }

        // a named buyer doesn't change it
        o.buyer = buyer;
        sig = _signOffer(o);
        vm.prank(buyer);
        vm.expectRevert(EscrowFactoryV2.Factory__PrivateOfferNotFromSeller.selector);
        factory.publishOffer(o, sig, "");

        // the link still works without a publish: the buyer pays it from the link
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        factory.acceptOffer(o, sig);

        // the same offer listed (openMarket = true) is published by anyone, as before D22
        EscrowTypesV2.Offer memory listed = _offer();
        listed.openMarket = true;
        listed.salt = keccak256("listed");
        bytes memory listedSig = _signOffer(listed);
        vm.prank(stranger);
        factory.publishOffer(listed, listedSig, "");
    }

    // ───────────────────────────── orders (spec §4) ─────────────────────────────

    function test_createOrder_open() public {
        EscrowTypesV2.OrderParams memory p = _orderFor(address(0));
        EscrowTypesV2.OrderQuote memory q = factory.quoteOrder(p, buyer);
        assertEq(q.total, TOTAL);
        p.expectedEscrow = q.escrow;
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        address escrow = factory.createOrder(p, "");

        assertEq(escrow, q.escrow);
        assertEq(q.finalSalt, keccak256(abi.encode(ROLE_ORDER, p.salt, buyer)));
        EscrowImplementationV2 e = EscrowImplementationV2(escrow);
        assertEq(uint8(e.state()), uint8(EscrowTypesV2.EscrowState.OPEN));
        assertEq(usdc.balanceOf(escrow), TOTAL, "fees held in the escrow");
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(e.heldProtocolFee(), PROTOCOL_FEE);
        assertEq(e.heldAssignmentFee(), ASSIGN_FEE);
        assertEq(e.treasury(), treasury);
        assertEq(e.sellerAcceptDeadline(), 0);

        vm.prank(seller);
        e.applyToOrder("hi");
        vm.prank(buyer);
        e.assignSeller(seller);
        assertEq(usdc.balanceOf(treasury), PROTOCOL_FEE);
        assertEq(usdc.balanceOf(agent), ASSIGN_FEE);
        assertEq(usdc.balanceOf(escrow), AMOUNT);
    }

    function test_createOrder_namedSellerPending() public {
        EscrowTypesV2.OrderParams memory p = _orderFor(seller);
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        EscrowImplementationV2 e = EscrowImplementationV2(factory.createOrder(p, ""));
        assertEq(uint8(e.state()), uint8(EscrowTypesV2.EscrowState.PENDING));
        assertEq(e.sellerAcceptDeadline(), block.timestamp + 7 days);
        vm.prank(seller);
        e.decline();
        assertEq(usdc.balanceOf(buyer), TOTAL, "declined order refunds fees too");
    }

    function test_createOrder_checks() public {
        _fund(buyer, TOTAL);
        EscrowTypesV2.OrderParams memory p;

        p = _orderFor(buyer);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Factory__SellerIsBuyer.selector);
        factory.createOrder(p, "");

        p = _orderFor(seller);
        p.agent = seller;
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Factory__AgentIsSeller.selector);
        factory.createOrder(p, "");

        p = _orderFor(address(0));
        p.title = string(new bytes(121));
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__TitleTooLong.selector, 121));
        factory.createOrder(p, "");

        p = _orderFor(address(0));
        p.expectedEscrow = stranger;
        address predicted = factory.predictEscrow(ROLE_ORDER, p.salt, buyer, 2);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Factory__AddressMismatch.selector, predicted, stranger));
        factory.createOrder(p, "");
    }

    function test_createOrder_pullsExactlyTotalFromBuyer() public {
        EscrowTypesV2.OrderParams memory p = _orderFor(address(0));
        usdc.mint(buyer, TOTAL * 3);
        vm.prank(buyer);
        usdc.approve(address(factory), type(uint256).max);
        vm.prank(buyer);
        factory.createOrder(p, "");
        assertEq(usdc.balanceOf(buyer), TOTAL * 2);
    }

    // ───────────────────────────── admin ─────────────────────────────

    function test_registerImplementation_refusesOverwrite() public {
        address another = address(new EscrowImplementationV2());
        vm.prank(dao);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__VersionAlreadyRegistered.selector, 2));
        factory.registerImplementation(2, another);
        vm.prank(dao);
        factory.registerImplementation(3, another);
        assertEq(factory.latestVersion(), 3);
        vm.prank(stranger);
        vm.expectRevert();
        factory.registerImplementation(4, address(escrowV2));
    }

    function test_setAgentResponseTime_bounds() public {
        vm.startPrank(dao);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__AgentResponseTimeOutOfRange.selector, 1 days - 1));
        factory.setAgentResponseTime(1 days - 1);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__AgentResponseTimeOutOfRange.selector, 30 days + 1));
        factory.setAgentResponseTime(30 days + 1);
        factory.setAgentResponseTime(1 days);
        factory.setAgentResponseTime(30 days);
        vm.stopPrank();
        assertEq(factory.agentResponseTime(), 30 days);
    }

    function test_initializeFresh_state() public view {
        assertEq(factory.owner(), dao);
        assertEq(factory.feeManager(), address(feeManager));
        assertEq(factory.agentResponseTime(), 7 days);
        assertEq(factory.sellerAcceptTime(), 7 days);
        assertEq(factory.escrowImplementations(2), address(escrowV2));
        assertEq(factory.latestVersion(), 2);
    }

    function test_initializeFresh_onlyOnce() public {
        vm.expectRevert();
        factory.initializeFresh(address(feeManager), stranger, address(escrowV2), 1 hours);
    }

    function test_initializeFresh_refusesNonApi2() public {
        EscrowImplementation v1 = new EscrowImplementation();
        bytes memory init =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(v1), 7 days));
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__NotApi2.selector, 2));
        new ERC1967Proxy(address(factoryImpl), init);
    }

    function test_implementationCannotBeInitialised() public {
        vm.expectRevert();
        factoryImpl.initializeFresh(address(feeManager), stranger, address(escrowV2), 1 hours);
    }

    function test_constructorRefusesDeployerWithoutCode() public {
        vm.expectRevert(EscrowErrorsV2.Factory__SigDeployerHasNoCode.selector);
        new EscrowFactoryV2(stranger);
    }

    function test_upgradeOnlyOwner() public {
        EscrowFactoryV2 next = new EscrowFactoryV2(address(sigDeployer));
        vm.prank(stranger);
        vm.expectRevert();
        factory.upgradeToAndCall(address(next), "");
        vm.prank(dao);
        factory.upgradeToAndCall(address(next), "");
    }

    /// @notice D23: only API-2 escrows can be registered (offers and orders can make no other kind).
    function test_registerImplementation_refusesNonApi2() public {
        address v1 = address(new EscrowImplementation());
        vm.prank(dao);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__NotApi2.selector, 3));
        factory.registerImplementation(3, v1);
        vm.prank(dao);
        vm.expectRevert(EscrowErrors.Factory__ImplementationIsZeroAddress.selector);
        factory.registerImplementation(3, address(0));
        assertEq(factory.latestVersion(), 2);
    }

    // ───────────────────────────── D23: no v1 path ─────────────────────────────

    /// @notice Every function of the removed v1 path is gone: the proxy has no fallback, so each call reverts.
    function test_v1PathIsGone() public {
        bytes4[10] memory gone = [
            bytes4(keccak256("createEscrow((bytes32,address,address,address,uint256,uint256,bytes32,uint256,address))")),
            bytes4(keccak256(
                "createEscrowWithPermit((bytes32,address,address,address,uint256,uint256,bytes32,uint256,address),(uint256,uint8,bytes32,bytes32))"
            )),
            bytes4(keccak256("predictAddress(bytes32,address,uint256)")),
            bytes4(keccak256("quoteCreateEscrow(bytes32,address,address,uint256,uint256)")),
            bytes4(keccak256("quoteCreateEscrowWithAgent(bytes32,address,address,address,uint256,uint256)")),
            bytes4(keccak256("migrateToV2(address)")),
            bytes4(keccak256("setDefaultVersion(uint256)")),
            bytes4(keccak256("setAgentRegistry(address)")),
            bytes4(keccak256("defaultVersion()")),
            bytes4(keccak256("agentRegistry()"))
        ];
        for (uint256 i = 0; i < gone.length; i++) {
            vm.prank(dao); // even the owner
            (bool ok, ) = address(factory).call(abi.encodePacked(gone[i], new bytes(320)));
            assertFalse(ok, "a v1-path selector still answers");
        }
    }

    // ───────────────── a proxy made with v1 storage (the testnet stacks, T7b) takes this code ─────────────────

    function _v1Proxy(address registry) internal returns (EscrowFactory v1, EscrowImplementation escrowV1) {
        EscrowFactory v1Impl = new EscrowFactory();
        bytes memory init = abi.encodeCall(EscrowFactory.initialize, (registry, address(feeManager), dao));
        v1 = EscrowFactory(address(new ERC1967Proxy(address(v1Impl), init)));
        escrowV1 = new EscrowImplementation();
        vm.startPrank(dao);
        v1.registerImplementation(1, address(escrowV1));
        v1.setDefaultVersion(1);
        v1.setSellerAcceptTime(1 hours);
        vm.stopPrank();
    }

    /// @dev The testnet proxies already run a v2 implementation with version 2 registered; here the v1 proxy is
    ///      upgraded straight to this code and the DAO registers escrow v2, which leaves the same storage.
    function _upgradeV1(address v1) internal returns (EscrowFactoryV2 f) {
        f = EscrowFactoryV2(v1);
        vm.startPrank(dao);
        f.upgradeToAndCall(address(factoryImpl), "");
        f.registerImplementation(2, address(escrowV2));
        vm.stopPrank();
    }

    function _v1Params(bytes32 salt) internal view returns (EscrowTypes.CreateEscrowParams memory) {
        return EscrowTypes.CreateEscrowParams({
            userSalt: salt,
            seller: seller,
            agent: address(0), // locked escrow: the v1 path then makes no registry call
            token: address(usdc),
            amount: AMOUNT,
            buyerProtectionTime: 3 days,
            termsHash: keccak256("v1 terms"),
            version: 0,
            expectedEscrow: address(0)
        });
    }

    function test_v1LayoutProxy_keepsStateAfterUpgrade() public {
        MockRevertingRegistry registry = new MockRevertingRegistry();
        (EscrowFactory v1, EscrowImplementation escrowV1) = _v1Proxy(address(registry));
        usdc.mint(buyer, TOTAL);
        vm.prank(buyer);
        usdc.approve(address(v1), type(uint256).max);
        vm.prank(buyer);
        address oldEscrow = v1.createEscrow(_v1Params(keccak256("before")));

        EscrowFactoryV2 f = _upgradeV1(address(v1));

        assertEq(f.owner(), dao);
        assertEq(f.escrowImplementations(1), address(escrowV1));
        assertEq(f.escrowImplementations(2), address(escrowV2));
        assertEq(f.latestVersion(), 2);
        assertEq(f.feeManager(), address(feeManager));
        assertTrue(f.isEscrow(oldEscrow), "old escrows' registry calls still pass");
        assertEq(f.sellerAcceptTime(), 1 hours);
        // slots 2 and 3 still hold v1's values; nothing reads them now
        assertEq(uint256(vm.load(address(f), bytes32(uint256(2)))), 1);
        assertEq(address(uint160(uint256(vm.load(address(f), bytes32(uint256(3)))))), address(registry));

        // initializeFresh can never run here; an offer naming version 1 (a v1 escrow) is refused
        vm.expectRevert();
        f.initializeFresh(address(feeManager), stranger, address(escrowV2), 1 hours);
        factory = f;
        EscrowTypesV2.Offer memory o = _offer();
        o.version = 1;
        bytes memory sig = _signOffer(o);
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Factory__NotApi2.selector, 1));
        f.acceptOffer(o, sig);
    }

    /// @notice D8: with a registry that reverts on every call left in slot 3, every v2 flow still runs to the end.
    function test_v2FlowsNeverCallTheRegistry() public {
        (EscrowFactory v1, ) = _v1Proxy(address(new MockRevertingRegistry()));
        EscrowFactoryV2 f = _upgradeV1(address(v1));
        factory = f; // helpers sign for this factory now
        usdc.mint(buyer, TOTAL * 2);
        vm.prank(buyer);
        usdc.approve(address(f), type(uint256).max);

        // offer → dispute → agent resolves
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _signOffer(o);
        vm.prank(buyer);
        EscrowImplementationV2 e = EscrowImplementationV2(f.acceptOffer(o, sig));
        vm.prank(buyer);
        e.openDispute();
        vm.prank(seller);
        e.inviteAgent();
        vm.prank(agent);
        e.agentResolve(5000, 5000);

        // open order → apply → assign → timeout path
        EscrowTypesV2.OrderParams memory p = _orderFor(address(0));
        vm.prank(buyer);
        EscrowImplementationV2 e2 = EscrowImplementationV2(f.createOrder(p, ""));
        vm.prank(seller);
        e2.applyToOrder("");
        vm.prank(buyer);
        e2.assignSeller(seller);
        vm.prank(buyer);
        e2.openDispute();
        vm.prank(buyer);
        e2.inviteAgent();
        vm.warp(block.timestamp + 7 days);
        vm.prank(seller);
        e2.claimAgentTimeout();
        vm.prank(seller);
        e2.sellerRefund();
    }
}

