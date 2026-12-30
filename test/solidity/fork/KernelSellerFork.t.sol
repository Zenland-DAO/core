// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {EscrowFactoryV2} from "../../../contracts/core/EscrowFactoryV2.sol";
import {FeeManager} from "../../../contracts/core/FeeManager.sol";
import {EscrowImplementationV2} from "../../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypesV2} from "../../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowErrorsV2} from "../../../contracts/libraries/EscrowErrorsV2.sol";
import {MockERC20} from "../../../contracts/mocks/MockERC20.sol";

import {Addresses} from "./kernel/Addresses.sol";
import {IEntryPoint, IFactoryStaker, IKernel, IKernelFactory, PackedUserOperation} from "./kernel/Interfaces.sol";
import {Passkey} from "./kernel/Passkey.sol";
import {WalletEncoding} from "./kernel/WalletEncoding.sol";

/**
 * @title KernelSellerForkTest
 * @notice The seller is a real NYKNYC v2 wallet: Kernel 3.3 with WeightedValidator as root and one passkey guardian,
 *         on a Base fork (docs/v2-spec.md §3.3, §12 "Offers"). Covers what the mock wallet can't: Kernel's own hash
 *         wrapping, its ERC-1271 encoding, a counterfactual wallet deployed through Erc6492Deployer, and an
 *         `approveOffer` sent by the wallet through the real EntryPoint v0.7.
 *
 *         What the passkey signs for an offer (spec §3.3 "Kernel wallets"):
 *           offerHash = factory.hashOffer(offer)                       (Zenland EIP-712, domain "Zenland"/"2")
 *           wrapped   = EIP-712("Kernel", "0.3.3", chainId, wallet) of Kernel(bytes32 hash = offerHash)
 *           signature = 0x00 ‖ abi.encode([guardianIndex ‖ webauthn assertion over `wrapped`])
 *         and, while the wallet has no code, the ERC-6492 wrapper around that with FactoryStaker as the factory.
 *
 *         Runs only with ZENLAND_FORK=1; reads Base through a public RPC (BASE_RPC_URL overrides it). Nothing is sent
 *         to the real chain: every transaction happens in the local fork. Needs `--chain-type op`: only Hardhat's OP
 *         EVM has the P-256 precompile (RIP-7212) that Base has and the passkey signatures use; setUp fails otherwise.
 *           ZENLAND_FORK=1 npx hardhat test solidity --chain-type op test/solidity/fork/KernelSellerFork.t.sol
 *
 *         The passkey helpers in ./kernel are copied from NYKNYC v2's contract tests (test/fork/lib), which check
 *         the same wallet bytes on every launch chain.
 */
contract KernelSellerForkTest is Test {
    using Passkey for Passkey.Key;

    IEntryPoint constant ENTRY_POINT = IEntryPoint(Addresses.ENTRY_POINT);
    address payable constant BUNDLER = payable(address(0xB0B));
    bytes32 constant ROLE_OFFER = keccak256("zenland.v2.offer");
    /// Wallet salt in NYKNYC's spec §1.1 shape (their test value).
    bytes32 constant WALLET_SALT = keccak256(abi.encode("nyknyc.v2", uint256(1), uint256(0)));

    uint256 constant AMOUNT = 1_000e6;
    uint256 constant TOTAL = AMOUNT + 10e6 + 20e6; // + 1 % protocol fee + 2 % assignment fee

    MockERC20 usdc;
    EscrowFactoryV2 factory;
    Passkey.Key phone;

    address dao = makeAddr("dao");
    address buyer = makeAddr("buyer");
    address agent = makeAddr("agent");

    function setUp() public {
        if (!vm.envOr("ZENLAND_FORK", false)) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")));
        assertEq(block.chainid, 8453, "not a Base fork");
        assertEq(IKernel(Addresses.KERNEL_IMPLEMENTATION).accountId(), "kernel.advanced.v0.3.3");
        assertTrue(IFactoryStaker(Addresses.FACTORY_STAKER).approved(Addresses.KERNEL_FACTORY), "factory not approved");
        assertGt(Addresses.WEIGHTED_VALIDATOR.code.length, 0, "WeightedValidator missing");
        phone = Passkey.make("phone");
        assertTrue(_hasP256Precompile(), "local EVM has no P-256 precompile: run with --chain-type op");

        usdc = new MockERC20("USD Coin", "USDC", 6);
        FeeManager feeManager = new FeeManager(dao, makeAddr("treasury"));
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        EscrowFactoryV2 impl = new EscrowFactoryV2(address(new Erc6492Deployer()));
        bytes memory init = abi.encodeCall(
            EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(new EscrowImplementationV2()), 7 days)
        );
        factory = EscrowFactoryV2(address(new ERC1967Proxy(address(impl), init)));
    }

    // ───────────────────────────── (a) deployed wallet, ERC-1271 ─────────────────────────────

    function test_acceptOffer_deployedKernel_erc1271() public {
        address wallet = _deployWallet(phone);
        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes memory sig = _sign1271(phone, wallet, block.chainid, factory.hashOffer(o));

        assertTrue(factory.quoteOffer(o, sig).authorised);
        address escrow = _accept(o, sig);

        assertEq(escrow, factory.predictEscrow(ROLE_OFFER, o.salt, wallet, 2));
        assertEq(EscrowImplementationV2(escrow).seller(), wallet);
        assertEq(uint8(EscrowImplementationV2(escrow).state()), uint8(EscrowTypesV2.EscrowState.ACTIVE));
        assertEq(usdc.balanceOf(escrow), AMOUNT);
    }

    /// The bare offerHash (no Kernel wrapping), another chain's wrapping, another key: all refused. So an SDK that
    /// forgets the wrapping fails loudly instead of producing a signature valid somewhere else.
    function test_acceptOffer_deployedKernel_refusesWrongWrapping() public {
        address wallet = _deployWallet(phone);
        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes32 offerHash = factory.hashOffer(o);

        bytes memory unwrapped = WalletEncoding.erc1271Signature(WalletEncoding.oneSignature(0, phone.sign(offerHash)));
        bytes memory otherChain = _sign1271(phone, wallet, 1, offerHash);
        bytes memory otherKey = _sign1271(Passkey.make("stranger"), wallet, block.chainid, offerHash);
        bytes memory edited = _sign1271(phone, wallet, block.chainid, offerHash);
        o.title = "Logo and brand kit, plus a website";

        assertFalse(factory.quoteOffer(_offer(wallet), unwrapped).authorised, "unwrapped");
        assertFalse(factory.quoteOffer(_offer(wallet), otherChain).authorised, "other chain");
        assertFalse(factory.quoteOffer(_offer(wallet), otherKey).authorised, "other key");
        assertFalse(factory.quoteOffer(o, edited).authorised, "edited title");

        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(_offer(wallet), unwrapped);
    }

    // ───────────────────────────── (b) counterfactual wallet, ERC-6492 ─────────────────────────────

    function test_acceptOffer_undeployedKernel_erc6492() public {
        bytes[] memory guardians = _guardians(phone);
        address wallet = _walletAddress(guardians);
        assertEq(wallet.code.length, 0, "wallet must not exist yet");

        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes memory inner = _sign1271(phone, wallet, block.chainid, factory.hashOffer(o));
        bytes memory sig = WalletEncoding.erc6492Signature(guardians, WALLET_SALT, inner);

        // A view can't deploy, so the quote says "not yet" (the SDK verifies 6492 off-chain instead).
        assertFalse(factory.quoteOffer(o, sig).authorised);

        address escrow = _accept(o, sig);

        assertGt(wallet.code.length, 0, "accept deployed the wallet");
        assertEq(IKernel(wallet).rootValidator(), WalletEncoding.ROOT_VALIDATION_ID);
        assertEq(EscrowImplementationV2(escrow).seller(), wallet);
        assertEq(usdc.balanceOf(escrow), AMOUNT);
    }

    /// Init data for another key deploys a different address: the named seller stays empty and the accept reverts.
    function test_acceptOffer_undeployedKernel_wrongInitDataReverts() public {
        address wallet = _walletAddress(_guardians(phone));
        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes memory inner = _sign1271(phone, wallet, block.chainid, factory.hashOffer(o));
        bytes memory sig = WalletEncoding.erc6492Signature(_guardians(Passkey.make("stranger")), WALLET_SALT, inner);

        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferNotAuthorised.selector);
        factory.acceptOffer(o, sig);
        assertEq(wallet.code.length, 0);
    }

    /// Once the wallet exists (deployed by an earlier accept or by its first userOp), the same 6492 signature still
    /// works: the factory skips the deploy and checks ERC-1271 on the inner signature.
    function test_acceptOffer_erc6492AfterWalletDeployed() public {
        address wallet = _deployWallet(phone);
        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes memory inner = _sign1271(phone, wallet, block.chainid, factory.hashOffer(o));
        bytes memory sig = WalletEncoding.erc6492Signature(_guardians(phone), WALLET_SALT, inner);

        assertTrue(factory.quoteOffer(o, sig).authorised);
        assertEq(EscrowImplementationV2(_accept(o, sig)).seller(), wallet);
    }

    // ───────────────────────────── (c) approveOffer / revokeOffer from the wallet ─────────────────────────────

    function test_approveOffer_sentByKernelWallet() public {
        address wallet = _deployWallet(phone);
        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes32 offerHash = factory.hashOffer(o);

        _send(wallet, phone, abi.encodeCall(EscrowFactoryV2.approveOffer, (offerHash)));

        assertEq(uint8(factory.offerStatus(wallet, offerHash)), uint8(EscrowTypesV2.OfferStatus.APPROVED));
        assertEq(EscrowImplementationV2(_accept(o, "")).seller(), wallet);
    }

    function test_revokeOffer_sentByKernelWallet_beatsSignature() public {
        address wallet = _deployWallet(phone);
        EscrowTypesV2.Offer memory o = _offer(wallet);
        bytes32 offerHash = factory.hashOffer(o);
        bytes memory sig = _sign1271(phone, wallet, block.chainid, offerHash);

        _send(wallet, phone, abi.encodeCall(EscrowFactoryV2.revokeOffer, (offerHash)));

        assertFalse(factory.quoteOffer(o, sig).authorised);
        _fund(buyer, TOTAL);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Factory__OfferRevoked.selector);
        factory.acceptOffer(o, sig);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _offer(address seller) internal view returns (EscrowTypesV2.Offer memory o) {
        o.seller = seller;
        o.token = address(usdc);
        o.amount = AMOUNT;
        o.agent = agent;
        o.agentAssignmentFeeBps = 200;
        o.agentDisputeFeeBps = 500;
        o.buyerProtectionTime = 3 days;
        o.termsHash = keccak256("terms pdf");
        o.title = "Logo and brand kit";
        o.salt = keccak256("kernel-offer-1");
        o.validUntil = block.timestamp + 7 days;
        o.version = 2;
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

    /// Kernel's ERC-1271 signature for `hash`: the passkey signs Kernel's wrapped hash, not `hash` itself.
    function _sign1271(Passkey.Key memory key, address wallet, uint256 chainId, bytes32 hash)
        internal
        pure
        returns (bytes memory)
    {
        bytes32 wrapped = WalletEncoding.kernelWrappedHash(wallet, chainId, hash);
        return WalletEncoding.erc1271Signature(WalletEncoding.oneSignature(0, key.sign(wrapped)));
    }

    /// WeightedValidator verifies passkeys through the precompile at 0x100 (usePrecompiled = true, as NYKNYC signs).
    function _hasP256Precompile() internal view returns (bool) {
        bytes32 digest = keccak256("p256 probe");
        (bytes32 r, bytes32 s) = vm.signP256(phone.privateKey, digest);
        (bool ok, bytes memory ret) =
            Addresses.P256_PRECOMPILE.staticcall(abi.encode(digest, r, s, phone.x, phone.y));
        return ok && ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }

    function _guardians(Passkey.Key memory key) internal pure returns (bytes[] memory list) {
        list = new bytes[](1);
        list[0] = key.guardian(WalletEncoding.WEIGHT);
    }

    function _walletAddress(bytes[] memory guardians) internal view returns (address) {
        return IKernelFactory(Addresses.KERNEL_FACTORY).getAddress(WalletEncoding.initializeCall(guardians), WALLET_SALT);
    }

    /// Deploys the wallet with its first userOp (a 1-wei self-transfer), as NYKNYC's first action does.
    function _deployWallet(Passkey.Key memory key) internal returns (address wallet) {
        bytes[] memory guardians = _guardians(key);
        wallet = _walletAddress(guardians);
        vm.deal(wallet, 1 ether);
        PackedUserOperation memory op =
            _userOp(wallet, WalletEncoding.initCode(guardians, WALLET_SALT), WalletEncoding.executeSingle(wallet, 1, ""));
        _signAndHandle(op, key);
        assertGt(wallet.code.length, 0, "wallet not deployed");
    }

    /// The wallet calls the factory through the EntryPoint, signed by one passkey (one Face ID in NYKNYC's popup).
    function _send(address wallet, Passkey.Key memory key, bytes memory data) internal {
        _signAndHandle(_userOp(wallet, "", WalletEncoding.executeSingle(address(factory), 0, data)), key);
    }

    function _userOp(address wallet, bytes memory initCode, bytes memory callData)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op.sender = wallet;
        op.nonce = ENTRY_POINT.getNonce(wallet, 0); // key 0 = Kernel root validator
        op.initCode = initCode;
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(2_000_000) << 128) | uint256(1_000_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
    }

    /// Signs the userOp with the passkey, runs it as a bundler and requires the call inside to succeed.
    function _signAndHandle(PackedUserOperation memory op, Passkey.Key memory key) internal {
        op.signature = WalletEncoding.oneSignature(0, key.sign(ENTRY_POINT.getUserOpHash(op)));
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.recordLogs();
        vm.prank(BUNDLER, BUNDLER);
        ENTRY_POINT.handleOps(ops, BUNDLER);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == Addresses.ENTRY_POINT && logs[i].topics[0] == IEntryPoint.UserOperationEvent.selector)
            {
                (, bool success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertTrue(success, "userOp call failed");
                return;
            }
        }
        revert("no UserOperationEvent");
    }
}
