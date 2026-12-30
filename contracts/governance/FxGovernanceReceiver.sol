// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

/**
 * @title FxGovernanceReceiver
 * @author Zenland
 * @notice Owner of Zenland's contracts on Polygon PoS. Runs the calls the DAO's timelock on Ethereum sends through
 *         Polygon's FxPortal (`FxRoot.sendMessageToChild` → Bor's StateReceiver → `FxChild` → here).
 *         Full specification: docs/v2-spec.md; each rule below has a test in test/solidity/FxGovernanceReceiver.t.sol.
 * @dev Rules:
 *      1. Only `FX_CHILD` may deliver, and only messages whose root sender is `ROOT_OWNER` (the timelock).
 *      2. A message is `abi.encode(Call[])`, run in order as this contract, all or none. A call to an address without
 *         code fails the batch (an EOA would silently "succeed").
 *      3. A failed batch does not revert the delivery: it is recorded (data hash + time) under its stateId.
 *      4. Anyone may `retry` a recorded failure with the same bytes within RETRY_WINDOW; success deletes the record.
 *      5. Only the receiver itself (i.e. a later DAO message) may `cancelFailed` a record. And once a message with a
 *         higher stateId has run, an older failed one can no longer be retried: it would undo the newer
 *         decision, and a DAO cancel can't arrive within the window. The DAO proposes it again instead.
 *      6. At most one execution per message: Bor delivers each stateId once; a record is deleted before its retry runs.
 *      7. No owner, no upgrade, no ETH. Replacing it = a DAO message moving each target's ownership.
 */
contract FxGovernanceReceiver {
    struct Call {
        address target;
        bytes data;
    }

    struct FailedMessage {
        bytes32 dataHash;
        uint64 failedAt;
    }

    /// @notice How long a failed message can be retried, as Arbitrum's retryable tickets.
    uint256 public constant RETRY_WINDOW = 7 days;

    /// @notice Polygon's FxChild (0x8397259c983751DAf40400790063935a11afa28a on mainnet).
    address public immutable FX_CHILD;
    /// @notice The DAO's timelock on Ethereum, set at deployment.
    address public immutable ROOT_OWNER;

    /// @notice Failed messages that can still be retried, by FxPortal stateId.
    mapping(uint256 stateId => FailedMessage) public failed;

    /// @notice Highest stateId whose batch has run (delivered or retried). Older failures can't be retried (rule 5).
    uint256 public lastExecutedStateId;

    event MessageExecuted(uint256 indexed stateId);
    event MessageFailed(uint256 indexed stateId, bytes32 dataHash, bytes reason);
    event MessageRetried(uint256 indexed stateId);
    event FailedMessageCancelled(uint256 indexed stateId);

    error Fx__ZeroAddress();
    error Fx__NotFxChild();
    error Fx__NotRootOwner();
    error Fx__NotSelf();
    error Fx__EmptyBatch();
    error Fx__NoCode(uint256 index, address target);
    error Fx__CallFailed(uint256 index, bytes reason);
    error Fx__NotFailed(uint256 stateId);
    error Fx__DataMismatch(uint256 stateId);
    error Fx__RetryWindowOver(uint256 stateId);
    error Fx__NewerMessageRan(uint256 stateId, uint256 lastExecutedStateId);

    constructor(address fxChild, address rootOwner) {
        if (fxChild == address(0) || rootOwner == address(0)) revert Fx__ZeroAddress();
        FX_CHILD = fxChild;
        ROOT_OWNER = rootOwner;
    }

    modifier onlySelf() {
        if (msg.sender != address(this)) revert Fx__NotSelf();
        _;
    }

    /// @notice Called by FxChild for each message the timelock sent (rules 1 and 3).
    function processMessageFromRoot(uint256 stateId, address rootMessageSender, bytes calldata data) external {
        if (msg.sender != FX_CHILD) revert Fx__NotFxChild();
        if (rootMessageSender != ROOT_OWNER) revert Fx__NotRootOwner();
        try this.executeBatch(data) {
            _ran(stateId);
            emit MessageExecuted(stateId);
        } catch (bytes memory reason) {
            bytes32 dataHash = keccak256(data);
            failed[stateId] = FailedMessage(dataHash, uint64(block.timestamp));
            emit MessageFailed(stateId, dataHash, reason);
        }
    }

    /// @notice Runs a recorded failed message again (rule 4). Reverts, keeping the record, if it fails again.
    function retry(uint256 stateId, bytes calldata data) external {
        FailedMessage memory f = failed[stateId];
        if (f.failedAt == 0) revert Fx__NotFailed(stateId);
        if (keccak256(data) != f.dataHash) revert Fx__DataMismatch(stateId);
        if (block.timestamp > f.failedAt + RETRY_WINDOW) revert Fx__RetryWindowOver(stateId);
        if (stateId < lastExecutedStateId) revert Fx__NewerMessageRan(stateId, lastExecutedStateId);
        delete failed[stateId]; // before running: a re-entrant retry of the same id finds nothing (rule 6)
        this.executeBatch(data);
        _ran(stateId);
        emit MessageRetried(stateId);
    }

    function _ran(uint256 stateId) private {
        if (stateId > lastExecutedStateId) lastExecutedStateId = stateId;
    }

    /// @notice Drops a recorded failure so it can never run (rule 5). Only inside a DAO message.
    function cancelFailed(uint256 stateId) external onlySelf {
        if (failed[stateId].failedAt == 0) revert Fx__NotFailed(stateId);
        delete failed[stateId];
        emit FailedMessageCancelled(stateId);
    }

    /// @notice The batch itself (rule 2). External only so a failure can be caught; callable only by this contract.
    function executeBatch(bytes calldata data) external onlySelf {
        Call[] memory calls = abi.decode(data, (Call[]));
        if (calls.length == 0) revert Fx__EmptyBatch();
        for (uint256 i; i < calls.length; ++i) {
            address target = calls[i].target;
            if (target.code.length == 0) revert Fx__NoCode(i, target);
            (bool ok, bytes memory ret) = target.call(calls[i].data);
            if (!ok) revert Fx__CallFailed(i, ret);
        }
    }
}
