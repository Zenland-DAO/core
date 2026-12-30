// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {FxGovernanceReceiver} from "../../contracts/governance/FxGovernanceReceiver.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";

/// Calls back into the receiver while a batch runs (rule 6).
contract ReentrantRetrier {
    FxGovernanceReceiver immutable receiver;
    bytes public message; // the very message this call is part of
    uint256 public reentryReverted;

    constructor(FxGovernanceReceiver r) {
        receiver = r;
    }

    function setMessage(bytes calldata m) external {
        message = m;
    }

    function poke(uint256 stateId) external {
        try receiver.retry(stateId, message) {} catch {
            reentryReverted++;
        }
    }
}

/// A target that fails until switched on, so a message can fail once and then be retried.
contract Switch {
    bool public on;
    uint256 public hits;

    function turnOn() external {
        on = true;
    }

    function hit() external {
        require(on, "switch off");
        hits++;
    }
}

/// Uses up all the gas it gets.
contract GasBurner {
    uint256 public n;

    function burn() external {
        while (true) n++;
    }
}

/**
 * @title FxGovernanceReceiverTest
 * @notice The receiver's rules, with a stand-in address for Polygon's FxChild. The real FxChild and StateReceiver path
 *         is covered by test/typescript/v2/CrossChainGovernanceFork.test.ts. The rule numbers in the test names are
 *         the ones listed in contracts/governance/FxGovernanceReceiver.sol; rule 8 is that a batch which runs out of
 *         Polygon's 5 M gas per message is still recorded as failed.
 */
contract FxGovernanceReceiverTest is Test {
    event MessageExecuted(uint256 indexed stateId);
    event MessageFailed(uint256 indexed stateId, bytes32 dataHash, bytes reason);
    event MessageRetried(uint256 indexed stateId);
    event FailedMessageCancelled(uint256 indexed stateId);

    address fxChild = makeAddr("fxChild");
    address timelock = makeAddr("timelock");
    address stranger = makeAddr("stranger");
    address newTreasury = makeAddr("newTreasury");

    FxGovernanceReceiver receiver;
    FeeManager feeManager;
    Switch sw;

    function setUp() public {
        receiver = new FxGovernanceReceiver(fxChild, timelock);
        feeManager = new FeeManager(address(receiver), makeAddr("treasury"));
        sw = new Switch();
    }

    // ── helpers ──

    function _calls1(address target, bytes memory data) internal pure returns (FxGovernanceReceiver.Call[] memory c) {
        c = new FxGovernanceReceiver.Call[](1);
        c[0] = FxGovernanceReceiver.Call(target, data);
    }

    function _deliver(uint256 stateId, bytes memory data) internal {
        vm.prank(fxChild);
        receiver.processMessageFromRoot(stateId, timelock, data);
    }

    function _failedAt(uint256 stateId) internal view returns (uint64 at) {
        (, at) = receiver.failed(stateId);
    }

    // ── constructor ──

    function test_constructor_refusesZeroAddresses() public {
        vm.expectRevert(FxGovernanceReceiver.Fx__ZeroAddress.selector);
        new FxGovernanceReceiver(address(0), timelock);
        vm.expectRevert(FxGovernanceReceiver.Fx__ZeroAddress.selector);
        new FxGovernanceReceiver(fxChild, address(0));
        assertEq(receiver.FX_CHILD(), fxChild);
        assertEq(receiver.ROOT_OWNER(), timelock);
    }

    // ── rule 1: who may deliver ──

    function test_rule1_onlyFxChild() public {
        bytes memory data = abi.encode(_calls1(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury))));
        vm.prank(stranger);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotFxChild.selector);
        receiver.processMessageFromRoot(1, timelock, data);
        // the timelock itself on Polygon is not FxChild either
        vm.prank(timelock);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotFxChild.selector);
        receiver.processMessageFromRoot(1, timelock, data);
    }

    function test_rule1_onlyRootOwner() public {
        bytes memory data = abi.encode(_calls1(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury))));
        vm.prank(fxChild);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotRootOwner.selector);
        receiver.processMessageFromRoot(1, stranger, data);
        assertEq(feeManager.treasury(), makeAddr("treasury"));
    }

    function testFuzz_rule1_anyOtherRootSenderRefused(address rootSender) public {
        vm.assume(rootSender != timelock);
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.turnOn, ())));
        vm.prank(fxChild);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotRootOwner.selector);
        receiver.processMessageFromRoot(7, rootSender, data);
    }

    function test_targetsRefuseEveryoneButTheReceiver() public {
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, timelock));
        feeManager.setTreasury(newTreasury);
    }

    // ── rule 2: atomic batch, in order, as the receiver ──

    function test_rule2_runsBatchInOrderAsReceiver() public {
        FxGovernanceReceiver.Call[] memory c = new FxGovernanceReceiver.Call[](3);
        c[0] = FxGovernanceReceiver.Call(address(sw), abi.encodeCall(Switch.turnOn, ()));
        c[1] = FxGovernanceReceiver.Call(address(sw), abi.encodeCall(Switch.hit, ())); // needs call 0 first
        c[2] = FxGovernanceReceiver.Call(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury)));
        vm.expectEmit(address(receiver));
        emit MessageExecuted(5);
        _deliver(5, abi.encode(c));
        assertEq(sw.hits(), 1);
        assertEq(feeManager.treasury(), newTreasury);
        assertEq(_failedAt(5), 0);
    }

    function test_rule2_oneRevertUndoesAll() public {
        FxGovernanceReceiver.Call[] memory c = new FxGovernanceReceiver.Call[](2);
        c[0] = FxGovernanceReceiver.Call(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury)));
        c[1] = FxGovernanceReceiver.Call(address(sw), abi.encodeCall(Switch.hit, ())); // switch is off
        _deliver(9, abi.encode(c));
        assertEq(feeManager.treasury(), makeAddr("treasury"), "first call undone");
        assertGt(_failedAt(9), 0);
    }

    function test_rule2_callToAddressWithoutCodeFails() public {
        bytes memory data = abi.encode(_calls1(stranger, abi.encodeCall(Switch.hit, ())));
        bytes memory reason = abi.encodeWithSelector(FxGovernanceReceiver.Fx__NoCode.selector, 0, stranger);
        vm.expectEmit(address(receiver));
        emit MessageFailed(3, keccak256(data), reason);
        _deliver(3, data);
    }

    function test_rule2_emptyBatchFails() public {
        bytes memory data = abi.encode(new FxGovernanceReceiver.Call[](0));
        _deliver(4, data);
        assertGt(_failedAt(4), 0);
    }

    function test_rule2_garbageDataFails() public {
        _deliver(4, hex"deadbeef");
        assertGt(_failedAt(4), 0);
    }

    function test_rule2_executeBatchOnlyFromSelf() public {
        bytes memory data = abi.encode(_calls1(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury))));
        vm.prank(stranger);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotSelf.selector);
        receiver.executeBatch(data);
        vm.prank(fxChild);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotSelf.selector);
        receiver.executeBatch(data);
    }

    // ── rule 3: a failed batch is recorded, the delivery doesn't revert ──

    function test_rule3_failureRecordedWithReason() public {
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        bytes memory inner = abi.encodeWithSignature("Error(string)", "switch off");
        bytes memory reason = abi.encodeWithSelector(FxGovernanceReceiver.Fx__CallFailed.selector, 0, inner);
        vm.warp(1_000_000);
        vm.expectEmit(address(receiver));
        emit MessageFailed(11, keccak256(data), reason);
        _deliver(11, data);
        (bytes32 h, uint64 at) = receiver.failed(11);
        assertEq(h, keccak256(data));
        assertEq(at, 1_000_000);
    }

    // ── rule 4: retry ──

    function test_rule4_anyoneRetriesWithinWindow() public {
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(12, data);
        sw.turnOn();
        skip(7 days);
        vm.expectEmit(address(receiver));
        emit MessageRetried(12);
        vm.prank(stranger);
        receiver.retry(12, data);
        assertEq(sw.hits(), 1);
        assertEq(_failedAt(12), 0, "record deleted");
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__NotFailed.selector, 12));
        receiver.retry(12, data);
        assertEq(sw.hits(), 1, "ran once");
    }

    function test_rule4_retryAfterWindowRefused() public {
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(13, data);
        sw.turnOn();
        skip(7 days + 1);
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__RetryWindowOver.selector, 13));
        receiver.retry(13, data);
    }

    function test_rule4_retryNeedsSameBytes() public {
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(14, data);
        bytes memory other = abi.encode(_calls1(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (stranger))));
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__DataMismatch.selector, 14));
        receiver.retry(14, other);
        assertEq(feeManager.treasury(), makeAddr("treasury"));
    }

    function test_rule4_retryOfUnknownOrSuccessfulMessageRefused() public {
        bytes memory data = abi.encode(_calls1(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury))));
        _deliver(15, data); // succeeds, nothing recorded
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__NotFailed.selector, 15));
        receiver.retry(15, data);
    }

    function test_rule4_failedRetryRevertsAndKeepsRecord() public {
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(16, data);
        (bytes32 h, uint64 at) = receiver.failed(16);
        vm.expectRevert(); // Fx__CallFailed(0, "switch off")
        receiver.retry(16, data);
        (bytes32 h2, uint64 at2) = receiver.failed(16);
        assertEq(h2, h);
        assertEq(at2, at);
    }

    // ── rule 5: cancel only by a DAO message ──

    function test_rule5_cancelOnlyFromSelf() public {
        bytes memory data = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(20, data);
        vm.prank(stranger);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotSelf.selector);
        receiver.cancelFailed(20);
        vm.prank(timelock);
        vm.expectRevert(FxGovernanceReceiver.Fx__NotSelf.selector);
        receiver.cancelFailed(20);
    }

    function test_rule5_daoMessageCancelsStaleFailure() public {
        bytes memory stale = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(21, stale);
        bytes memory cancel = abi.encode(_calls1(address(receiver), abi.encodeCall(FxGovernanceReceiver.cancelFailed, (21))));
        vm.expectEmit(address(receiver));
        emit FailedMessageCancelled(21);
        _deliver(22, cancel);
        sw.turnOn();
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__NotFailed.selector, 21));
        receiver.retry(21, stale);
        assertEq(sw.hits(), 0);
    }

    /// An older failed message retried after a newer one ran would undo the newer decision.
    function test_rule5_staleRetryAfterNewerMessageRefused() public {
        address treasuryOld = makeAddr("treasuryOld");
        FxGovernanceReceiver.Call[] memory older = new FxGovernanceReceiver.Call[](2);
        older[0] = FxGovernanceReceiver.Call(address(sw), abi.encodeCall(Switch.hit, ()));
        older[1] = FxGovernanceReceiver.Call(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (treasuryOld)));
        bytes memory stale = abi.encode(older);
        _deliver(30, stale);
        assertGt(_failedAt(30), 0);

        skip(1 days);
        _deliver(31, abi.encode(_calls1(address(feeManager), abi.encodeCall(FeeManager.setTreasury, (newTreasury)))));
        assertEq(receiver.lastExecutedStateId(), 31);

        sw.turnOn();
        skip(2 days);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__NewerMessageRan.selector, 30, 31));
        receiver.retry(30, stale);
        assertEq(feeManager.treasury(), newTreasury, "the newer decision stays");
        assertGt(_failedAt(30), 0, "record kept; the DAO may cancel it or propose again");
    }

    /// A newer message that only failed doesn't block an older retry; each successful run moves the mark.
    function test_rule5_newerFailureDoesNotBlockOlderRetry() public {
        bytes memory a = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        bytes memory b = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(40, a);
        _deliver(41, b); // same bytes, different stateId: both recorded
        assertEq(receiver.lastExecutedStateId(), 0);
        sw.turnOn();
        receiver.retry(40, a);
        assertEq(receiver.lastExecutedStateId(), 40);
        receiver.retry(41, b);
        assertEq(receiver.lastExecutedStateId(), 41);
        assertEq(sw.hits(), 2);
    }

    /// Retrying the newer of two failures first makes the older one stale.
    function test_rule5_retryOfNewerMakesOlderStale() public {
        bytes memory a = abi.encode(_calls1(address(sw), abi.encodeCall(Switch.hit, ())));
        _deliver(50, a);
        _deliver(51, a);
        sw.turnOn();
        receiver.retry(51, a);
        vm.expectRevert(abi.encodeWithSelector(FxGovernanceReceiver.Fx__NewerMessageRan.selector, 50, 51));
        receiver.retry(50, a);
        assertEq(sw.hits(), 1);
    }

    function test_rule5_cancelOfNothingFailsTheBatch() public {
        bytes memory cancel = abi.encode(_calls1(address(receiver), abi.encodeCall(FxGovernanceReceiver.cancelFailed, (99))));
        _deliver(23, cancel);
        assertGt(_failedAt(23), 0);
    }

    // ── rule 6: at most one execution ──

    function test_rule6_reentrantRetryFindsNothing() public {
        ReentrantRetrier r = new ReentrantRetrier(receiver);
        FxGovernanceReceiver.Call[] memory c = new FxGovernanceReceiver.Call[](2);
        c[0] = FxGovernanceReceiver.Call(address(sw), abi.encodeCall(Switch.hit, ()));
        // during the retry, the batch retries its own id again with its own bytes
        c[1] = FxGovernanceReceiver.Call(address(r), abi.encodeCall(ReentrantRetrier.poke, (30)));
        bytes memory data = abi.encode(c);
        r.setMessage(data);
        _deliver(30, data);
        sw.turnOn();
        receiver.retry(30, data);
        assertEq(sw.hits(), 1);
        assertEq(r.reentryReverted(), 1, "re-entrant retry found no record");
        assertEq(_failedAt(30), 0);
    }

    // ── rule 8: a batch that runs out of Bor's 5 M gas is still recorded ──

    function test_rule8_outOfGasBatchRecordedWithin5M() public {
        GasBurner burner = new GasBurner();
        bytes memory data = abi.encode(_calls1(address(burner), abi.encodeCall(GasBurner.burn, ())));
        vm.prank(fxChild);
        receiver.processMessageFromRoot{gas: 5_000_000}(50, timelock, data);
        assertGt(_failedAt(50), 0);
    }

    // ── rule 7: nothing else ──

    function test_rule7_noEth() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok, ) = address(receiver).call{value: 1}("");
        assertFalse(ok);
    }

    // ── ownership can move to a new receiver by a DAO message ──

    function test_daoMessageMovesOwnership() public {
        FxGovernanceReceiver next = new FxGovernanceReceiver(fxChild, timelock);
        bytes memory data = abi.encode(_calls1(address(feeManager), abi.encodeCall(Ownable.transferOwnership, (address(next)))));
        _deliver(40, data);
        assertEq(feeManager.owner(), address(next));
    }
}
