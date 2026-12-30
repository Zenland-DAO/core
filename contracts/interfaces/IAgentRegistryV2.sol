// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypes} from "../libraries/EscrowTypes.sol";

/**
 * @title IAgentRegistryV2
 * @author Zenland
 * @notice The agent registry for Zenland v2, Ethereum only. No escrow calls it: the interface
 *         and SDK read it for deals on every chain. Agents leave by requestUnstake → cooldown → withdraw, and the
 *         owner (the DAO timelock) can slash or freeze them until they withdraw.
 * @dev v1 events (EscrowEvents) and errors (EscrowErrors) are reused where the meaning is the same; only the new ones
 *      are declared here. Changing an event means changing the SDK's registry reader.
 */
interface IAgentRegistryV2 {
    struct AgentInfoV2 {
        bool isActive; // has a stake record (registered, possibly waiting to withdraw)
        bool isAvailable; // the agent's own switch; false while waiting
        bool frozen; // set by the owner; blocks withdraw
        uint8 stablecoinDecimals;
        address stablecoinToken;
        uint256 stablecoinStake; // token units
        uint256 daoTokenStake;
        uint256 assignmentFeeBps; // advice: the interface copies it into the deal terms
        uint256 disputeFeeBps; // advice, same
        uint256 registrationTime;
        uint256 unstakeAvailableAt; // 0 = not leaving
        string description;
        string contact;
    }

    // ─────────────────────────────── events (new in v2) ───────────────────────────────

    event UnstakeRequested(address indexed agent, uint256 availableAt);
    event UnstakeCancelled(address indexed agent);
    event AgentSlashed(
        address indexed agent,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        address indexed recipient,
        string reason
    );
    event AgentFrozen(address indexed agent, bool frozen, string reason);
    event FeeManagerSet(address indexed feeManager);

    // ─────────────────────────────── errors (new in v2) ───────────────────────────────

    error Registry__UnstakeAlreadyRequested();
    error Registry__UnstakeNotRequested();
    error Registry__CooldownActive(uint256 availableAt);
    error Registry__AgentFrozen();
    error Registry__Leaving();
    error Registry__CooldownOutOfRange(uint256 value);
    error Registry__FeeCapTooHigh(uint256 bps);
    error Registry__MavMultiplierZero();
    error Registry__ZeroRecipient();
    error Registry__NothingToSlash();
    error Registry__RenounceDisabled();

    // ─────────────────────────────── agent ───────────────────────────────

    function registerAgent(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact
    ) external;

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
    ) external;

    function increaseStablecoinStake(uint256 amount) external;
    function increaseStablecoinStakeWithPermit(uint256 amount, EscrowTypes.PermitParams calldata permit) external;
    function increaseDaoTokenStake(uint256 amount) external;
    function increaseDaoTokenStakeWithPermit(uint256 amount, EscrowTypes.PermitParams calldata permit) external;

    function requestUnstake() external;
    function cancelUnstake() external;
    function withdraw() external;

    function setAvailability(bool available) external;
    function updateAgentProfile(string calldata description, string calldata contact) external;
    function updateAgentDisputeFee(uint256 feeBps) external;
    function updateAgentAssignmentFee(uint256 feeBps) external;

    // ─────────────────────────────── owner (timelock) ───────────────────────────────

    function slash(
        address agent,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        address recipient,
        string calldata reason
    ) external;

    function setFrozen(address agent, bool frozen, string calldata reason) external;

    function setMinStablecoinStake(uint256 amountWad) external;
    function setMinDaoTokenStake(uint256 amount) external;
    function setMaxAssignmentFeeBps(uint256 bps) external;
    function setMaxDisputeFeeBps(uint256 bps) external;
    function setMavMultiplier(uint256 multiplier) external;
    function setUnstakeCooldown(uint256 period) external;
    function setFeeManager(address feeManager) external;

    // ─────────────────────────────── views ───────────────────────────────

    function daoToken() external view returns (address);
    function feeManager() external view returns (address);
    function getAgentInfo(address agent) external view returns (AgentInfoV2 memory);
    function getAgentList() external view returns (address[] memory);
    function agentCount() external view returns (uint256);
    function isAgent(address agent) external view returns (bool);
    function isEligible(address agent) external view returns (bool);
    function normalizedStakeWad(address agent) external view returns (uint256);
    function getMaxArbitratableValue(address agent) external view returns (uint256);
    function getParameters()
        external
        view
        returns (
            uint256 minStablecoinStake,
            uint256 minDaoTokenStake,
            uint256 maxAssignmentFeeBps,
            uint256 maxDisputeFeeBps,
            uint256 mavMultiplier,
            uint256 unstakeCooldown
        );
}
