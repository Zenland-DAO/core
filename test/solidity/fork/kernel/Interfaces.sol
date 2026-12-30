// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Hand-written minimal interfaces for the deployed contracts, read from source: Kernel `v3.3` (`cd697c7`),
// EntryPoint v0.7, WeightedValidator (Sourcify full match). No Kernel/ZeroDev dependency is pulled in.

/// ERC-4337 v0.7 packed user operation.
struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits; // verificationGasLimit (high 128 bits) | callGasLimit (low 128 bits)
    uint256 preVerificationGas;
    bytes32 gasFees; // maxPriorityFeePerGas (high 128 bits) | maxFeePerGas (low 128 bits)
    bytes paymasterAndData;
    bytes signature;
}

/// ERC-7579 batch entry, as Kernel's `execute` decodes it in batch mode.
struct Execution {
    address target;
    uint256 value;
    bytes callData;
}

interface IEntryPoint {
    error FailedOp(uint256 opIndex, string reason);
    error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner);

    event UserOperationEvent(
        bytes32 indexed userOpHash,
        address indexed sender,
        address indexed paymaster,
        uint256 nonce,
        bool success,
        uint256 actualGasCost,
        uint256 actualGasUsed
    );

    function handleOps(PackedUserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(PackedUserOperation calldata userOp) external view returns (bytes32);
    function getNonce(address sender, uint192 key) external view returns (uint256);
}

interface IKernel {
    // `ValidationId` is bytes21 (type byte + address), `IHook` is an address, `ExecMode` is bytes32.
    function initialize(
        bytes21 rootValidator,
        address hook,
        bytes calldata validatorData,
        bytes calldata hookData,
        bytes[] calldata initConfig
    ) external;
    function execute(bytes32 execMode, bytes calldata executionCalldata) external payable;
    function executeFromExecutor(bytes32 execMode, bytes calldata executionCalldata)
        external
        payable
        returns (bytes[] memory);
    function installModule(uint256 moduleType, address module, bytes calldata initData) external payable;
    function isModuleInstalled(uint256 moduleType, address module, bytes calldata additionalContext)
        external
        view
        returns (bool);
    function isValidSignature(bytes32 hash, bytes calldata data) external view returns (bytes4);
    function rootValidator() external view returns (bytes21);
    function accountId() external pure returns (string memory);
}

interface IKernelFactory {
    function getAddress(bytes calldata data, bytes32 salt) external view returns (address);
}

interface IFactoryStaker {
    function deployWithFactory(address factory, bytes calldata createData, bytes32 salt) external returns (address);
    function approved(address factory) external view returns (bool);
}

interface IWeightedValidator {
    function renew(bytes calldata data) external;
    function isInitialized(address account) external view returns (bool);
    function weightedStorage(address account)
        external
        view
        returns (uint24 totalWeight, uint24 threshold, uint32 guardianLength);
    function guardian(uint256 index, address account)
        external
        view
        returns (bytes1 guardianType, uint24 weight, bytes memory encodedPublicKey);
}

interface IERC20Min {
    function balanceOf(address owner) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}
