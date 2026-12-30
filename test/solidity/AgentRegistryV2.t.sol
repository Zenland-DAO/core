// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {AgentRegistryV2} from "../../contracts/core/AgentRegistryV2.sol";
import {IAgentRegistryV2} from "../../contracts/interfaces/IAgentRegistryV2.sol";
import {IAgentRegistry} from "../../contracts/interfaces/IAgentRegistry.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {MockDAOToken} from "../../contracts/mocks/MockDAOToken.sol";
import {MockFeeOnTransferERC20} from "../../contracts/mocks/MockFeeOnTransferERC20.sol";
import {EscrowTypes} from "../../contracts/libraries/EscrowTypes.sol";
import {EscrowErrors} from "../../contracts/libraries/EscrowErrors.sol";
import {EscrowEvents} from "../../contracts/libraries/EscrowEvents.sol";

/**
 * @title AgentRegistryV2Test
 * @notice docs/v2-spec.md §14: register, stake, requestUnstake → cooldown → withdraw, slash and freeze by the owner
 *         (the timelock in production), parameters and their bounds, and the money invariant (§14.2 rule 5):
 *         for each token, the registry's balance == the sum of the recorded stakes. `_checkBalances` runs after
 *         every money-moving call.
 */
contract AgentRegistryV2Test is Test {
    AgentRegistryV2 registry;
    FeeManager feeManager;
    MockERC20 usdc;
    MockERC20 dai; // 18 decimals
    MockDAOToken zen;

    address timelock = makeAddr("timelock");
    address treasury = makeAddr("treasury");
    address agent = makeAddr("agent");
    address agent2 = makeAddr("agent2");
    address stranger = makeAddr("stranger");

    uint256 constant USDC_STAKE = 1_000e6;
    uint256 constant ZEN_STAKE = 1_000 ether;
    uint256 constant ASSIGN_BPS = 200;
    uint256 constant DISPUTE_BPS = 300;

    address[] tracked; // agents whose stakes _checkBalances adds up

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        dai = new MockERC20("Dai", "DAI", 18);
        zen = new MockDAOToken("Zenland DAO", "ZEN");

        vm.startPrank(timelock);
        feeManager = new FeeManager(timelock, treasury);
        feeManager.addWhitelistedToken(address(usdc), 10e6, 100, 5e5, 50e6);
        feeManager.addWhitelistedToken(address(dai), 10 ether, 100, 0.5 ether, 50 ether);
        registry = new AgentRegistryV2(timelock, address(zen), address(feeManager));
        vm.stopPrank();

        _fund(agent);
        _fund(agent2);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _fund(address who) internal {
        usdc.mint(who, 100 * USDC_STAKE);
        dai.mint(who, 100_000 ether);
        zen.mint(who, 100 * ZEN_STAKE);
        vm.startPrank(who);
        usdc.approve(address(registry), type(uint256).max);
        dai.approve(address(registry), type(uint256).max);
        zen.approve(address(registry), type(uint256).max);
        vm.stopPrank();
    }

    function _register(address who) internal {
        vm.prank(who);
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, ASSIGN_BPS, DISPUTE_BPS, "Fast and fair", "@agent");
        _track(who);
    }

    function _track(address who) internal {
        for (uint256 i; i < tracked.length; i++) if (tracked[i] == who) return;
        tracked.push(who);
    }

    function _info(address who) internal view returns (IAgentRegistryV2.AgentInfoV2 memory) {
        return registry.getAgentInfo(who);
    }

    /// @dev §14.2 rule 5: balance of each token == sum of recorded stakes.
    function _checkBalances() internal view {
        uint256 sumUsdc;
        uint256 sumDai;
        uint256 sumZen;
        for (uint256 i; i < tracked.length; i++) {
            IAgentRegistryV2.AgentInfoV2 memory a = registry.getAgentInfo(tracked[i]);
            if (a.stablecoinToken == address(usdc)) sumUsdc += a.stablecoinStake;
            if (a.stablecoinToken == address(dai)) sumDai += a.stablecoinStake;
            sumZen += a.daoTokenStake;
        }
        assertEq(usdc.balanceOf(address(registry)), sumUsdc, "usdc balance == stakes");
        assertEq(dai.balanceOf(address(registry)), sumDai, "dai balance == stakes");
        assertEq(zen.balanceOf(address(registry)), sumZen, "zen balance == stakes");
    }

    function _signPermit(address token, uint256 pk, address spender, uint256 value)
        internal
        view
        returns (EscrowTypes.PermitParams memory p)
    {
        address holder = vm.addr(pk);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                holder,
                spender,
                value,
                MockERC20(token).nonces(holder),
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", MockERC20(token).DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        p = EscrowTypes.PermitParams({deadline: deadline, v: v, r: r, s: s});
    }

    // ───────────────────────────── constructor and owner ─────────────────────────────

    function test_constructor_defaultsAndOwnerIsTimelock() public view {
        assertEq(registry.owner(), timelock);
        assertEq(registry.daoToken(), address(zen));
        assertEq(registry.feeManager(), address(feeManager));
        (uint256 minS, uint256 minD, uint256 maxA, uint256 maxD, uint256 mav, uint256 cooldown) = registry.getParameters();
        assertEq(minS, 1 ether);
        assertEq(minD, 100 ether);
        assertEq(maxA, 1000);
        assertEq(maxD, 1000);
        assertEq(mav, 20);
        assertEq(cooldown, 30 days);
    }

    function test_constructor_refusesZeroAddresses() public {
        vm.expectRevert(EscrowErrors.Agent__DaoTokenIsZeroAddress.selector);
        new AgentRegistryV2(timelock, address(0), address(feeManager));
        vm.expectRevert(EscrowErrors.Agent__FeeManagerIsZeroAddress.selector);
        new AgentRegistryV2(timelock, address(zen), address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new AgentRegistryV2(address(0), address(zen), address(feeManager));
    }

    function test_owner_cannotRenounce_andTransferIsTwoStep() public {
        vm.prank(timelock);
        vm.expectRevert(IAgentRegistryV2.Registry__RenounceDisabled.selector);
        registry.renounceOwnership();

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        registry.renounceOwnership();

        address newOwner = makeAddr("newOwner");
        vm.prank(timelock);
        registry.transferOwnership(newOwner);
        assertEq(registry.owner(), timelock, "still the timelock until accepted");
        vm.prank(newOwner);
        registry.acceptOwnership();
        assertEq(registry.owner(), newOwner);
    }

    function test_everyAdminFunctionIsOwnerOnly() public {
        _register(agent);
        bytes memory unauthorized = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger);
        vm.startPrank(stranger);
        vm.expectRevert(unauthorized);
        registry.slash(agent, 1, 0, stranger, "");
        vm.expectRevert(unauthorized);
        registry.setFrozen(agent, true, "");
        vm.expectRevert(unauthorized);
        registry.setMinStablecoinStake(0);
        vm.expectRevert(unauthorized);
        registry.setMinDaoTokenStake(0);
        vm.expectRevert(unauthorized);
        registry.setMaxAssignmentFeeBps(0);
        vm.expectRevert(unauthorized);
        registry.setMaxDisputeFeeBps(0);
        vm.expectRevert(unauthorized);
        registry.setMavMultiplier(1);
        vm.expectRevert(unauthorized);
        registry.setUnstakeCooldown(30 days);
        vm.expectRevert(unauthorized);
        registry.setFeeManager(stranger);
        vm.expectRevert(unauthorized);
        registry.transferOwnership(stranger);
        vm.stopPrank();
        // the agent themself can't either
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, agent));
        registry.setFrozen(agent, false, "");
    }

    /// @dev §14.1: the agents site reuses today's calls, so the shared functions keep v1's selectors.
    function test_sharedFunctionsKeepV1Selectors() public pure {
        bytes4[2][20] memory pairs = [
            [IAgentRegistryV2.registerAgent.selector, IAgentRegistry.registerAgent.selector],
            [IAgentRegistryV2.registerAgentWithPermit.selector, IAgentRegistry.registerAgentWithPermit.selector],
            [IAgentRegistryV2.increaseStablecoinStake.selector, IAgentRegistry.increaseStablecoinStake.selector],
            [
                IAgentRegistryV2.increaseStablecoinStakeWithPermit.selector,
                IAgentRegistry.increaseStablecoinStakeWithPermit.selector
            ],
            [IAgentRegistryV2.increaseDaoTokenStake.selector, IAgentRegistry.increaseDaoTokenStake.selector],
            [
                IAgentRegistryV2.increaseDaoTokenStakeWithPermit.selector,
                IAgentRegistry.increaseDaoTokenStakeWithPermit.selector
            ],
            [IAgentRegistryV2.setAvailability.selector, IAgentRegistry.setAvailability.selector],
            [IAgentRegistryV2.updateAgentProfile.selector, IAgentRegistry.updateAgentProfile.selector],
            [IAgentRegistryV2.updateAgentDisputeFee.selector, IAgentRegistry.updateAgentDisputeFee.selector],
            [IAgentRegistryV2.updateAgentAssignmentFee.selector, IAgentRegistry.updateAgentAssignmentFee.selector],
            [IAgentRegistryV2.getAgentList.selector, IAgentRegistry.getAgentList.selector],
            [IAgentRegistryV2.isAgent.selector, IAgentRegistry.isAgent.selector],
            [IAgentRegistryV2.getMaxArbitratableValue.selector, IAgentRegistry.getMaxArbitratableValue.selector],
            [IAgentRegistryV2.getParameters.selector, IAgentRegistry.getParameters.selector],
            [IAgentRegistryV2.setMinStablecoinStake.selector, IAgentRegistry.setMinStablecoinStake.selector],
            [IAgentRegistryV2.setMinDaoTokenStake.selector, IAgentRegistry.setMinDaoTokenStake.selector],
            [IAgentRegistryV2.setMaxAssignmentFeeBps.selector, IAgentRegistry.setMaxAssignmentFeeBps.selector],
            [IAgentRegistryV2.setMaxDisputeFeeBps.selector, IAgentRegistry.setMaxDisputeFeeBps.selector],
            [IAgentRegistryV2.setMavMultiplier.selector, IAgentRegistry.setMavMultiplier.selector],
            [IAgentRegistryV2.setUnstakeCooldown.selector, IAgentRegistry.setUnstakeCooldown.selector]
        ];
        for (uint256 i; i < pairs.length; i++) assertEq(pairs[i][0], pairs[i][1]);
    }

    /// @dev Z11: no escrow talks to this registry; v1's escrow hooks don't exist here.
    function test_noEscrowHooks() public {
        _register(agent);
        (bool ok,) = address(registry).call(abi.encodeWithSelector(IAgentRegistry.onCaseOpened.selector, agent));
        assertFalse(ok, "onCaseOpened");
        (ok,) = address(registry).call(abi.encodeWithSelector(IAgentRegistry.onCaseClosed.selector, agent, false));
        assertFalse(ok, "onCaseClosed");
        (ok,) = address(registry).call(abi.encodeWithSelector(IAgentRegistry.executeUnstake.selector));
        assertFalse(ok, "executeUnstake");
    }

    // ───────────────────────────── register ─────────────────────────────

    function test_register_recordsProfileAndStakes() public {
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentRegistered(
            agent, address(usdc), USDC_STAKE, ZEN_STAKE, 6, DISPUTE_BPS, ASSIGN_BPS, "Fast and fair", "@agent"
        );
        _register(agent);

        IAgentRegistryV2.AgentInfoV2 memory a = _info(agent);
        assertTrue(a.isActive);
        assertTrue(a.isAvailable);
        assertFalse(a.frozen);
        assertEq(a.stablecoinToken, address(usdc));
        assertEq(a.stablecoinDecimals, 6);
        assertEq(a.stablecoinStake, USDC_STAKE);
        assertEq(a.daoTokenStake, ZEN_STAKE);
        assertEq(a.assignmentFeeBps, ASSIGN_BPS);
        assertEq(a.disputeFeeBps, DISPUTE_BPS);
        assertEq(a.registrationTime, block.timestamp);
        assertEq(a.unstakeAvailableAt, 0);
        assertEq(a.description, "Fast and fair");
        assertEq(a.contact, "@agent");

        assertTrue(registry.isAgent(agent));
        assertTrue(registry.isEligible(agent));
        assertEq(registry.agentCount(), 1);
        assertEq(registry.getAgentList()[0], agent);
        assertEq(registry.normalizedStakeWad(agent), 1_000 ether);
        assertEq(registry.getMaxArbitratableValue(agent), 20_000 ether);
        _checkBalances();
    }

    /// Spec §14.1: the stake's stablecoin must be whitelisted. A token the DAO delists stops counting.
    function test_isEligible_falseOnceTheStablecoinIsDelisted() public {
        vm.prank(agent);
        registry.registerAgent(address(dai), 1_000 ether, ZEN_STAKE, 0, 0, "", "");
        _track(agent);
        assertTrue(registry.isEligible(agent));

        vm.prank(timelock);
        feeManager.removeWhitelistedToken(address(dai));
        assertFalse(registry.isEligible(agent), "delisted stablecoin");
        // The stake is still there and still slashable; the agent leaves and re-registers with a listed token.
        assertEq(registry.normalizedStakeWad(agent), 1_000 ether);
        _checkBalances();
    }

    /// Same when the DAO points the registry at a FeeManager that doesn't list the agent's token.
    function test_isEligible_falseUnderAFeeManagerWithoutTheToken() public {
        _register(agent);
        vm.startPrank(timelock);
        FeeManager other = new FeeManager(timelock, treasury);
        other.addWhitelistedToken(address(dai), 10 ether, 100, 0.5 ether, 50 ether);
        registry.setFeeManager(address(other));
        vm.stopPrank();
        assertFalse(registry.isEligible(agent), "usdc not listed in the new FeeManager");

        vm.prank(timelock);
        other.addWhitelistedToken(address(usdc), 10e6, 100, 5e5, 50e6);
        assertTrue(registry.isEligible(agent), "listed again");
    }

    function test_register_18DecimalStablecoin() public {
        vm.prank(agent);
        registry.registerAgent(address(dai), 50 ether, ZEN_STAKE, 0, 0, "", "");
        _track(agent);
        assertEq(registry.normalizedStakeWad(agent), 50 ether);
        _checkBalances();
    }

    function test_register_refusals() public {
        vm.startPrank(agent);
        MockERC20 junk = new MockERC20("Junk", "J", 6);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__StablecoinNotAccepted.selector, address(junk)));
        registry.registerAgent(address(junk), USDC_STAKE, ZEN_STAKE, 0, 0, "", "");

        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__StablecoinStakeTooLow.selector, 0.999999 ether, 1 ether));
        registry.registerAgent(address(usdc), 999_999, ZEN_STAKE, 0, 0, "", "");

        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__DaoTokenStakeTooLow.selector, 100 ether - 1, 100 ether));
        registry.registerAgent(address(usdc), USDC_STAKE, 100 ether - 1, 0, 0, "", "");

        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__FeeExceedsMax.selector, 1001, 1000));
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, 1001, 0, "", "");
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__FeeExceedsMax.selector, 1001, 1000));
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 1001, "", "");

        string memory desc151 = string(new bytes(151));
        string memory contact51 = string(new bytes(51));
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__DescriptionTooLong.selector, 151, 150));
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, desc151, "");
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__ContactTooLong.selector, 51, 50));
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, "", contact51);

        // exactly at the minimums and caps works
        registry.registerAgent(address(usdc), 1e6, 100 ether, 1000, 1000, string(new bytes(150)), string(new bytes(50)));
        vm.expectRevert(EscrowErrors.Agent__AlreadyRegistered.selector);
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, "", "");
        vm.stopPrank();
        _track(agent);
        _checkBalances();
    }

    function test_register_decimalsAbove18Refused() public {
        MockERC20 weird = new MockERC20("Weird", "W", 19);
        vm.prank(timelock);
        feeManager.addWhitelistedToken(address(weird), 1, 100, 0, 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__TokenDecimalsExceedWad.selector, address(weird), 19));
        registry.registerAgent(address(weird), 1, ZEN_STAKE, 0, 0, "", "");
    }

    /// @dev A token that takes a fee on transfer: the agent is credited with what arrived, and the minimum is checked
    ///      against that, so the registry never owes more than it holds.
    function test_register_feeOnTransferCreditsWhatArrived() public {
        MockFeeOnTransferERC20 fot = new MockFeeOnTransferERC20("Fee USD", "FUSD", 6);
        vm.prank(timelock);
        feeManager.addWhitelistedToken(address(fot), 1e6, 100, 0, 1e6);
        fot.mint(agent, 10_000e6);
        vm.startPrank(agent);
        fot.approve(address(registry), type(uint256).max);

        // 1.000000 sent, 0.990000 arrives: below the $1 minimum
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__StablecoinStakeTooLow.selector, 0.99 ether, 1 ether));
        registry.registerAgent(address(fot), 1e6, ZEN_STAKE, 0, 0, "", "");

        registry.registerAgent(address(fot), 1_000e6, ZEN_STAKE, 0, 0, "", "");
        assertEq(_info(agent).stablecoinStake, 990e6);
        registry.increaseStablecoinStake(100e6);
        assertEq(_info(agent).stablecoinStake, 1_089e6);
        assertEq(fot.balanceOf(address(registry)), 1_089e6);

        registry.requestUnstake();
        skip(30 days);
        registry.withdraw();
        vm.stopPrank();
        assertEq(fot.balanceOf(address(registry)), 0, "registry owes nothing it doesn't hold");
    }

    function test_registerWithPermit_noApprovals() public {
        uint256 pk = 0xA9E;
        address p = vm.addr(pk);
        usdc.mint(p, USDC_STAKE);
        zen.mint(p, ZEN_STAKE);
        EscrowTypes.PermitParams memory sp = _signPermit(address(usdc), pk, address(registry), USDC_STAKE);
        EscrowTypes.PermitParams memory dp = _signPermit(address(zen), pk, address(registry), ZEN_STAKE);
        vm.prank(p);
        registry.registerAgentWithPermit(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, "", "", sp, dp);
        _track(p);
        assertEq(_info(p).stablecoinStake, USDC_STAKE);
        _checkBalances();
    }

    function test_registerWithPermit_frontRunPermitStillWorksWithAllowance() public {
        uint256 pk = 0xA9E;
        address p = vm.addr(pk);
        usdc.mint(p, USDC_STAKE);
        zen.mint(p, ZEN_STAKE);
        EscrowTypes.PermitParams memory sp = _signPermit(address(usdc), pk, address(registry), USDC_STAKE);
        EscrowTypes.PermitParams memory dp = _signPermit(address(zen), pk, address(registry), ZEN_STAKE);
        // someone submits the permits first
        usdc.permit(p, address(registry), USDC_STAKE, sp.deadline, sp.v, sp.r, sp.s);
        zen.permit(p, address(registry), ZEN_STAKE, dp.deadline, dp.v, dp.r, dp.s);
        vm.prank(p);
        registry.registerAgentWithPermit(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, "", "", sp, dp);
        assertTrue(registry.isAgent(p));

        // without permit or allowance: PermitFailed
        address q = makeAddr("noAllowance");
        usdc.mint(q, USDC_STAKE);
        zen.mint(q, ZEN_STAKE);
        EscrowTypes.PermitParams memory none;
        vm.prank(q);
        vm.expectRevert(EscrowErrors.Agent__PermitFailed.selector);
        registry.registerAgentWithPermit(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, "", "", none, none);
    }

    // ───────────────────────────── stake increases ─────────────────────────────

    function test_increaseStakes() public {
        _register(agent);
        vm.startPrank(agent);
        vm.expectEmit(address(registry));
        emit EscrowEvents.StablecoinStakeIncreased(agent, USDC_STAKE + 5e6);
        registry.increaseStablecoinStake(5e6);
        vm.expectEmit(address(registry));
        emit EscrowEvents.DaoTokenStakeIncreased(agent, ZEN_STAKE + 7 ether);
        registry.increaseDaoTokenStake(7 ether);
        vm.stopPrank();
        assertEq(registry.getMaxArbitratableValue(agent), (1_005 ether) * 20);
        _checkBalances();

        vm.prank(stranger);
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.increaseStablecoinStake(1);
    }

    function test_increaseWithPermit() public {
        uint256 pk = 0xA9E;
        address p = vm.addr(pk);
        _fund(p);
        _register(p);
        usdc.mint(p, 10e6);
        vm.startPrank(p);
        usdc.approve(address(registry), 0);
        zen.approve(address(registry), 0);
        vm.stopPrank();
        EscrowTypes.PermitParams memory sp = _signPermit(address(usdc), pk, address(registry), 10e6);
        vm.prank(p);
        registry.increaseStablecoinStakeWithPermit(10e6, sp);
        EscrowTypes.PermitParams memory dp = _signPermit(address(zen), pk, address(registry), 3 ether);
        vm.prank(p);
        registry.increaseDaoTokenStakeWithPermit(3 ether, dp);
        assertEq(_info(p).stablecoinStake, USDC_STAKE + 10e6);
        assertEq(_info(p).daoTokenStake, ZEN_STAKE + 3 ether);
        _checkBalances();
    }

    // ───────────────────────────── leave: request, cancel, withdraw ─────────────────────────────

    function test_requestUnstake_setsDateAndUnavailable() public {
        _register(agent);
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentAvailabilitySet(agent, false);
        vm.expectEmit(address(registry));
        emit IAgentRegistryV2.UnstakeRequested(agent, block.timestamp + 30 days);
        vm.prank(agent);
        registry.requestUnstake();

        IAgentRegistryV2.AgentInfoV2 memory a = _info(agent);
        assertEq(a.unstakeAvailableAt, block.timestamp + 30 days);
        assertFalse(a.isAvailable);
        assertTrue(a.isActive, "still registered and slashable");
        assertFalse(registry.isEligible(agent));
        assertEq(registry.agentCount(), 1, "stays listed until withdraw");

        vm.prank(agent);
        vm.expectRevert(IAgentRegistryV2.Registry__UnstakeAlreadyRequested.selector);
        registry.requestUnstake();

        vm.prank(stranger);
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.requestUnstake();
    }

    /// @dev §14.2 rule 2: while waiting, no stake can be added and the agent can't come back on.
    function test_waiting_noNewStakeNoAvailability() public {
        _register(agent);
        vm.startPrank(agent);
        registry.requestUnstake();
        vm.expectRevert(IAgentRegistryV2.Registry__Leaving.selector);
        registry.increaseStablecoinStake(1e6);
        vm.expectRevert(IAgentRegistryV2.Registry__Leaving.selector);
        registry.increaseDaoTokenStake(1 ether);
        EscrowTypes.PermitParams memory none;
        vm.expectRevert(IAgentRegistryV2.Registry__Leaving.selector);
        registry.increaseStablecoinStakeWithPermit(1e6, none);
        vm.expectRevert(IAgentRegistryV2.Registry__Leaving.selector);
        registry.increaseDaoTokenStakeWithPermit(1 ether, none);
        vm.expectRevert(IAgentRegistryV2.Registry__Leaving.selector);
        registry.setAvailability(true);
        registry.setAvailability(false); // harmless
        // the profile can still be edited
        registry.updateAgentProfile("Leaving soon", "@a");
        vm.stopPrank();
    }

    /// @dev §14.2 rule 1: not one second early, then exactly what is left, and the agent is gone.
    function test_withdraw_onlyAfterCooldown_paysExactly() public {
        _register(agent);
        _register(agent2);
        uint256 usdcBefore = usdc.balanceOf(agent);
        uint256 zenBefore = zen.balanceOf(agent);

        vm.prank(agent);
        vm.expectRevert(IAgentRegistryV2.Registry__UnstakeNotRequested.selector);
        registry.withdraw();

        vm.prank(agent);
        registry.requestUnstake();
        uint256 availableAt = block.timestamp + 30 days;

        vm.warp(availableAt - 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistryV2.Registry__CooldownActive.selector, availableAt));
        registry.withdraw();

        vm.warp(availableAt);
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentUnstaked(agent, USDC_STAKE, ZEN_STAKE);
        vm.prank(agent);
        registry.withdraw();

        assertEq(usdc.balanceOf(agent), usdcBefore + USDC_STAKE);
        assertEq(zen.balanceOf(agent), zenBefore + ZEN_STAKE);
        assertFalse(registry.isAgent(agent));
        assertEq(_info(agent).stablecoinStake, 0);
        assertEq(registry.agentCount(), 1);
        assertEq(registry.getAgentList()[0], agent2);
        _checkBalances();

        vm.prank(agent);
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.withdraw();
    }

    function test_withdraw_thenReRegister() public {
        _register(agent);
        vm.startPrank(agent);
        registry.requestUnstake();
        skip(30 days);
        registry.withdraw();
        vm.stopPrank();

        skip(1 days);
        _register(agent);
        IAgentRegistryV2.AgentInfoV2 memory a = _info(agent);
        assertTrue(a.isActive);
        assertTrue(a.isAvailable);
        assertEq(a.unstakeAvailableAt, 0);
        assertEq(a.registrationTime, block.timestamp);
        assertEq(a.stablecoinStake, USDC_STAKE, "fresh stake, nothing carried over");
        assertEq(registry.agentCount(), 1);
        _checkBalances();
    }

    function test_cancelUnstake() public {
        _register(agent);
        vm.startPrank(agent);
        vm.expectRevert(IAgentRegistryV2.Registry__UnstakeNotRequested.selector);
        registry.cancelUnstake();

        registry.requestUnstake();
        vm.expectEmit(address(registry));
        emit IAgentRegistryV2.UnstakeCancelled(agent);
        registry.cancelUnstake();
        assertEq(_info(agent).unstakeAvailableAt, 0);
        assertFalse(registry.isEligible(agent), "unavailable until switched on");

        skip(31 days);
        vm.expectRevert(IAgentRegistryV2.Registry__UnstakeNotRequested.selector);
        registry.withdraw();

        registry.setAvailability(true);
        assertTrue(registry.isEligible(agent));
        registry.increaseStablecoinStake(1e6);

        // a new request starts a new full cooldown
        registry.requestUnstake();
        assertEq(_info(agent).unstakeAvailableAt, block.timestamp + 30 days);
        vm.stopPrank();
    }

    /// @dev §14.2 rule 3: a later cooldown change doesn't move a date already set.
    function test_cooldownChange_doesNotMoveExistingRequest() public {
        _register(agent);
        _register(agent2);
        vm.prank(agent);
        registry.requestUnstake();
        uint256 date = block.timestamp + 30 days;

        vm.prank(timelock);
        registry.setUnstakeCooldown(90 days);
        assertEq(_info(agent).unstakeAvailableAt, date);

        vm.prank(agent2);
        registry.requestUnstake();
        assertEq(_info(agent2).unstakeAvailableAt, block.timestamp + 90 days);

        vm.warp(date);
        vm.prank(agent);
        registry.withdraw();
        vm.prank(agent2);
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistryV2.Registry__CooldownActive.selector, block.timestamp + 60 days));
        registry.withdraw();
    }

    // ───────────────────────────── slash ─────────────────────────────

    function test_slash_activeAgent() public {
        _register(agent);
        vm.expectEmit(address(registry));
        emit IAgentRegistryV2.AgentSlashed(agent, 400e6, 300 ether, treasury, "chain 8453 escrow 0xabc");
        vm.prank(timelock);
        registry.slash(agent, 400e6, 300 ether, treasury, "chain 8453 escrow 0xabc");

        assertEq(usdc.balanceOf(treasury), 400e6);
        assertEq(zen.balanceOf(treasury), 300 ether);
        assertEq(_info(agent).stablecoinStake, 600e6);
        assertEq(_info(agent).daoTokenStake, 700 ether);
        assertEq(registry.getMaxArbitratableValue(agent), 600 ether * 20, "MAV shrinks with the stake");
        _checkBalances();
    }

    function test_slash_oneTokenOnly() public {
        _register(agent);
        vm.startPrank(timelock);
        registry.slash(agent, 0, 1 ether, treasury, "");
        registry.slash(agent, 1e6, 0, treasury, "");
        vm.stopPrank();
        assertEq(_info(agent).stablecoinStake, USDC_STAKE - 1e6);
        assertEq(_info(agent).daoTokenStake, ZEN_STAKE - 1 ether);
        _checkBalances();
    }

    /// @dev The core of Z11: an agent who asked to leave is still slashable, and withdraw then pays only the rest.
    function test_slash_duringCooldown_thenWithdrawGetsTheRest() public {
        _register(agent);
        vm.prank(agent);
        registry.requestUnstake();
        skip(20 days);

        vm.prank(timelock);
        registry.slash(agent, 250e6, 100 ether, treasury, "evidence");

        skip(10 days);
        uint256 usdcBefore = usdc.balanceOf(agent);
        uint256 zenBefore = zen.balanceOf(agent);
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentUnstaked(agent, USDC_STAKE - 250e6, ZEN_STAKE - 100 ether);
        vm.prank(agent);
        registry.withdraw();
        assertEq(usdc.balanceOf(agent), usdcBefore + USDC_STAKE - 250e6);
        assertEq(zen.balanceOf(agent), zenBefore + ZEN_STAKE - 100 ether);
        _checkBalances();
    }

    /// @dev The date passed but the agent hasn't withdrawn yet: still slashable.
    function test_slash_afterDateBeforeWithdraw() public {
        _register(agent);
        vm.prank(agent);
        registry.requestUnstake();
        skip(45 days);
        vm.prank(timelock);
        registry.slash(agent, USDC_STAKE, ZEN_STAKE, treasury, "all");
        vm.prank(agent);
        registry.withdraw(); // nothing left, still cleans up
        assertFalse(registry.isAgent(agent));
        assertEq(registry.agentCount(), 0);
        _checkBalances();
    }

    function test_slash_refusals() public {
        _register(agent);
        vm.startPrank(timelock);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrors.Agent__SlashExceedsStake.selector, USDC_STAKE + 1, USDC_STAKE)
        );
        registry.slash(agent, USDC_STAKE + 1, 0, treasury, "");
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__SlashExceedsStake.selector, ZEN_STAKE + 1, ZEN_STAKE));
        registry.slash(agent, 0, ZEN_STAKE + 1, treasury, "");
        vm.expectRevert(IAgentRegistryV2.Registry__ZeroRecipient.selector);
        registry.slash(agent, 1, 0, address(0), "");
        vm.expectRevert(IAgentRegistryV2.Registry__NothingToSlash.selector);
        registry.slash(agent, 0, 0, treasury, "");
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.slash(stranger, 1, 0, treasury, "");
        vm.stopPrank();

        // after withdraw there is nothing to slash
        vm.startPrank(agent);
        registry.requestUnstake();
        skip(30 days);
        registry.withdraw();
        vm.stopPrank();
        vm.prank(timelock);
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.slash(agent, 1, 0, treasury, "");
    }

    /// @dev Slashing one agent never touches another's stake in the same token.
    function test_slash_cannotReachOtherAgentsMoney() public {
        _register(agent);
        _register(agent2);
        vm.prank(timelock);
        vm.expectRevert(
            abi.encodeWithSelector(EscrowErrors.Agent__SlashExceedsStake.selector, 2 * USDC_STAKE, USDC_STAKE)
        );
        registry.slash(agent, 2 * USDC_STAKE, 0, treasury, "");
        assertEq(_info(agent2).stablecoinStake, USDC_STAKE);
    }

    // ───────────────────────────── freeze ─────────────────────────────

    function test_freeze_blocksWithdrawUntilUnfrozen() public {
        _register(agent);
        vm.prank(agent);
        registry.requestUnstake();

        vm.expectEmit(address(registry));
        emit IAgentRegistryV2.AgentFrozen(agent, true, "vote 7 running");
        vm.prank(timelock);
        registry.setFrozen(agent, true, "vote 7 running");
        assertTrue(_info(agent).frozen);

        skip(60 days);
        vm.prank(agent);
        vm.expectRevert(IAgentRegistryV2.Registry__AgentFrozen.selector);
        registry.withdraw();

        // still slashable while frozen
        vm.prank(timelock);
        registry.slash(agent, 100e6, 0, treasury, "vote 7 passed");

        vm.prank(timelock);
        registry.setFrozen(agent, false, "done");
        vm.prank(agent);
        registry.withdraw();
        assertFalse(registry.isAgent(agent));
        _checkBalances();
    }

    function test_freeze_activeAgent_notEligible_canStillRequestAndCancel() public {
        _register(agent);
        vm.prank(timelock);
        registry.setFrozen(agent, true, "");
        assertFalse(registry.isEligible(agent));
        vm.startPrank(agent);
        registry.requestUnstake();
        registry.cancelUnstake();
        vm.stopPrank();
        vm.prank(timelock);
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.setFrozen(stranger, true, "");
    }

    // ───────────────────────────── settings and parameters ─────────────────────────────

    function test_agentSettings() public {
        _register(agent);
        vm.startPrank(agent);
        registry.setAvailability(false);
        assertFalse(registry.isEligible(agent));
        registry.setAvailability(true);
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentProfileUpdated(agent, "new", "t.me/x");
        registry.updateAgentProfile("new", "t.me/x");
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentDisputeFeeUpdated(agent, DISPUTE_BPS, 1000);
        registry.updateAgentDisputeFee(1000);
        vm.expectEmit(address(registry));
        emit EscrowEvents.AgentAssignmentFeeUpdated(agent, ASSIGN_BPS, 0);
        registry.updateAgentAssignmentFee(0);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__FeeExceedsMax.selector, 1001, 1000));
        registry.updateAgentDisputeFee(1001);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__FeeExceedsMax.selector, 1001, 1000));
        registry.updateAgentAssignmentFee(1001);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__DescriptionTooLong.selector, 151, 150));
        registry.updateAgentProfile(string(new bytes(151)), "");
        vm.stopPrank();

        vm.prank(stranger);
        vm.expectRevert(EscrowErrors.Agent__NotRegistered.selector);
        registry.setAvailability(true);
    }

    function test_parameters_boundsAndEffects() public {
        _register(agent);
        vm.startPrank(timelock);

        vm.expectRevert(abi.encodeWithSelector(IAgentRegistryV2.Registry__CooldownOutOfRange.selector, 14 days - 1));
        registry.setUnstakeCooldown(14 days - 1);
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistryV2.Registry__CooldownOutOfRange.selector, 180 days + 1));
        registry.setUnstakeCooldown(180 days + 1);
        registry.setUnstakeCooldown(14 days);
        registry.setUnstakeCooldown(180 days);

        vm.expectRevert(abi.encodeWithSelector(IAgentRegistryV2.Registry__FeeCapTooHigh.selector, 1001));
        registry.setMaxAssignmentFeeBps(1001);
        vm.expectRevert(abi.encodeWithSelector(IAgentRegistryV2.Registry__FeeCapTooHigh.selector, 1001));
        registry.setMaxDisputeFeeBps(1001);
        registry.setMaxAssignmentFeeBps(100);
        registry.setMaxDisputeFeeBps(50);

        vm.expectRevert(IAgentRegistryV2.Registry__MavMultiplierZero.selector);
        registry.setMavMultiplier(0);
        vm.expectEmit(address(registry));
        emit EscrowEvents.MavMultiplierUpdated(20, 5);
        registry.setMavMultiplier(5);
        assertEq(registry.getMaxArbitratableValue(agent), 1_000 ether * 5);

        vm.expectRevert(EscrowErrors.Agent__FeeManagerIsZeroAddress.selector);
        registry.setFeeManager(address(0));

        // raising minimums doesn't remove anyone, but they stop being eligible
        registry.setMinStablecoinStake(1_000 ether + 1);
        assertTrue(registry.isAgent(agent));
        assertFalse(registry.isEligible(agent));
        registry.setMinStablecoinStake(1 ether);
        assertTrue(registry.isEligible(agent));
        registry.setMinDaoTokenStake(ZEN_STAKE + 1);
        assertFalse(registry.isEligible(agent));
        registry.setMinDaoTokenStake(100 ether);
        vm.stopPrank();

        // new caps apply to fee updates
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__FeeExceedsMax.selector, 51, 50));
        registry.updateAgentDisputeFee(51);
    }

    /// @dev A slash below the minimums keeps the agent registered but no longer eligible (open market / picker).
    function test_slashBelowMinimum_notEligible() public {
        _register(agent);
        vm.prank(timelock);
        registry.slash(agent, USDC_STAKE - 999_999, 0, treasury, "");
        assertTrue(registry.isAgent(agent));
        assertFalse(registry.isEligible(agent));
    }

    function test_setFeeManager_switchesWhitelist() public {
        FeeManager other = new FeeManager(timelock, treasury);
        vm.expectEmit(address(registry));
        emit IAgentRegistryV2.FeeManagerSet(address(other));
        vm.prank(timelock);
        registry.setFeeManager(address(other));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(EscrowErrors.Agent__StablecoinNotAccepted.selector, address(usdc)));
        registry.registerAgent(address(usdc), USDC_STAKE, ZEN_STAKE, 0, 0, "", "");
    }

    function test_unregisteredViewsAreZero() public view {
        assertFalse(registry.isAgent(stranger));
        assertFalse(registry.isEligible(stranger));
        assertEq(registry.normalizedStakeWad(stranger), 0);
        assertEq(registry.getMaxArbitratableValue(stranger), 0);
    }

    // ───────────────────────────── list bookkeeping ─────────────────────────────

    function test_list_swapAndPop() public {
        address a3 = makeAddr("agent3");
        _fund(a3);
        _register(agent);
        _register(agent2);
        _register(a3);
        vm.startPrank(agent);
        registry.requestUnstake();
        skip(30 days);
        registry.withdraw();
        vm.stopPrank();
        address[] memory list = registry.getAgentList();
        assertEq(list.length, 2);
        assertEq(list[0], a3);
        assertEq(list[1], agent2);
        // the moved agent can still leave cleanly
        vm.startPrank(a3);
        registry.requestUnstake();
        skip(30 days);
        registry.withdraw();
        vm.stopPrank();
        list = registry.getAgentList();
        assertEq(list.length, 1);
        assertEq(list[0], agent2);
    }

    // ───────────────────────────── fuzzed money invariant ─────────────────────────────

    /// @dev Random sequences of register / increase / request / cancel / withdraw / slash / freeze over 4 agents and
    ///      two stablecoins; after every step the registry's balances equal the recorded stakes, and the agents plus
    ///      the treasury hold exactly what was minted (no token is created or lost).
    function testFuzz_balancesAlwaysEqualStakes(uint256 seed) public {
        address[4] memory who = [agent, agent2, makeAddr("f3"), makeAddr("f4")];
        _fund(who[2]);
        _fund(who[3]);
        for (uint256 i; i < 4; i++) _track(who[i]);
        uint256 usdcTotal = usdc.totalSupply();
        uint256 zenTotal = zen.totalSupply();

        for (uint256 step; step < 40; step++) {
            seed = uint256(keccak256(abi.encode(seed, step)));
            address a = who[seed % 4];
            uint256 op = (seed >> 8) % 8;
            uint256 x = (seed >> 16) % 500;
            IAgentRegistryV2.AgentInfoV2 memory info = registry.getAgentInfo(a);

            vm.startPrank(a);
            if (op == 0 && !info.isActive) {
                registry.registerAgent(
                    (seed >> 32) % 2 == 0 ? address(usdc) : address(dai),
                    (seed >> 32) % 2 == 0 ? (x + 1) * 1e6 : (x + 1) * 1 ether,
                    100 ether + x * 1 ether,
                    0,
                    0,
                    "",
                    ""
                );
            } else if (op == 1 && info.isActive && info.unstakeAvailableAt == 0) {
                registry.increaseStablecoinStake(info.stablecoinToken == address(usdc) ? x * 1e6 : x * 1 ether);
            } else if (op == 2 && info.isActive && info.unstakeAvailableAt == 0) {
                registry.increaseDaoTokenStake(x * 1 ether);
            } else if (op == 3 && info.isActive && info.unstakeAvailableAt == 0) {
                registry.requestUnstake();
            } else if (op == 4 && info.isActive && info.unstakeAvailableAt != 0) {
                registry.cancelUnstake();
            } else if (op == 5 && info.isActive && info.unstakeAvailableAt != 0) {
                if (block.timestamp < info.unstakeAvailableAt) vm.warp(info.unstakeAvailableAt);
                if (info.frozen) vm.expectRevert(IAgentRegistryV2.Registry__AgentFrozen.selector);
                registry.withdraw();
            }
            vm.stopPrank();

            if (op == 6 && info.isActive && (info.stablecoinStake > 0 || info.daoTokenStake > 0)) {
                uint256 s = info.stablecoinStake * x / 499;
                uint256 d = info.daoTokenStake * ((seed >> 40) % 500) / 499;
                if (s > 0 || d > 0) {
                    vm.prank(timelock);
                    registry.slash(a, s, d, treasury, "");
                }
            } else if (op == 7 && info.isActive) {
                vm.prank(timelock);
                registry.setFrozen(a, !info.frozen, "");
            }

            _checkBalances();
            uint256 heldUsdc = usdc.balanceOf(address(registry)) + usdc.balanceOf(treasury);
            uint256 heldZen = zen.balanceOf(address(registry)) + zen.balanceOf(treasury);
            for (uint256 i; i < 4; i++) {
                heldUsdc += usdc.balanceOf(who[i]);
                heldZen += zen.balanceOf(who[i]);
            }
            assertEq(heldUsdc, usdcTotal, "no usdc created or lost");
            assertEq(heldZen, zenTotal, "no zen created or lost");
        }
    }
}
