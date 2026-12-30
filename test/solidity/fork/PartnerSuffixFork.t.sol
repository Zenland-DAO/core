// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {EscrowFactoryV2} from "../../../contracts/core/EscrowFactoryV2.sol";
import {FeeManager} from "../../../contracts/core/FeeManager.sol";
import {EscrowImplementationV2} from "../../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypes} from "../../../contracts/libraries/EscrowTypes.sol";
import {EscrowTypesV2} from "../../../contracts/libraries/EscrowTypesV2.sol";
import {MockERC20} from "../../../contracts/mocks/MockERC20.sol";

import {Addresses} from "./kernel/Addresses.sol";
import {Execution, IEntryPoint, IKernelFactory, PackedUserOperation} from "./kernel/Interfaces.sol";
import {Passkey} from "./kernel/Passkey.sol";
import {WalletEncoding} from "./kernel/WalletEncoding.sol";

/**
 * @title PartnerSuffixForkTest
 * @notice A partner code rides after the ABI-encoded call data of every
 *         paying call, and the factory must behave exactly as without it. Solidity's ABI decoder reads arguments by
 *         offset and ignores bytes after them; the factory never reads msg.data. These tests prove it on every path a
 *         deal is paid by: an EOA (acceptOffer, createOrder), an EOA with permit (both *WithPermit calls), an offer
 *         from an undeployed Kernel seller (ERC-6492), and a real NYKNYC wallet (Kernel 3.3 + WeightedValidator,
 *         passkey) paying through the real EntryPoint v0.7 with the batch NYKNYC builds (approve → pay → approve 0).
 *
 *         Suffix format (ERC-8021, schema 1 "custom registry", the bytes ox's `Attribution.toDataSuffix` makes):
 *           registry (20 B) ‖ registry chain id (big-endian, minimal) ‖ its length (1 B)
 *           ‖ code (ASCII) ‖ code length (1 B) ‖ schema id 0x01 ‖ 0x80218021802180218021802180218021
 *         The registry is the PartnerCodes contract (a stand-in address here).
 *
 *         Runs only with ZENLAND_FORK=1, like KernelSellerFork.t.sol (Base through a public RPC, BASE_RPC_URL
 *         overrides it; nothing leaves the local fork):
 *           ZENLAND_FORK=1 npx hardhat test solidity --chain-type op test/solidity/fork/PartnerSuffixFork.t.sol
 */
contract PartnerSuffixForkTest is Test {
    using Passkey for Passkey.Key;

    IEntryPoint constant ENTRY_POINT = IEntryPoint(Addresses.ENTRY_POINT);
    address payable constant BUNDLER = payable(address(0xB0B));
    bytes32 constant WALLET_SALT = keccak256(abi.encode("nyknyc.v2", uint256(1), uint256(0)));
    bytes32 constant ROLE_OFFER = keccak256("zenland.v2.offer");
    bytes16 constant ERC8021_MARKER = 0x80218021802180218021802180218021;
    /// Stand-in for the PartnerCodes registry.
    address constant REGISTRY = address(0xC0DE);

    uint256 constant AMOUNT = 1_000e6;
    uint256 constant FEE = 10e6; // 1 % protocol fee, inside the $0.50–$50 bounds

    MockERC20 usdc;
    EscrowFactoryV2 factory;
    Passkey.Key phone;

    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    address seller;
    uint256 sellerKey;
    address buyer;
    uint256 buyerKey;

    function setUp() public {
        if (!vm.envOr("ZENLAND_FORK", false)) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")));
        assertEq(block.chainid, 8453, "not a Base fork");
        phone = Passkey.make("phone");
        (seller, sellerKey) = makeAddrAndKey("seller");
        (buyer, buyerKey) = makeAddrAndKey("buyer");

        usdc = new MockERC20("USD Coin", "USDC", 6);
        FeeManager feeManager = new FeeManager(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        EscrowFactoryV2 impl = new EscrowFactoryV2(address(new Erc6492Deployer()));
        bytes memory init = abi.encodeCall(
            EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(new EscrowImplementationV2()), 7 days)
        );
        factory = EscrowFactoryV2(address(new ERC1967Proxy(address(impl), init)));
    }

    // ───────────────────────────── the suffix itself ─────────────────────────────

    /// Same bytes as ox `Attribution.toDataSuffix({codes: ['alice'], codeRegistry: {address: 0x…c0de, chainId: 8453}})`.
    function test_suffix_bytesMatchErc8021Schema1() public pure {
        assertEq(
            _suffix("alice"),
            hex"000000000000000000000000000000000000c0de210502616c696365050180218021802180218021802180218021"
        );
        assertEq(_codeOf(bytes.concat(hex"deadbeef", _suffix("alice"))), "alice");
        assertEq(_codeOf(hex"deadbeef"), "", "no marker, no code");
    }

    // ───────────────────────────── EOA buyer ─────────────────────────────

    function test_eoa_acceptOffer_withSuffix() public {
        EscrowTypesV2.Offer memory o = _offer(seller, "eoa-offer");
        bytes memory sig = _eoaSign(sellerKey, factory.hashOffer(o));
        _fundAndApprove(buyer, AMOUNT + FEE);

        bytes memory data = bytes.concat(abi.encodeCall(EscrowFactoryV2.acceptOffer, (o, sig)), _suffix("alice"));
        address escrow = _callAs(buyer, data);

        assertEq(_codeOf(data), "alice");
        assertEq(escrow, factory.predictEscrow(ROLE_OFFER, o.salt, seller, 2), "same escrow as without a suffix");
        _assertPaid(escrow, seller);
    }

    function test_eoa_createOrder_withSuffix() public {
        EscrowTypesV2.OrderParams memory p = _order("eoa-order");
        _fundAndApprove(buyer, AMOUNT + FEE);

        bytes memory data = bytes.concat(abi.encodeCall(EscrowFactoryV2.createOrder, (p, "")), _suffix("bob-tg"));
        address escrow = _callAs(buyer, data);

        assertEq(_codeOf(data), "bob-tg");
        assertEq(EscrowImplementationV2(escrow).buyer(), buyer);
        assertEq(usdc.balanceOf(escrow), AMOUNT + FEE, "order keeps its fee until the seller commits");
    }

    function test_eoa_acceptOfferWithPermit_withSuffix() public {
        EscrowTypesV2.Offer memory o = _offer(seller, "permit-offer");
        bytes memory sig = _eoaSign(sellerKey, factory.hashOffer(o));
        usdc.mint(buyer, AMOUNT + FEE);
        EscrowTypes.PermitParams memory permit = _permit(buyerKey, buyer, AMOUNT + FEE);

        bytes memory data = bytes.concat(
            abi.encodeCall(EscrowFactoryV2.acceptOfferWithPermit, (o, sig, permit)), _suffix("alice")
        );
        address escrow = _callAs(buyer, data);

        assertEq(usdc.nonces(buyer), 1, "the permit itself was used, not an allowance");
        _assertPaid(escrow, seller);
    }

    function test_eoa_createOrderWithPermit_withSuffix() public {
        EscrowTypesV2.OrderParams memory p = _order("permit-order");
        usdc.mint(buyer, AMOUNT + FEE);
        EscrowTypes.PermitParams memory permit = _permit(buyerKey, buyer, AMOUNT + FEE);

        bytes memory data = bytes.concat(
            abi.encodeCall(EscrowFactoryV2.createOrderWithPermit, (p, "", permit)), _suffix("alice")
        );
        address escrow = _callAs(buyer, data);

        assertEq(usdc.nonces(buyer), 1);
        assertEq(usdc.balanceOf(escrow), AMOUNT + FEE);
    }

    /// The seller is an undeployed NYKNYC wallet: the 6492 signature deploys it inside the paying call.
    function test_eoa_acceptsOfferOfUndeployedKernel_erc6492_withSuffix() public {
        bytes[] memory guardians = _guardians(phone);
        address wallet = _walletAddress(guardians);
        assertEq(wallet.code.length, 0);
        EscrowTypesV2.Offer memory o = _offer(wallet, "6492-offer");
        bytes memory inner = _sign1271(wallet, factory.hashOffer(o));
        bytes memory sig = WalletEncoding.erc6492Signature(guardians, WALLET_SALT, inner);
        _fundAndApprove(buyer, AMOUNT + FEE);

        address escrow =
            _callAs(buyer, bytes.concat(abi.encodeCall(EscrowFactoryV2.acceptOffer, (o, sig)), _suffix("alice")));

        assertGt(wallet.code.length, 0, "the paying call deployed the seller's wallet");
        _assertPaid(escrow, wallet);
    }

    // ───────────────────────────── NYKNYC wallet buyer, through the EntryPoint ─────────────────────────────

    /// NYKNYC's Pay batch (their spec A4): exact approve → acceptOffer with the code → approve 0, one passkey signature.
    function test_kernelBuyer_acceptOffer_batch_withSuffix() public {
        address wallet = _deployWallet(phone);
        usdc.mint(wallet, AMOUNT + FEE);
        EscrowTypesV2.Offer memory o = _offer(seller, "kernel-offer");
        bytes memory sig = _eoaSign(sellerKey, factory.hashOffer(o));
        bytes memory pay = bytes.concat(abi.encodeCall(EscrowFactoryV2.acceptOffer, (o, sig)), _suffix("alice"));

        _signAndHandle(_userOp(wallet, "", WalletEncoding.executeBatch(_payBatch(pay, AMOUNT + FEE))), phone);

        address escrow = factory.predictEscrow(ROLE_OFFER, o.salt, seller, 2);
        assertEq(EscrowImplementationV2(escrow).buyer(), wallet);
        _assertPaid(escrow, seller);
        assertEq(usdc.allowance(wallet, address(factory)), 0);
    }

    function test_kernelBuyer_createOrder_batch_withSuffix() public {
        address wallet = _deployWallet(phone);
        usdc.mint(wallet, AMOUNT + FEE);
        bytes memory pay =
            bytes.concat(abi.encodeCall(EscrowFactoryV2.createOrder, (_order("kernel-order"), "")), _suffix("alice"));

        _signAndHandle(_userOp(wallet, "", WalletEncoding.executeBatch(_payBatch(pay, AMOUNT + FEE))), phone);

        assertEq(usdc.balanceOf(wallet), 0, "the order took the money");
        assertEq(usdc.balanceOf(address(factory)), 0);
    }

    /// The wallet's first action deploys it and pays in the same userOp (initCode + the batch).
    function test_kernelBuyer_firstOpDeploysAndPays_withSuffix() public {
        bytes[] memory guardians = _guardians(phone);
        address wallet = _walletAddress(guardians);
        vm.deal(wallet, 1 ether);
        usdc.mint(wallet, AMOUNT + FEE);
        EscrowTypesV2.Offer memory o = _offer(seller, "first-op");
        bytes memory pay = bytes.concat(
            abi.encodeCall(EscrowFactoryV2.acceptOffer, (o, _eoaSign(sellerKey, factory.hashOffer(o)))),
            _suffix("alice")
        );

        _signAndHandle(
            _userOp(wallet, WalletEncoding.initCode(guardians, WALLET_SALT), WalletEncoding.executeBatch(_payBatch(pay, AMOUNT + FEE))),
            phone
        );

        _assertPaid(factory.predictEscrow(ROLE_OFFER, o.salt, seller, 2), seller);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// ERC-8021 schema 1 suffix for `code` with REGISTRY on Base (chain id 8453 = 0x2105, 2 bytes).
    function _suffix(string memory code) internal pure returns (bytes memory) {
        bytes memory c = bytes(code);
        return abi.encodePacked(REGISTRY, uint16(8453), uint8(2), c, uint8(c.length), uint8(1), ERC8021_MARKER);
    }

    /// The code in `data`'s ERC-8021 schema 1 suffix, read from the end; "" when there is none.
    function _codeOf(bytes memory data) internal pure returns (string memory) {
        uint256 n = data.length;
        if (n < 18) return "";
        bytes16 marker;
        assembly {
            marker := mload(add(add(data, 32), sub(n, 16)))
        }
        if (marker != ERC8021_MARKER || uint8(data[n - 17]) != 1) return "";
        uint256 len = uint8(data[n - 18]);
        bytes memory code = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            code[i] = data[n - 18 - len + i];
        }
        return string(code);
    }

    function _offer(address offerSeller, string memory salt) internal view returns (EscrowTypesV2.Offer memory o) {
        o.seller = offerSeller;
        o.token = address(usdc);
        o.amount = AMOUNT;
        o.buyerProtectionTime = 3 days;
        o.termsHash = keccak256("terms pdf");
        o.title = "Logo and brand kit";
        o.salt = keccak256(bytes(salt));
        o.validUntil = block.timestamp + 7 days;
        o.version = 2;
    }

    function _order(string memory salt) internal view returns (EscrowTypesV2.OrderParams memory p) {
        p.salt = keccak256(bytes(salt));
        p.seller = seller;
        p.token = address(usdc);
        p.amount = AMOUNT;
        p.buyerProtectionTime = 3 days;
        p.termsHash = keccak256("terms pdf");
        p.title = "Landing page copy";
        p.version = 2;
    }

    function _payBatch(bytes memory pay, uint256 total) internal view returns (Execution[] memory calls) {
        calls = new Execution[](3);
        calls[0] = Execution(address(usdc), 0, abi.encodeCall(usdc.approve, (address(factory), total)));
        calls[1] = Execution(address(factory), 0, pay);
        calls[2] = Execution(address(usdc), 0, abi.encodeCall(usdc.approve, (address(factory), 0)));
    }

    function _assertPaid(address escrow, address escrowSeller) internal view {
        assertEq(EscrowImplementationV2(escrow).seller(), escrowSeller);
        assertEq(uint8(EscrowImplementationV2(escrow).state()), uint8(EscrowTypesV2.EscrowState.ACTIVE));
        assertEq(usdc.balanceOf(escrow), AMOUNT);
        assertEq(usdc.balanceOf(treasury), FEE, "protocol fee reached the treasury");
    }

    function _callAs(address from, bytes memory data) internal returns (address escrow) {
        vm.prank(from, from);
        (bool ok, bytes memory ret) = address(factory).call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        escrow = abi.decode(ret, (address));
    }

    function _fundAndApprove(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(factory), amount);
    }

    function _eoaSign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _permit(uint256 key, address owner, uint256 value) internal view returns (EscrowTypes.PermitParams memory p) {
        p.deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                address(factory),
                value,
                usdc.nonces(owner),
                p.deadline
            )
        );
        (p.v, p.r, p.s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash)));
    }

    function _sign1271(address wallet, bytes32 hash) internal view returns (bytes memory) {
        bytes32 wrapped = WalletEncoding.kernelWrappedHash(wallet, block.chainid, hash);
        return WalletEncoding.erc1271Signature(WalletEncoding.oneSignature(0, phone.sign(wrapped)));
    }

    function _guardians(Passkey.Key memory key) internal pure returns (bytes[] memory list) {
        list = new bytes[](1);
        list[0] = key.guardian(WalletEncoding.WEIGHT);
    }

    function _walletAddress(bytes[] memory guardians) internal view returns (address) {
        return IKernelFactory(Addresses.KERNEL_FACTORY).getAddress(WalletEncoding.initializeCall(guardians), WALLET_SALT);
    }

    function _deployWallet(Passkey.Key memory key) internal returns (address wallet) {
        bytes[] memory guardians = _guardians(key);
        wallet = _walletAddress(guardians);
        vm.deal(wallet, 1 ether);
        _signAndHandle(
            _userOp(wallet, WalletEncoding.initCode(guardians, WALLET_SALT), WalletEncoding.executeSingle(wallet, 1, "")),
            key
        );
        assertGt(wallet.code.length, 0, "wallet not deployed");
    }

    function _userOp(address wallet, bytes memory initCode, bytes memory callData)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op.sender = wallet;
        op.nonce = ENTRY_POINT.getNonce(wallet, 0);
        op.initCode = initCode;
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(2_000_000) << 128) | uint256(2_000_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(2 gwei));
    }

    /// Signs with the passkey, runs the op as a bundler and requires the calls inside to succeed.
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
