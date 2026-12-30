// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Addresses} from "./Addresses.sol";
import {Execution, IKernel, IWeightedValidator} from "./Interfaces.sol";

/// Byte layouts of a NYKNYC v2 wallet (spec §1): Kernel 3.3 init data, WeightedValidator data, signatures,
/// execution modes. wallet-core (V5) must produce exactly these bytes; these tests prove the chain accepts them.
library WalletEncoding {
    /// Invariant A2: threshold = 100 = every guardian's weight, so one signature is enough (spec §1.2).
    uint24 internal constant THRESHOLD = 100;
    uint24 internal constant WEIGHT = 100;

    /// ERC-7579 modes as Kernel decodes them: byte 0 = call type (0x00 single, 0x01 batch), byte 1 = exec type
    /// (0x00 revert on failure). Everything else zero.
    bytes32 internal constant MODE_SINGLE = bytes32(0);
    bytes32 internal constant MODE_BATCH = bytes32(uint256(0x01) << 248);

    /// Kernel ValidationId of a plain validator: type 0x01 ‖ validator address.
    bytes21 internal constant ROOT_VALIDATION_ID =
        bytes21((uint168(0x01) << 160) | uint168(uint160(Addresses.WEIGHTED_VALIDATOR)));

    /// `renew(bytes)` on WeightedValidator (spec §1.2 and §6.2: the recovery module's allowed selector).
    bytes4 internal constant RENEW_SELECTOR = 0x5dc644f5;

    /// keccak256("Kernel(bytes32 hash)"): Kernel wraps every ERC-1271 hash in its own EIP-712 domain.
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;

    /// ERC-6492 magic suffix.
    bytes32 internal constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;

    /// WeightedValidator install/renew data: threshold (3 B) ‖ delay (6 B, unused) ‖ abi.encode(bytes[] guardians).
    function validatorData(uint24 threshold, bytes[] memory guardians) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes3(threshold), bytes6(0), abi.encode(guardians));
    }

    /// Kernel `initialize` call: root = WeightedValidator, no hook, no init config (spec §1.1).
    function initializeCall(bytes[] memory guardians) internal pure returns (bytes memory) {
        return abi.encodeCall(
            IKernel.initialize,
            (ROOT_VALIDATION_ID, address(0), validatorData(THRESHOLD, guardians), "", new bytes[](0))
        );
    }

    /// userOp `initCode`: FactoryStaker ‖ deployWithFactory(KernelFactory, initialize call, salt).
    function initCode(bytes[] memory guardians, bytes32 salt) internal pure returns (bytes memory) {
        return abi.encodePacked(Addresses.FACTORY_STAKER, factoryCalldata(guardians, salt));
    }

    function factoryCalldata(bytes[] memory guardians, bytes32 salt) internal pure returns (bytes memory) {
        return abi.encodeWithSignature(
            "deployWithFactory(address,bytes,bytes32)", Addresses.KERNEL_FACTORY, initializeCall(guardians), salt
        );
    }

    /// `execute` in single mode: target (20 B) ‖ value (32 B) ‖ calldata.
    function executeSingle(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(IKernel.execute, (MODE_SINGLE, abi.encodePacked(target, value, data)));
    }

    function executeBatch(Execution[] memory calls) internal pure returns (bytes memory) {
        return abi.encodeCall(IKernel.execute, (MODE_BATCH, abi.encode(calls)));
    }

    function renewCall(uint24 threshold, bytes[] memory guardians) internal pure returns (bytes memory) {
        return abi.encodeCall(IWeightedValidator.renew, (validatorData(threshold, guardians)));
    }

    /// WeightedValidator signature list with one entry: guardian index (1 B) ‖ that guardian's signature.
    function oneSignature(uint8 guardianIndex, bytes memory signature) internal pure returns (bytes memory) {
        bytes[] memory list = new bytes[](1);
        list[0] = abi.encodePacked(guardianIndex, signature);
        return abi.encode(list);
    }

    /// ERC-1271 signature for Kernel: 0x00 (= root validator) ‖ validator signature.
    function erc1271Signature(bytes memory validatorSignature) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes1(0x00), validatorSignature);
    }

    /// The hash the passkey signs for an ERC-1271 check of `hash` on `account` at `chainId` (Kernel's EIP-712
    /// domain "Kernel" / "0.3.3", verifyingContract = the account). Computable before the account exists (6492).
    function kernelWrappedHash(address account, uint256 chainId, bytes32 hash) internal pure returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Kernel"),
                keccak256("0.3.3"),
                chainId,
                account
            )
        );
        return
            keccak256(
                abi.encodePacked("\x19\x01", domainSeparator, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, hash)))
            );
    }

    /// ERC-6492 wrapper: abi.encode(factory, factoryCalldata, signature) ‖ magic.
    function erc6492Signature(bytes[] memory guardians, bytes32 salt, bytes memory signature)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(
            abi.encode(Addresses.FACTORY_STAKER, factoryCalldata(guardians, salt), signature), ERC6492_MAGIC
        );
    }
}
