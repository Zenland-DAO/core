// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {EscrowFactoryV2} from "../../contracts/core/EscrowFactoryV2.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";
import {EscrowImplementationV2} from "../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypesV2} from "../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../../contracts/libraries/EscrowErrors.sol";
import {EscrowErrorsV2} from "../../contracts/libraries/EscrowErrorsV2.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {MockSmartWallet} from "../../contracts/mocks/MockSmartWallet.sol";

/// @dev An EIP-7702 delegate that wraps the hash in its own domain before checking it (as Coinbase's and Kernel's
///      7702 accounts do), so the account key's plain EIP-712 signature of an offer fails its ERC-1271.
contract WrappingDelegate {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        bytes32 wrapped = keccak256(abi.encode(block.chainid, address(this), hash));
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(wrapped, signature);
        return err == ECDSA.RecoverError.NoError && recovered == address(this) ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

/// @dev An EIP-7702 delegate with no ERC-1271 at all (a plain batch executor).
contract BatchOnlyDelegate {
    function execute(address target, bytes calldata data) external {
        require(msg.sender == address(this), "self only");
        (bool ok, ) = target.call(data);
        require(ok, "call failed");
    }
}

/// @dev A seller wallet whose ERC-1271 says yes to anything: what a spammer deploys for itself.
contract YesWallet {
    function isValidSignature(bytes32, bytes calldata) external pure returns (bytes4) {
        return 0x1626ba7e;
    }
}

/**
 * @title OfferChecksV2Test
 * @notice Rules of docs/v2-spec.md D17: the ERC-6492 helper is never a party (§3.4), a 7702 seller's own key signs
 *         (§3.3), signatures are capped at MAX_SIGNATURE_LENGTH (§3.3), and publishOffer refuses listings nobody can
 *         take (§3.6).
 */
contract OfferChecksV2Test is Test {
    bytes32 constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;

    MockERC20 usdc;
    FeeManager feeManager;
    Erc6492Deployer sigDeployer;
    EscrowImplementationV2 escrowV2;
    EscrowFactoryV2 factory;

    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    uint256 sellerKey = 0xA11CE;
    address seller;
    address buyer = makeAddr("buyer");
    address stranger = makeAddr("stranger");

    uint256 constant AMOUNT = 1_000e6;
    uint256 constant TOTAL = AMOUNT + 10e6; // + 1 % protocol fee, no agent fees

    function setUp() public {
        seller = vm.addr(sellerKey);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        feeManager = new FeeManager(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        sigDeployer = new Erc6492Deployer();
        escrowV2 = new EscrowImplementationV2();
        EscrowFactoryV2 impl = new EscrowFactoryV2(address(sigDeployer));
        bytes memory init =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(escrowV2), 7 days));
        factory = EscrowFactoryV2(address(new ERC1967Proxy(address(impl), init)));
    }

    function _offer(address s, address a) internal view returns (EscrowTypesV2.Offer memory o) {
        o.seller = s;
        o.token = address(usdc);
        o.amount = AMOUNT;
        o.agent = a;
        o.agentDisputeFeeBps = a == address(0) ? 0 : 500;
        o.buyerProtectionTime = 3 days;
        o.termsHash = keccak256("terms");
        o.title = "Logo and brand kit";
        o.salt = keccak256("offer");
        o.validUntil = block.timestamp + 7 days;
        o.version = 2;
        o.openMarket = true;
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _fundBuyer() internal {
        usdc.mint(buyer, TOTAL);
        vm.prank(buyer);
        usdc.approve(address(factory), TOTAL);
    }

    /// A valid 1271 signature inside an ERC-6492 envelope whose "deploy" calldata is `junk` bytes long.
    function _bloat(bytes memory inner, uint256 junk) internal view returns (bytes memory) {
        return abi.encodePacked(abi.encode(address(usdc), new bytes(junk), inner), ERC6492_MAGIC);
    }

    // ───────────── the ERC-6492 helper is never a party (§3.4) ─────────────

    /// Anyone can call agentResolve through the helper, so as agent it would let anyone decide the dispute.
    function test_helperRefusedAsOfferAgent() public {
        EscrowTypesV2.Offer memory o = _offer(seller, address(sigDeployer));
        o.openMarket = false;
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        _fundBuyer();
        vm.prank(buyer);
        vm.expectRevert(EscrowFactoryV2.Factory__SigDeployerIsParty.selector);
        factory.acceptOffer(o, sig);
    }

    /// Anyone can approveOffer from the helper, so as seller it would make a listing "by Zenland's own contract".
    function test_helperRefusedAsOfferSeller() public {
        EscrowTypesV2.Offer memory o = _offer(address(sigDeployer), address(0));
        bytes32 h = factory.hashOffer(o);
        vm.prank(stranger);
        sigDeployer.deploy(address(factory), abi.encodeCall(EscrowFactoryV2.approveOffer, (h)));
        assertEq(uint8(factory.offerStatus(address(sigDeployer), h)), uint8(EscrowTypesV2.OfferStatus.APPROVED));

        vm.prank(stranger);
        vm.expectRevert(EscrowFactoryV2.Factory__SigDeployerIsParty.selector);
        factory.publishOffer(o, "", "");

        _fundBuyer();
        vm.prank(buyer);
        vm.expectRevert(EscrowFactoryV2.Factory__SigDeployerIsParty.selector);
        factory.acceptOffer(o, "");
    }

    function test_helperRefusedAsPublishedAgent() public {
        EscrowTypesV2.Offer memory o = _offer(seller, address(sigDeployer));
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        vm.expectRevert(EscrowFactoryV2.Factory__SigDeployerIsParty.selector);
        factory.publishOffer(o, sig, "");
    }

    function test_helperRefusedAsOrderSellerOrAgent() public {
        EscrowTypesV2.OrderParams memory p;
        p.salt = keccak256("order");
        p.seller = seller;
        p.token = address(usdc);
        p.amount = AMOUNT;
        p.agent = address(sigDeployer);
        p.agentDisputeFeeBps = 500;
        p.buyerProtectionTime = 3 days;
        p.termsHash = keccak256("order terms");
        p.version = 2;
        _fundBuyer();
        vm.prank(buyer);
        vm.expectRevert(EscrowFactoryV2.Factory__SigDeployerIsParty.selector);
        factory.createOrder(p, "");

        p.agent = address(0);
        p.agentDisputeFeeBps = 0;
        p.seller = address(sigDeployer);
        vm.prank(buyer);
        vm.expectRevert(EscrowFactoryV2.Factory__SigDeployerIsParty.selector);
        factory.createOrder(p, "");
    }

    // ───────────── listings nobody can take (§3.6) ─────────────

    function test_publishRefusesSellerAsAgent() public {
        EscrowTypesV2.Offer memory o = _offer(seller, seller);
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        vm.expectRevert(EscrowErrors.Factory__AgentIsSeller.selector);
        factory.publishOffer(o, sig, "");
    }

    function test_publishRefusesSellerAsBuyer() public {
        EscrowTypesV2.Offer memory o = _offer(seller, address(0));
        o.buyer = seller;
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        vm.expectRevert(EscrowErrors.Factory__SellerIsBuyer.selector);
        factory.publishOffer(o, sig, "");
    }

    function test_publishRefusesZeroSeller() public {
        EscrowTypesV2.Offer memory o = _offer(address(0), address(0));
        vm.expectRevert(EscrowErrors.Factory__SellerIsZeroAddress.selector);
        factory.publishOffer(o, hex"01", "");
    }

    /// A listing with an agent and a fixed buyer is still publishable (the parties differ).
    function test_publishWithAgentAndBuyerStillWorks() public {
        EscrowTypesV2.Offer memory o = _offer(seller, makeAddr("agent"));
        o.buyer = buyer;
        factory.publishOffer(o, _sign(sellerKey, factory.hashOffer(o)), "");
    }

    // ───────────── EIP-7702 sellers sign with their key (§3.3) ─────────────

    function test_7702SellerWithWrappingDelegate_keySignatureAccepted() public {
        WrappingDelegate d = new WrappingDelegate();
        vm.etch(seller, abi.encodePacked(hex"ef0100", address(d)));
        assertEq(seller.code.length, 23);
        // the delegation is live: the delegate's own (wrapped) form verifies through the account
        bytes32 probe = keccak256("probe");
        bytes memory wrappedSig = _sign(sellerKey, keccak256(abi.encode(block.chainid, seller, probe)));
        assertEq(WrappingDelegate(seller).isValidSignature(probe, wrappedSig), bytes4(0x1626ba7e));

        EscrowTypesV2.Offer memory o = _offer(seller, address(0));
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o)); // what eth_signTypedData_v4 returns
        assertTrue(factory.quoteOffer(o, sig).authorised);
        factory.publishOffer(o, sig, "");
        _fundBuyer();
        vm.prank(buyer);
        factory.acceptOffer(o, sig);
    }

    function test_7702SellerWithout1271_keySignatureAccepted() public {
        BatchOnlyDelegate d = new BatchOnlyDelegate();
        vm.etch(seller, abi.encodePacked(hex"ef0100", address(d)));
        EscrowTypesV2.Offer memory o = _offer(seller, address(0));
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        _fundBuyer();
        vm.prank(buyer);
        factory.acceptOffer(o, sig);
    }

    /// The delegate's own form still works too (ERC-1271 is the fallback).
    function test_7702SellerDelegateFormStillAccepted() public {
        WrappingDelegate d = new WrappingDelegate();
        vm.etch(seller, abi.encodePacked(hex"ef0100", address(d)));
        EscrowTypesV2.Offer memory o = _offer(seller, address(0));
        bytes32 h = factory.hashOffer(o);
        bytes memory sig = _sign(sellerKey, keccak256(abi.encode(block.chainid, seller, h)));
        assertTrue(factory.quoteOffer(o, sig).authorised);
    }

    /// Key-first never lets another key in: a contract seller still needs its own ERC-1271 yes.
    function test_otherKeyStillRefusedForContractSeller() public {
        MockSmartWallet wallet = new MockSmartWallet(seller);
        EscrowTypesV2.Offer memory o = _offer(address(wallet), address(0));
        assertFalse(factory.quoteOffer(o, _sign(0xBAD, factory.hashOffer(o))).authorised);
        assertTrue(factory.quoteOffer(o, _sign(sellerKey, factory.hashOffer(o))).authorised);
    }

    /// A 6492 envelope still means ERC-1271 only: an EOA signature wrapped in one is refused.
    function test_6492WrappedEoaSignatureStillRefused() public {
        EscrowTypesV2.Offer memory o = _offer(seller, address(0));
        bytes memory sig = abi.encodePacked(
            abi.encode(address(0xdead), hex"", _sign(sellerKey, factory.hashOffer(o))), ERC6492_MAGIC
        );
        assertFalse(factory.quoteOffer(o, sig).authorised);
    }

    // ───────────── signature length cap (§3.3) ─────────────

    function test_publishRefusesOversizedSignature() public {
        address spam = address(new YesWallet());
        EscrowTypesV2.Offer memory o = _offer(spam, address(0));
        uint256 cap = factory.MAX_SIGNATURE_LENGTH();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__SignatureTooLong.selector, cap + 1));
        factory.publishOffer(o, new bytes(cap + 1), "");
        vm.prank(stranger);
        factory.publishOffer(o, new bytes(cap), ""); // exactly the cap is fine
    }

    /// An approved offer ignores the signature, but publishOffer emits it: the cap applies there too.
    function test_publishRefusesOversizedSignatureForApprovedOffer() public {
        EscrowTypesV2.Offer memory o = _offer(seller, address(0));
        bytes32 h = factory.hashOffer(o);
        vm.prank(seller);
        factory.approveOffer(h);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__SignatureTooLong.selector, 100_000));
        factory.publishOffer(o, new bytes(100_000), "");
        vm.prank(stranger);
        factory.publishOffer(o, "", "");
    }

    /// A stranger can't front-run a smart-wallet seller's publish with the signature stuffed into a huge envelope.
    function test_strangerCannotRepublishWithBloatedSignature() public {
        MockSmartWallet wallet = new MockSmartWallet(seller);
        EscrowTypesV2.Offer memory o = _offer(address(wallet), address(0));
        bytes memory sig = _sign(sellerKey, factory.hashOffer(o));
        bytes memory bloated = _bloat(sig, 50_000);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__SignatureTooLong.selector, bloated.length));
        factory.publishOffer(o, bloated, "");
        vm.prank(stranger);
        factory.publishOffer(o, sig, "");
    }

    function test_acceptAndQuoteRefuseOversizedSignature() public {
        MockSmartWallet wallet = new MockSmartWallet(seller);
        EscrowTypesV2.Offer memory o = _offer(address(wallet), address(0));
        bytes memory bloated = _bloat(_sign(sellerKey, factory.hashOffer(o)), 50_000);
        assertFalse(factory.quoteOffer(o, bloated).authorised);
        _fundBuyer();
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__SignatureTooLong.selector, bloated.length));
        factory.acceptOffer(o, bloated);
    }
}
