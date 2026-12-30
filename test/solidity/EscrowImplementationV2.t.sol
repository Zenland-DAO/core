// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";

import {EscrowImplementationV2} from "../../contracts/escrow/EscrowImplementationV2.sol";
import {EscrowTypesV2} from "../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../../contracts/libraries/EscrowErrors.sol";
import {EscrowErrorsV2} from "../../contracts/libraries/EscrowErrorsV2.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/**
 * @title EscrowImplementationV2Test
 * @notice Escrow v2 on its own (rules: docs/v2-spec.md). This test contract
 *         plays the factory: it clones, funds and initializes. The factory's own checks are in EscrowFactoryV2.t.sol.
 *         After every money-moving call `_checkHeldMoney` asserts that the escrow holds what it owes.
 */
contract EscrowImplementationV2Test is Test {
    bytes32 constant ROLE_OFFER = keccak256("zenland.v2.offer");
    bytes32 constant ROLE_ORDER = keccak256("zenland.v2.order");

    EscrowImplementationV2 impl;
    MockERC20 usdc;

    address buyer = makeAddr("buyer");
    address seller = makeAddr("seller");
    address agent = makeAddr("agent");
    address treasury = makeAddr("treasury");
    address stranger = makeAddr("stranger");

    uint256 constant AMOUNT = 1_000e6;
    uint256 constant PROTOCOL_FEE = 10e6;
    uint256 constant ASSIGN_FEE = 20e6;
    uint256 constant DISPUTE_FEE_BPS = 500; // 5 %
    uint256 constant PROTECTION = 3 days;
    uint256 constant AGENT_TIME = 7 days;
    uint256 constant ACCEPT_TIME = 7 days;

    uint256 saltCounter;

    function setUp() public {
        impl = new EscrowImplementationV2();
        usdc = new MockERC20("USD Coin", "USDC", 6);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _params(bytes32 role, address s, uint256 heldP, uint256 heldA)
        internal
        view
        returns (EscrowTypesV2.EscrowInitParams memory p)
    {
        p.role = role;
        p.buyer = buyer;
        p.seller = s;
        p.agent = agent;
        p.token = address(usdc);
        p.amount = AMOUNT;
        p.buyerProtectionTime = PROTECTION;
        p.termsHash = keccak256("terms");
        p.agentDisputeFeeBps = DISPUTE_FEE_BPS;
        p.agentResponseTime = AGENT_TIME;
        p.sellerAcceptTime = ACCEPT_TIME;
        p.treasury = treasury;
        p.heldProtocolFee = heldP;
        p.heldAssignmentFee = heldA;
    }

    function _make(EscrowTypesV2.EscrowInitParams memory p) internal returns (EscrowImplementationV2 e) {
        e = EscrowImplementationV2(Clones.cloneDeterministic(address(impl), bytes32(++saltCounter)));
        usdc.mint(address(e), p.amount + p.heldProtocolFee + p.heldAssignmentFee);
        e.initialize(p);
    }

    function _offer() internal returns (EscrowImplementationV2) {
        return _make(_params(ROLE_OFFER, seller, 0, 0));
    }

    function _openOrder() internal returns (EscrowImplementationV2) {
        return _make(_params(ROLE_ORDER, address(0), PROTOCOL_FEE, ASSIGN_FEE));
    }

    function _namedOrder() internal returns (EscrowImplementationV2) {
        return _make(_params(ROLE_ORDER, seller, PROTOCOL_FEE, ASSIGN_FEE));
    }

    function _state(EscrowImplementationV2 e) internal view returns (uint8) {
        return uint8(e.state());
    }

    /// @dev A non-terminal escrow always holds amount + held fees; a terminal one holds nothing.
    function _checkHeldMoney(EscrowImplementationV2 e) internal view {
        uint8 s = _state(e);
        bool terminal = s == 3 || s == 6 || s == 7 || s == 8;
        uint256 bal = usdc.balanceOf(address(e));
        if (terminal) {
            assertEq(bal, 0, "terminal escrow keeps money");
            assertEq(e.heldProtocolFee() + e.heldAssignmentFee(), 0, "terminal escrow keeps held fees");
        } else {
            assertGe(bal, e.amount() + e.heldProtocolFee() + e.heldAssignmentFee(), "escrow holds less than it owes");
        }
    }

    function _toDisputed(EscrowImplementationV2 e) internal {
        vm.prank(buyer);
        e.openDispute();
    }

    function _toAgentInvited(EscrowImplementationV2 e) internal {
        _toDisputed(e);
        vm.prank(seller);
        e.inviteAgent();
    }

    // ───────────────────────────── initialize ─────────────────────────────

    function test_apiVersion() public view {
        assertEq(impl.escrowApiVersion(), 2);
    }

    function test_implementationCannotBeInitialised() public {
        EscrowTypesV2.EscrowInitParams memory p = _params(ROLE_OFFER, seller, 0, 0);
        vm.expectRevert();
        impl.initialize(p);
    }

    function test_cloneInitialisesOnce() public {
        EscrowImplementationV2 e = _offer();
        EscrowTypesV2.EscrowInitParams memory p = _params(ROLE_OFFER, seller, 0, 0);
        vm.expectRevert();
        e.initialize(p);
    }

    function test_offerStartsActive() public {
        EscrowImplementationV2 e = _offer();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.ACTIVE));
        assertEq(e.sellerAcceptDeadline(), 0);
        assertEq(e.factory(), address(this));
        assertEq(e.role(), ROLE_OFFER);
        _checkHeldMoney(e);
    }

    function test_openOrderStartsOpen() public {
        EscrowImplementationV2 e = _openOrder();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.OPEN));
        assertEq(e.seller(), address(0));
        assertEq(e.sellerAcceptDeadline(), 0);
        _checkHeldMoney(e);
    }

    function test_namedOrderStartsPendingWithDeadline() public {
        EscrowImplementationV2 e = _namedOrder();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.PENDING));
        assertEq(e.sellerAcceptDeadline(), block.timestamp + ACCEPT_TIME);
        _checkHeldMoney(e);
    }

    function test_initRevertsWhenUnderfunded() public {
        EscrowTypesV2.EscrowInitParams memory p = _params(ROLE_ORDER, address(0), PROTOCOL_FEE, ASSIGN_FEE);
        EscrowImplementationV2 e = EscrowImplementationV2(Clones.clone(address(impl)));
        uint256 needed = AMOUNT + PROTOCOL_FEE + ASSIGN_FEE;
        usdc.mint(address(e), needed - 1);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Escrow__BalanceTooLow.selector, needed - 1, needed));
        e.initialize(p);
    }

    function test_initRejectsBadParams() public {
        EscrowTypesV2.EscrowInitParams memory p;

        p = _params(keccak256("other"), seller, 0, 0);
        _expectInitRevert(p, abi.encodeWithSelector(EscrowErrorsV2.Escrow__BadInitParams.selector));

        p = _params(ROLE_OFFER, seller, PROTOCOL_FEE, 0); // offers hold no fees
        _expectInitRevert(p, abi.encodeWithSelector(EscrowErrorsV2.Escrow__BadInitParams.selector));

        p = _params(ROLE_OFFER, address(0), 0, 0); // offers always have a seller
        _expectInitRevert(p, abi.encodeWithSelector(EscrowErrorsV2.Escrow__BadInitParams.selector));

        p = _params(ROLE_ORDER, seller, 0, ASSIGN_FEE);
        p.agent = address(0); // assignment fee with nobody to pay it to
        _expectInitRevert(p, abi.encodeWithSelector(EscrowErrorsV2.Escrow__BadInitParams.selector));

        p = _params(ROLE_ORDER, seller, PROTOCOL_FEE, 0);
        p.treasury = address(0);
        _expectInitRevert(p, abi.encodeWithSelector(EscrowErrorsV2.Escrow__BadInitParams.selector));

        p = _params(ROLE_OFFER, seller, 0, 0);
        p.agentDisputeFeeBps = 1001;
        _expectInitRevert(p, abi.encodeWithSelector(EscrowErrors.Escrow__InvalidAgentFee.selector, 1001));
    }

    function _expectInitRevert(EscrowTypesV2.EscrowInitParams memory p, bytes memory err) internal {
        EscrowImplementationV2 e = EscrowImplementationV2(Clones.clone(address(impl)));
        usdc.mint(address(e), p.amount + p.heldProtocolFee + p.heldAssignmentFee);
        vm.expectRevert(err);
        e.initialize(p);
    }

    // ───────────────────────────── named-seller order (PENDING) ─────────────────────────────

    function test_pending_acceptPaysHeldFeesOnce() public {
        EscrowImplementationV2 e = _namedOrder();
        vm.prank(seller);
        e.accept();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.ACTIVE));
        assertEq(usdc.balanceOf(treasury), PROTOCOL_FEE);
        assertEq(usdc.balanceOf(agent), ASSIGN_FEE);
        assertEq(usdc.balanceOf(address(e)), AMOUNT);
        assertEq(e.heldProtocolFee(), 0);
        assertEq(e.heldAssignmentFee(), 0);
        _checkHeldMoney(e);

        // Pay out the deal: nothing more reaches treasury or agent.
        vm.prank(buyer);
        e.release();
        assertEq(usdc.balanceOf(treasury), PROTOCOL_FEE);
        assertEq(usdc.balanceOf(agent), ASSIGN_FEE);
        assertEq(usdc.balanceOf(seller), AMOUNT);
        _checkHeldMoney(e);
    }

    function test_pending_onlySellerAccepts() public {
        EscrowImplementationV2 e = _namedOrder();
        vm.prank(stranger);
        vm.expectRevert(EscrowErrors.Escrow__NotSeller.selector);
        e.accept();
    }

    function test_pending_declineRefundsEverything() public {
        EscrowImplementationV2 e = _namedOrder();
        vm.prank(seller);
        e.decline();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.REFUNDED));
        assertEq(usdc.balanceOf(buyer), AMOUNT + PROTOCOL_FEE + ASSIGN_FEE);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(usdc.balanceOf(agent), 0);
        _checkHeldMoney(e);
    }

    function test_pending_cancelExpiredBothSidesOfDeadline() public {
        EscrowImplementationV2 e = _namedOrder();
        uint256 deadline = e.sellerAcceptDeadline();
        vm.warp(deadline - 1);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrors.Escrow__AcceptanceWindowActive.selector, deadline - 1, deadline)
        );
        e.cancelExpired();

        vm.warp(deadline);
        vm.prank(buyer);
        e.cancelExpired();
        assertEq(usdc.balanceOf(buyer), AMOUNT + PROTOCOL_FEE + ASSIGN_FEE);
        _checkHeldMoney(e);
    }

    function test_pending_noWindowMeansNoExpiry() public {
        EscrowTypesV2.EscrowInitParams memory p = _params(ROLE_ORDER, seller, PROTOCOL_FEE, 0);
        p.sellerAcceptTime = 0;
        EscrowImplementationV2 e = _make(p);
        assertEq(e.sellerAcceptDeadline(), 0);
        vm.warp(block.timestamp + 3650 days);
        vm.prank(buyer);
        vm.expectRevert();
        e.cancelExpired();
    }

    function test_pending_fundsCannotMoveBeforeAccept() public {
        EscrowImplementationV2 e = _namedOrder();
        vm.startPrank(buyer);
        vm.expectRevert();
        e.release();
        vm.expectRevert();
        e.openDispute();
        vm.expectRevert();
        e.proposeSplit(5000, 5000);
        vm.stopPrank();
        vm.prank(seller);
        vm.expectRevert();
        e.sellerRefund();
        vm.prank(seller);
        vm.expectRevert();
        e.confirmFulfillment();
    }

    // ───────────────────────────── open order (OPEN) ─────────────────────────────

    function test_open_applyWithdrawAssign() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(seller);
        e.applyToOrder("I can do it in 3 days");
        assertTrue(e.applied(seller));
        vm.prank(stranger);
        e.applyToOrder("");
        vm.prank(stranger);
        e.withdrawApplication();
        assertFalse(e.applied(stranger));

        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Escrow__NotApplied.selector, stranger));
        e.assignSeller(stranger);

        vm.prank(buyer);
        e.assignSeller(seller);
        assertEq(e.seller(), seller);
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.ACTIVE));
        assertEq(usdc.balanceOf(treasury), PROTOCOL_FEE);
        assertEq(usdc.balanceOf(agent), ASSIGN_FEE);
        _checkHeldMoney(e);

        // OPEN-only calls are closed now
        vm.prank(stranger);
        vm.expectRevert();
        e.applyToOrder("late");
        vm.prank(buyer);
        vm.expectRevert();
        e.cancelOrder();
    }

    function test_open_assignWithoutApplyingReverts() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Escrow__NotApplied.selector, seller));
        e.assignSeller(seller);
    }

    function test_open_buyerAndAgentCannotApply() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(buyer);
        vm.expectRevert(EscrowErrorsV2.Escrow__CannotApply.selector);
        e.applyToOrder("");
        vm.prank(agent);
        vm.expectRevert(EscrowErrorsV2.Escrow__CannotApply.selector);
        e.applyToOrder("");
    }

    function test_open_noteLimit280Bytes() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(seller);
        e.applyToOrder(string(new bytes(280)));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Escrow__NoteTooLong.selector, 281));
        e.applyToOrder(string(new bytes(281)));
    }

    function test_open_withdrawWithoutApplyingReverts() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Escrow__NotApplied.selector, seller));
        e.withdrawApplication();
    }

    function test_open_onlyBuyerAssignsOrCancels() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(seller);
        e.applyToOrder("");
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__NotBuyer.selector);
        e.assignSeller(seller);
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__NotBuyer.selector);
        e.cancelOrder();
    }

    function test_open_cancelRefundsEverything() public {
        EscrowImplementationV2 e = _openOrder();
        vm.prank(seller);
        e.applyToOrder("");
        vm.warp(block.timestamp + 400 days); // no expiry for open orders: cancel works any time
        vm.prank(buyer);
        e.cancelOrder();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.REFUNDED));
        assertEq(usdc.balanceOf(buyer), AMOUNT + PROTOCOL_FEE + ASSIGN_FEE);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(usdc.balanceOf(agent), 0);
        _checkHeldMoney(e);
    }

    function test_open_nobodyCanActAsSeller() public {
        EscrowImplementationV2 e = _openOrder();
        // seller is 0 while OPEN; no caller can pass onlySeller
        vm.prank(address(0xdead));
        vm.expectRevert(EscrowErrors.Escrow__NotSeller.selector);
        e.accept();
        vm.prank(buyer);
        vm.expectRevert();
        e.release();
    }

    // ───────────────────────────── release / sellerClaim ─────────────────────────────

    function test_release_buyerOnly() public {
        EscrowImplementationV2 e = _offer();
        vm.prank(seller);
        e.confirmFulfillment();
        vm.warp(block.timestamp + PROTECTION + 1);
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__NotBuyer.selector);
        e.release();
        vm.prank(buyer);
        e.release();
        assertEq(usdc.balanceOf(seller), AMOUNT);
        _checkHeldMoney(e);
    }

    function test_sellerClaim_protectionBoundary() public {
        EscrowImplementationV2 e = _offer();
        vm.prank(seller);
        e.confirmFulfillment();
        uint256 ends = block.timestamp + PROTECTION;

        vm.warp(ends - 1);
        vm.prank(seller);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Escrow__ProtectionPeriodActive.selector, ends - 1, ends));
        e.sellerClaim();

        vm.warp(ends);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Escrow__NotSeller.selector);
        e.sellerClaim();

        vm.prank(seller);
        e.sellerClaim();
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.RELEASED));
        assertEq(usdc.balanceOf(seller), AMOUNT);
        _checkHeldMoney(e);
    }

    function test_sellerClaim_onlyFromFulfilled() public {
        EscrowImplementationV2 e = _offer();
        vm.warp(block.timestamp + 365 days);
        vm.prank(seller);
        vm.expectRevert();
        e.sellerClaim(); // ACTIVE
        vm.prank(seller);
        e.confirmFulfillment();
        _toDisputed(e);
        vm.warp(block.timestamp + 365 days);
        vm.prank(seller);
        vm.expectRevert();
        e.sellerClaim(); // DISPUTED
    }

    function test_sellerRefund() public {
        EscrowImplementationV2 e = _offer();
        _toAgentInvited(e);
        vm.prank(seller);
        e.sellerRefund();
        assertEq(usdc.balanceOf(buyer), AMOUNT);
        _checkHeldMoney(e);
    }

    // ───────────────────────────── agents ─────────────────────────────

    function test_agentDeadline_bothSides() public {
        EscrowImplementationV2 e = _offer();
        _toAgentInvited(e);
        uint256 deadline = e.agentInvitedAt() + AGENT_TIME;

        vm.warp(deadline - 1);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrors.Escrow__AgentTimeoutNotReached.selector, deadline - 1, deadline)
        );
        e.claimAgentTimeout();

        uint256 snap = vm.snapshotState();
        vm.prank(agent);
        e.agentResolve(10000, 0); // last second: allowed
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.AGENT_RESOLVED));
        vm.revertToState(snap);

        vm.warp(deadline);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrorsV2.Escrow__AgentDeadlinePassed.selector, deadline, deadline));
        e.agentResolve(10000, 0);

        vm.prank(buyer);
        e.claimAgentTimeout();
        assertEq(e.agent(), address(0));
        assertEq(_state(e), uint8(EscrowTypesV2.EscrowState.DISPUTED));

        // locked: no agent to invite, split still works
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Escrow__NoAgentAssigned.selector);
        e.inviteAgent();
        vm.prank(buyer);
        e.proposeSplit(6000, 4000);
        vm.prank(seller);
        e.approveSplit(6000, 4000);
        assertEq(usdc.balanceOf(buyer), 600e6);
        assertEq(usdc.balanceOf(seller), 400e6);
        _checkHeldMoney(e);
    }

    function test_agentResolve_feeFromTerms() public {
        EscrowImplementationV2 e = _offer();
        _toAgentInvited(e);
        vm.prank(agent);
        e.agentResolve(2500, 7500);
        uint256 fee = (AMOUNT * DISPUTE_FEE_BPS) / 10000; // 50 USDC
        uint256 rest = AMOUNT - fee;
        assertEq(usdc.balanceOf(agent), fee);
        assertEq(usdc.balanceOf(buyer), (rest * 2500) / 10000);
        assertEq(usdc.balanceOf(seller), rest - (rest * 2500) / 10000);
        _checkHeldMoney(e);
    }

    function test_agentResolve_onlyAgentAndValidBps() public {
        EscrowImplementationV2 e = _offer();
        _toAgentInvited(e);
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Escrow__NotAgent.selector);
        e.agentResolve(10000, 0);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Escrow__InvalidSplitPercentages.selector, 5000, 4000));
        e.agentResolve(5000, 4000);
    }

    function test_noAgent_cannotInvite() public {
        EscrowTypesV2.EscrowInitParams memory p = _params(ROLE_OFFER, seller, 0, 0);
        p.agent = address(0);
        p.agentDisputeFeeBps = 0;
        EscrowImplementationV2 e = _make(p);
        _toDisputed(e);
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__NoAgentAssigned.selector);
        e.inviteAgent();
    }

    function test_inviteAgentClearsSplitProposal() public {
        EscrowImplementationV2 e = _offer();
        _toDisputed(e);
        vm.prank(buyer);
        e.proposeSplit(5000, 5000);
        vm.prank(seller);
        e.inviteAgent();
        assertEq(e.splitProposer(), address(0));
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__NoSplitProposal.selector);
        e.approveSplit(5000, 5000);
    }

    // ───────────────────────────── split ─────────────────────────────

    function test_split_frontRunGuardAndOwnApproval() public {
        EscrowImplementationV2 e = _offer();
        vm.prank(seller);
        e.proposeSplit(3000, 7000);
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__CannotApproveOwnProposal.selector);
        e.approveSplit(3000, 7000);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Escrow__SplitProposalChanged.selector, 5000, 3000));
        e.approveSplit(5000, 5000);
        vm.prank(buyer);
        e.approveSplit(3000, 7000);
        assertEq(usdc.balanceOf(buyer), 300e6);
        assertEq(usdc.balanceOf(seller), 700e6);
        _checkHeldMoney(e);
    }

    function test_terminal_blocksEverything() public {
        EscrowImplementationV2 e = _offer();
        vm.prank(buyer);
        e.release();
        vm.prank(seller);
        vm.expectRevert(EscrowErrors.Escrow__AlreadyFinalized.selector);
        e.sellerRefund();
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Escrow__AlreadyFinalized.selector);
        e.release();
        vm.prank(buyer);
        vm.expectRevert(EscrowErrors.Escrow__AlreadyFinalized.selector);
        e.proposeSplit(5000, 5000);
    }

    // ───────────────────────────── money conservation (fuzz) ─────────────────────────────

    /**
     * @notice Every unit the escrow ever holds ends with exactly buyer + seller + agent + treasury, once.
     * @dev `path` picks one of the ways a deal can end; amounts, fees and split points are fuzzed.
     */
    function testFuzz_moneyEndsWithThePartiesExactlyOnce(
        uint256 amount,
        uint256 heldP,
        uint256 heldA,
        uint256 disputeBps,
        uint256 splitBps,
        uint8 path
    ) public {
        amount = bound(amount, 1, 1e30);
        heldP = bound(heldP, 0, 1e28);
        heldA = bound(heldA, 0, 1e28);
        disputeBps = bound(disputeBps, 0, 1000);
        splitBps = bound(splitBps, 0, 10000);
        path = uint8(bound(path, 0, 11));

        bool isOrder = path >= 4;
        bool open = path >= 8;
        EscrowTypesV2.EscrowInitParams memory p =
            _params(isOrder ? ROLE_ORDER : ROLE_OFFER, open ? address(0) : seller, isOrder ? heldP : 0, isOrder ? heldA : 0);
        p.amount = amount;
        p.agentDisputeFeeBps = disputeBps;
        EscrowImplementationV2 e = _make(p);
        uint256 total = usdc.balanceOf(address(e));

        if (path == 0) {
            vm.prank(buyer);
            e.release();
        } else if (path == 1) {
            _toAgentInvited(e);
            vm.prank(agent);
            e.agentResolve(splitBps, 10000 - splitBps);
        } else if (path == 2) {
            vm.prank(seller);
            e.proposeSplit(splitBps, 10000 - splitBps);
            vm.prank(buyer);
            e.approveSplit(splitBps, 10000 - splitBps);
        } else if (path == 3) {
            vm.prank(seller);
            e.confirmFulfillment();
            vm.warp(block.timestamp + PROTECTION);
            vm.prank(seller);
            e.sellerClaim();
        } else if (path == 4) {
            vm.prank(seller);
            e.decline();
        } else if (path == 5) {
            vm.warp(block.timestamp + ACCEPT_TIME);
            vm.prank(buyer);
            e.cancelExpired();
        } else if (path == 6) {
            vm.prank(seller);
            e.accept();
            _toAgentInvited(e);
            vm.prank(agent);
            e.agentResolve(splitBps, 10000 - splitBps);
        } else if (path == 7) {
            vm.prank(seller);
            e.accept();
            vm.prank(seller);
            e.sellerRefund();
        } else if (path == 8) {
            vm.prank(buyer);
            e.cancelOrder();
        } else {
            vm.prank(seller);
            e.applyToOrder("");
            vm.prank(buyer);
            e.assignSeller(seller);
            if (path == 9) {
                vm.prank(buyer);
                e.release();
            } else if (path == 10) {
                _toAgentInvited(e);
                vm.warp(block.timestamp + AGENT_TIME);
                vm.prank(seller);
                e.claimAgentTimeout();
                vm.prank(buyer);
                e.proposeSplit(splitBps, 10000 - splitBps);
                vm.prank(seller);
                e.approveSplit(splitBps, 10000 - splitBps);
            } else {
                vm.prank(seller);
                e.sellerRefund();
            }
        }

        uint256 out = usdc.balanceOf(buyer) + usdc.balanceOf(seller) + usdc.balanceOf(agent) + usdc.balanceOf(treasury);
        assertEq(out, total, "money created or lost");
        assertEq(usdc.balanceOf(address(e)), 0, "money left in escrow");
        _checkHeldMoney(e);
    }
}
