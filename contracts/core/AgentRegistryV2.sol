// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IAgentRegistryV2} from "../interfaces/IAgentRegistryV2.sol";
import {IFeeManager} from "../interfaces/IFeeManager.sol";
import {EscrowTypes} from "../libraries/EscrowTypes.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";

/**
 * @title AgentRegistryV2
 * @author Zenland
 * @notice Agent stakes and profiles for Zenland v2, deployed on Ethereum only. No escrow calls it; zen.land and the
 *         SDK read it for deals on every chain. Full specification: docs/v2-spec.md.
 *
 *   (none) ── registerAgent ──► ACTIVE ── requestUnstake ──► WAITING ── withdraw (≥ unstakeAvailableAt, not frozen) ──► (none)
 *                                  ▲                            │
 *                                  └──────── cancelUnstake ─────┘
 *
 *   The owner (DAO timelock) can slash and freeze in ACTIVE and WAITING, i.e. until the stake is withdrawn.
 *
 * Money invariant (tested by fuzzing): for each token, this contract's balance == the sum of the stakes recorded
 * in it. Stakes are credited with what actually arrived (balance difference), and leave only through withdraw
 * (to the agent) and slash (to the owner's recipient).
 *
 * The v1 AgentRegistry stays deployed for v1 escrows; this contract shares its function signatures and events where
 * the meaning is the same, so the agents site can reuse them.
 */
contract AgentRegistryV2 is IAgentRegistryV2, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ─────────────────────────────── constants ───────────────────────────────

    uint256 public constant MAX_DESCRIPTION_LENGTH = 150;
    uint256 public constant MAX_CONTACT_LENGTH = 50;
    /// @notice Hard cap on both agent fee caps (10 %), the same cap escrow v2 puts on the terms.
    uint256 public constant MAX_ALLOWED_FEE_BPS = 1000;
    uint256 public constant WAD = 1e18;
    /// @notice Bounds on the unstake cooldown. It must outlast an agent's dispute power (agentResponseTime) plus the
    ///         DAO's reaction time (voting delay + voting period + timelock delay).
    uint256 public constant MIN_UNSTAKE_COOLDOWN = 14 days;
    uint256 public constant MAX_UNSTAKE_COOLDOWN = 180 days;

    // ─────────────────────────────── storage ───────────────────────────────

    address public immutable override daoToken;
    /// @notice Source of the stablecoin whitelist (Ethereum's FeeManager).
    address public override feeManager;

    uint256 public minStablecoinStake; // WAD
    uint256 public minDaoTokenStake;
    uint256 public maxAssignmentFeeBps;
    uint256 public maxDisputeFeeBps;
    uint256 public mavMultiplier;
    uint256 public unstakeCooldown;

    mapping(address => AgentInfoV2) private _agents;
    address[] private _agentList;
    mapping(address => uint256) private _agentIndex; // 1-based; 0 = not listed

    // ─────────────────────────────── modifiers ───────────────────────────────

    modifier onlyRegisteredAgent() {
        if (!_agents[msg.sender].isActive) revert EscrowErrors.Agent__NotRegistered();
        _;
    }

    /// @dev Adding stake while waiting to withdraw is refused: it would be locked for nothing and blur the state.
    modifier notLeaving() {
        if (_agents[msg.sender].unstakeAvailableAt != 0) revert Registry__Leaving();
        _;
    }

    // ─────────────────────────────── constructor ───────────────────────────────

    /// @param initialOwner The DAO timelock on mainnet (deployed with it directly, nothing to configure after).
    constructor(address initialOwner, address daoToken_, address feeManager_) Ownable(initialOwner) {
        if (daoToken_ == address(0)) revert EscrowErrors.Agent__DaoTokenIsZeroAddress();
        if (feeManager_ == address(0)) revert EscrowErrors.Agent__FeeManagerIsZeroAddress();
        daoToken = daoToken_;
        feeManager = feeManager_;

        minStablecoinStake = 1 * WAD; // $1
        minDaoTokenStake = 100 * WAD; // 100 DAO tokens
        maxAssignmentFeeBps = MAX_ALLOWED_FEE_BPS;
        maxDisputeFeeBps = MAX_ALLOWED_FEE_BPS;
        mavMultiplier = 20;
        unstakeCooldown = 30 days;

        emit FeeManagerSet(feeManager_);
        emit EscrowEvents.MavMultiplierUpdated(0, 20);
        emit EscrowEvents.ParameterUpdated("unstakeCooldown", 30 days);
    }

    // ─────────────────────────────── register and stake ───────────────────────────────

    function registerAgent(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact
    ) external override nonReentrant {
        _register(stablecoinToken, stablecoinAmount, daoTokenAmount, assignmentFeeBps, disputeFeeBps, description, contact);
    }

    function registerAgentWithPermit(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact,
        EscrowTypes.PermitParams calldata stablecoinPermit,
        EscrowTypes.PermitParams calldata daoTokenPermit
    ) external override nonReentrant {
        _permitOrCheckAllowance(stablecoinToken, stablecoinAmount, stablecoinPermit);
        _permitOrCheckAllowance(daoToken, daoTokenAmount, daoTokenPermit);
        _register(stablecoinToken, stablecoinAmount, daoTokenAmount, assignmentFeeBps, disputeFeeBps, description, contact);
    }

    function increaseStablecoinStake(uint256 amount) external override onlyRegisteredAgent notLeaving nonReentrant {
        _addStablecoin(amount);
    }

    function increaseStablecoinStakeWithPermit(uint256 amount, EscrowTypes.PermitParams calldata permit)
        external
        override
        onlyRegisteredAgent
        notLeaving
        nonReentrant
    {
        _permitOrCheckAllowance(_agents[msg.sender].stablecoinToken, amount, permit);
        _addStablecoin(amount);
    }

    function increaseDaoTokenStake(uint256 amount) external override onlyRegisteredAgent notLeaving nonReentrant {
        _addDaoToken(amount);
    }

    function increaseDaoTokenStakeWithPermit(uint256 amount, EscrowTypes.PermitParams calldata permit)
        external
        override
        onlyRegisteredAgent
        notLeaving
        nonReentrant
    {
        _permitOrCheckAllowance(daoToken, amount, permit);
        _addDaoToken(amount);
    }

    // ─────────────────────────────── leave ───────────────────────────────

    /// @notice Start the cooldown. The date is fixed now: a later change of unstakeCooldown doesn't move it.
    function requestUnstake() external override onlyRegisteredAgent {
        AgentInfoV2 storage info = _agents[msg.sender];
        if (info.unstakeAvailableAt != 0) revert Registry__UnstakeAlreadyRequested();

        uint256 availableAt = block.timestamp + unstakeCooldown;
        info.unstakeAvailableAt = availableAt;
        if (info.isAvailable) {
            info.isAvailable = false;
            emit EscrowEvents.AgentAvailabilitySet(msg.sender, false);
        }
        emit UnstakeRequested(msg.sender, availableAt);
    }

    /// @notice Stay. The agent remains unavailable until they call setAvailability(true).
    function cancelUnstake() external override onlyRegisteredAgent {
        AgentInfoV2 storage info = _agents[msg.sender];
        if (info.unstakeAvailableAt == 0) revert Registry__UnstakeNotRequested();
        info.unstakeAvailableAt = 0;
        emit UnstakeCancelled(msg.sender);
    }

    /// @notice Take back what is left of both stakes and leave the registry. Re-registering afterwards is allowed.
    function withdraw() external override onlyRegisteredAgent nonReentrant {
        AgentInfoV2 storage info = _agents[msg.sender];
        uint256 availableAt = info.unstakeAvailableAt;
        if (availableAt == 0) revert Registry__UnstakeNotRequested();
        if (block.timestamp < availableAt) revert Registry__CooldownActive(availableAt);
        if (info.frozen) revert Registry__AgentFrozen();

        address stablecoinToken = info.stablecoinToken;
        uint256 stablecoinAmount = info.stablecoinStake;
        uint256 daoTokenAmount = info.daoTokenStake;

        // Effects before transfers.
        _removeFromList(msg.sender);
        delete _agents[msg.sender];

        if (stablecoinAmount > 0) IERC20(stablecoinToken).safeTransfer(msg.sender, stablecoinAmount);
        if (daoTokenAmount > 0) IERC20(daoToken).safeTransfer(msg.sender, daoTokenAmount);

        emit EscrowEvents.AgentUnstaked(msg.sender, stablecoinAmount, daoTokenAmount);
    }

    // ─────────────────────────────── agent settings ───────────────────────────────

    function setAvailability(bool available) external override onlyRegisteredAgent {
        if (available && _agents[msg.sender].unstakeAvailableAt != 0) revert Registry__Leaving();
        _agents[msg.sender].isAvailable = available;
        emit EscrowEvents.AgentAvailabilitySet(msg.sender, available);
    }

    function updateAgentProfile(string calldata description, string calldata contact)
        external
        override
        onlyRegisteredAgent
    {
        _checkProfile(description, contact);
        _agents[msg.sender].description = description;
        _agents[msg.sender].contact = contact;
        emit EscrowEvents.AgentProfileUpdated(msg.sender, description, contact);
    }

    function updateAgentDisputeFee(uint256 feeBps) external override onlyRegisteredAgent {
        if (feeBps > maxDisputeFeeBps) revert EscrowErrors.Agent__FeeExceedsMax(feeBps, maxDisputeFeeBps);
        uint256 old = _agents[msg.sender].disputeFeeBps;
        _agents[msg.sender].disputeFeeBps = feeBps;
        emit EscrowEvents.AgentDisputeFeeUpdated(msg.sender, old, feeBps);
    }

    function updateAgentAssignmentFee(uint256 feeBps) external override onlyRegisteredAgent {
        if (feeBps > maxAssignmentFeeBps) revert EscrowErrors.Agent__FeeExceedsMax(feeBps, maxAssignmentFeeBps);
        uint256 old = _agents[msg.sender].assignmentFeeBps;
        _agents[msg.sender].assignmentFeeBps = feeBps;
        emit EscrowEvents.AgentAssignmentFeeUpdated(msg.sender, old, feeBps);
    }

    // ─────────────────────────────── owner: slash and freeze ───────────────────────────────

    /// @notice Take part or all of an agent's stakes, while registered or waiting (not after withdraw).
    /// @param reason Evidence for the record, e.g. "chain 8453 escrow 0x… tx 0x…".
    function slash(
        address agent,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        address recipient,
        string calldata reason
    ) external override onlyOwner nonReentrant {
        AgentInfoV2 storage info = _agents[agent];
        if (!info.isActive) revert EscrowErrors.Agent__NotRegistered();
        if (recipient == address(0)) revert Registry__ZeroRecipient();
        if (stablecoinAmount == 0 && daoTokenAmount == 0) revert Registry__NothingToSlash();
        if (stablecoinAmount > info.stablecoinStake) {
            revert EscrowErrors.Agent__SlashExceedsStake(stablecoinAmount, info.stablecoinStake);
        }
        if (daoTokenAmount > info.daoTokenStake) {
            revert EscrowErrors.Agent__SlashExceedsStake(daoTokenAmount, info.daoTokenStake);
        }

        info.stablecoinStake -= stablecoinAmount;
        info.daoTokenStake -= daoTokenAmount;

        if (stablecoinAmount > 0) IERC20(info.stablecoinToken).safeTransfer(recipient, stablecoinAmount);
        if (daoTokenAmount > 0) IERC20(daoToken).safeTransfer(recipient, daoTokenAmount);

        emit AgentSlashed(agent, stablecoinAmount, daoTokenAmount, recipient, reason);
    }

    /// @notice Hold an agent's stake while the DAO decides; a frozen agent can't withdraw.
    function setFrozen(address agent, bool frozen, string calldata reason) external override onlyOwner {
        if (!_agents[agent].isActive) revert EscrowErrors.Agent__NotRegistered();
        _agents[agent].frozen = frozen;
        emit AgentFrozen(agent, frozen, reason);
    }

    // ─────────────────────────────── owner: parameters ───────────────────────────────
    // Minimums and caps apply to new registrations and fee updates; isEligible checks the current minimums.

    function setMinStablecoinStake(uint256 amountWad) external override onlyOwner {
        minStablecoinStake = amountWad;
        emit EscrowEvents.ParameterUpdated("minStablecoinStake", amountWad);
    }

    function setMinDaoTokenStake(uint256 amount) external override onlyOwner {
        minDaoTokenStake = amount;
        emit EscrowEvents.ParameterUpdated("minDaoTokenStake", amount);
    }

    function setMaxAssignmentFeeBps(uint256 bps) external override onlyOwner {
        if (bps > MAX_ALLOWED_FEE_BPS) revert Registry__FeeCapTooHigh(bps);
        maxAssignmentFeeBps = bps;
        emit EscrowEvents.ParameterUpdated("maxAssignmentFeeBps", bps);
    }

    function setMaxDisputeFeeBps(uint256 bps) external override onlyOwner {
        if (bps > MAX_ALLOWED_FEE_BPS) revert Registry__FeeCapTooHigh(bps);
        maxDisputeFeeBps = bps;
        emit EscrowEvents.ParameterUpdated("maxDisputeFeeBps", bps);
    }

    function setMavMultiplier(uint256 multiplier) external override onlyOwner {
        if (multiplier == 0) revert Registry__MavMultiplierZero();
        uint256 old = mavMultiplier;
        mavMultiplier = multiplier;
        emit EscrowEvents.ParameterUpdated("mavMultiplier", multiplier);
        emit EscrowEvents.MavMultiplierUpdated(old, multiplier);
    }

    /// @notice Applies to later requests only; agents already waiting keep their date.
    function setUnstakeCooldown(uint256 period) external override onlyOwner {
        if (period < MIN_UNSTAKE_COOLDOWN || period > MAX_UNSTAKE_COOLDOWN) revert Registry__CooldownOutOfRange(period);
        unstakeCooldown = period;
        emit EscrowEvents.ParameterUpdated("unstakeCooldown", period);
    }

    function setFeeManager(address feeManager_) external override onlyOwner {
        if (feeManager_ == address(0)) revert EscrowErrors.Agent__FeeManagerIsZeroAddress();
        feeManager = feeManager_;
        emit FeeManagerSet(feeManager_);
    }

    /// @dev Without an owner no one could slash or freeze again; ownership moves only by Ownable2Step.
    function renounceOwnership() public view override onlyOwner {
        revert Registry__RenounceDisabled();
    }

    // ─────────────────────────────── views ───────────────────────────────

    function getAgentInfo(address agent) external view override returns (AgentInfoV2 memory) {
        return _agents[agent];
    }

    function getAgentList() external view override returns (address[] memory) {
        return _agentList;
    }

    function agentCount() external view override returns (uint256) {
        return _agentList.length;
    }

    function isAgent(address agent) external view override returns (bool) {
        return _agents[agent].isActive;
    }

    /// @notice What the agent picker and the open market count as a registered agent. Whether the stake covers the
    ///         deal and the agent's other open deals is checked off-chain by the SDK, not here.
    ///         The stake's stablecoin must still be whitelisted: a token the DAO delisted, or one the
    ///         current FeeManager doesn't list, no longer counts as $1 a token, so the agent isn't eligible.
    function isEligible(address agent) external view override returns (bool) {
        AgentInfoV2 storage info = _agents[agent];
        return info.isActive && info.isAvailable && !info.frozen && info.unstakeAvailableAt == 0
            && _normalized(info) >= minStablecoinStake && info.daoTokenStake >= minDaoTokenStake
            && IFeeManager(feeManager).validateToken(info.stablecoinToken);
    }

    function normalizedStakeWad(address agent) external view override returns (uint256) {
        return _normalized(_agents[agent]);
    }

    function getMaxArbitratableValue(address agent) external view override returns (uint256) {
        return _normalized(_agents[agent]) * mavMultiplier;
    }

    function getParameters()
        external
        view
        override
        returns (uint256, uint256, uint256, uint256, uint256, uint256)
    {
        return (minStablecoinStake, minDaoTokenStake, maxAssignmentFeeBps, maxDisputeFeeBps, mavMultiplier, unstakeCooldown);
    }

    // ─────────────────────────────── internal ───────────────────────────────

    function _register(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact
    ) internal {
        if (_agents[msg.sender].isActive) revert EscrowErrors.Agent__AlreadyRegistered();
        if (!IFeeManager(feeManager).validateToken(stablecoinToken)) {
            revert EscrowErrors.Agent__StablecoinNotAccepted(stablecoinToken);
        }
        uint8 decimals = IERC20Metadata(stablecoinToken).decimals();
        if (decimals > 18) revert EscrowErrors.Agent__TokenDecimalsExceedWad(stablecoinToken, decimals);
        if (assignmentFeeBps > maxAssignmentFeeBps) {
            revert EscrowErrors.Agent__FeeExceedsMax(assignmentFeeBps, maxAssignmentFeeBps);
        }
        if (disputeFeeBps > maxDisputeFeeBps) revert EscrowErrors.Agent__FeeExceedsMax(disputeFeeBps, maxDisputeFeeBps);
        _checkProfile(description, contact);

        // Credit what arrived, then check the minimums against it.
        uint256 stableIn = _pull(stablecoinToken, stablecoinAmount);
        uint256 daoIn = _pull(daoToken, daoTokenAmount);
        uint256 stableWad = stableIn * (10 ** (18 - decimals));
        if (stableWad < minStablecoinStake) revert EscrowErrors.Agent__StablecoinStakeTooLow(stableWad, minStablecoinStake);
        if (daoIn < minDaoTokenStake) revert EscrowErrors.Agent__DaoTokenStakeTooLow(daoIn, minDaoTokenStake);

        _agents[msg.sender] = AgentInfoV2({
            isActive: true,
            isAvailable: true,
            frozen: false,
            stablecoinDecimals: decimals,
            stablecoinToken: stablecoinToken,
            stablecoinStake: stableIn,
            daoTokenStake: daoIn,
            assignmentFeeBps: assignmentFeeBps,
            disputeFeeBps: disputeFeeBps,
            registrationTime: block.timestamp,
            unstakeAvailableAt: 0,
            description: description,
            contact: contact
        });
        _agentList.push(msg.sender);
        _agentIndex[msg.sender] = _agentList.length;

        emit EscrowEvents.AgentRegistered(
            msg.sender, stablecoinToken, stableIn, daoIn, decimals, disputeFeeBps, assignmentFeeBps, description, contact
        );
    }

    function _addStablecoin(uint256 amount) internal {
        AgentInfoV2 storage info = _agents[msg.sender];
        info.stablecoinStake += _pull(info.stablecoinToken, amount);
        emit EscrowEvents.StablecoinStakeIncreased(msg.sender, info.stablecoinStake);
    }

    function _addDaoToken(uint256 amount) internal {
        AgentInfoV2 storage info = _agents[msg.sender];
        info.daoTokenStake += _pull(daoToken, amount);
        emit EscrowEvents.DaoTokenStakeIncreased(msg.sender, info.daoTokenStake);
    }

    /// @dev Returns the amount that actually arrived, so a fee-on-transfer token can't over-credit (invariant above).
    function _pull(address token, uint256 amount) internal returns (uint256 received) {
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        received = IERC20(token).balanceOf(address(this)) - before;
    }

    function _normalized(AgentInfoV2 storage info) internal view returns (uint256) {
        if (!info.isActive) return 0;
        return info.stablecoinStake * (10 ** (18 - info.stablecoinDecimals));
    }

    function _checkProfile(string calldata description, string calldata contact) internal pure {
        if (bytes(description).length > MAX_DESCRIPTION_LENGTH) {
            revert EscrowErrors.Agent__DescriptionTooLong(bytes(description).length, MAX_DESCRIPTION_LENGTH);
        }
        if (bytes(contact).length > MAX_CONTACT_LENGTH) {
            revert EscrowErrors.Agent__ContactTooLong(bytes(contact).length, MAX_CONTACT_LENGTH);
        }
    }

    function _removeFromList(address agent) internal {
        uint256 index = _agentIndex[agent];
        if (index == 0) return;
        uint256 last = _agentList.length;
        if (index != last) {
            address moved = _agentList[last - 1];
            _agentList[index - 1] = moved;
            _agentIndex[moved] = index;
        }
        _agentList.pop();
        delete _agentIndex[agent];
    }

    /// @dev Same as v1: try the permit, and if it fails (e.g. front-run, or a token without permit) require an
    ///      allowance. deadline = 0 skips the permit.
    function _permitOrCheckAllowance(address token, uint256 amount, EscrowTypes.PermitParams calldata permit) internal {
        if (permit.deadline != 0) {
            try IERC20Permit(token).permit(
                msg.sender, address(this), amount, permit.deadline, permit.v, permit.r, permit.s
            ) {
                return;
            } catch {}
        }
        if (IERC20(token).allowance(msg.sender, address(this)) < amount) revert EscrowErrors.Agent__PermitFailed();
    }
}
