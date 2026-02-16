// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypes} from "../libraries/EscrowTypes.sol";

/**
 * @title IAgentRegistry
 * @author Zenland
 * @notice Interface for the AgentRegistry contract
 * @dev AgentRegistry manages agent registration, dual staking, MAV calculation, and reputation.
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    DUAL STAKING MODEL
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * Agents must stake TWO types of tokens:
 * 
 * 1. Stablecoin Stake (USDC/USDT):
 *    - Used to calculate MAV (Maximum Arbitratable Value)
 *    - MAV = normalizedStakeWad * mavMultiplier
 *    - Agents can only arbitrate contracts up to their MAV
 * 
 * 2. DAO Token Stake:
 *    - Aligns agent incentives with protocol
 *    - Can be slashed for misconduct
 *    - Required for registration
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    AGENT LIFECYCLE
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 *   UNREGISTERED ─── registerAgent() ───► REGISTERED/ACTIVE
 *                                              │
 *                                              │ setAvailability(false) + wait engagement cooldown
 *                                              ▼
 *                                         UNAVAILABLE
 *                                              │
 *                                              │ executeUnstake() [requires activeCases == 0]
 *                                              ▼
 *                                        UNREGISTERED
 * 
 * NOTE: No separate requestUnstake() step. Agent must:
 * 1. Set availability to false
 * 2. Have no active cases
 * 3. Wait engagement cooldown (30 days since last case)
 */
interface IAgentRegistry {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                AGENT VALIDATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Validate if an agent can arbitrate a contract of given value
     * @dev Checks: isActive, isAvailable, MAV >= contractValue
     *      contractValue must be in 18-decimal WAD format for cross-token comparison
     * 
     * @param agent The agent address to validate
     * @param contractValueWad Contract value normalized to 18-decimal WAD
     * @return isValid True if agent can arbitrate this contract
     */
    function validateAgentForContract(
        address agent,
        uint256 contractValueWad
    ) external view returns (bool isValid);

    /**
     * @notice Get the Maximum Arbitratable Value for an agent
     * @dev MAV = normalizedStakeWad * mavMultiplier
     *      Returns value in 18-decimal WAD format
     * 
     * @param agent The agent address
     * @return mav Maximum contract value this agent can arbitrate (in WAD)
     */
    function getMaxArbitratableValue(address agent) external view returns (uint256 mav);

    /**
     * @notice Get an agent's fee in basis points
     * @param agent The agent address
     * @return feeBps Fee in basis points (e.g., 300 = 3%)
     */
    /// @notice Fee charged when agent resolves a dispute
    function getAgentDisputeFeeBps(address agent) external view returns (uint256 feeBps);

    /// @notice Fee charged up-front when agent is assigned at escrow creation
    function getAgentAssignmentFeeBps(address agent) external view returns (uint256 feeBps);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                            ESCROW CALLBACK FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Called when an agent is invited to a dispute
     * @dev Only callable by registered escrow contracts (via Factory.isEscrow)
     *      Increments activeCases and updates lastEngagementTimestamp
     * 
     * @param agent The agent being invited
     */
    function onCaseOpened(address agent) external;

    /**
     * @notice Called when a case is closed (resolved or timed out)
     * @dev Only callable by registered escrow contracts
     *      Decrements activeCases, increments totalResolved, updates timestamp
     * 
     * @param agent The agent whose case is closing
     * @param timedOut True if the case ended due to agent timeout
     */
    function onCaseClosed(address agent, bool timedOut) external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               AGENT REGISTRATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Register as a new agent with dual stake
     * @dev Requirements:
     *      - Caller must not already be registered
     *      - stablecoinToken must be whitelisted in FeeManager
     *      - Both stakes must meet minimums
     *      - feeBps must be within bounds (minFeeBps to maxFeeBps)
     *      - Profile fields must not exceed length limits
     * 
     * @param stablecoinToken Stablecoin to use for stake (USDC/USDT)
     * @param stablecoinAmount Amount of stablecoin to stake (native units)
     * @param daoTokenAmount Amount of DAO tokens to stake
     * @param assignmentFeeBps Agent's assignment fee (paid at escrow creation) in basis points
     * @param disputeFeeBps Agent's dispute resolution fee (paid on agentResolve) in basis points
     * @param description Agent bio/background (max 150 chars)
     * @param contact Contact method (max 50 chars)
     */
    function registerAgent(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact
    ) external;

    /**
     * @notice Register as a new agent with dual stake using optional ERC20Permit for approvals
     * @dev Mixed-mode supported:
     *      - If a token doesn't support permit (e.g., USDT), caller can approve normally and pass deadline=0
     *      - If deadline != 0, the registry will attempt permit and fall back to allowance check if permit reverts
     *
     * @param stablecoinToken Stablecoin to use for stake (USDC/USDT)
     * @param stablecoinAmount Amount of stablecoin to stake (native units)
     * @param daoTokenAmount Amount of DAO tokens to stake
     * @param assignmentFeeBps Agent's assignment fee (paid at escrow creation) in basis points
     * @param disputeFeeBps Agent's dispute resolution fee (paid on agentResolve) in basis points
     * @param description Agent bio/background (max 150 chars)
     * @param contact Contact method (max 50 chars)
     * @param stablecoinPermit Permit signature params for stablecoin (deadline=0 to skip)
     * @param daoTokenPermit Permit signature params for DAO token (deadline=0 to skip)
     */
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

    /**
     * @notice Increase stablecoin stake (increases MAV)
     * @param amount Additional stablecoin to stake (native units)
     */
    function increaseStablecoinStake(uint256 amount) external;

    /**
     * @notice Increase stablecoin stake using optional ERC20Permit.
     * @dev Mixed-mode supported:
     *      - If permit.deadline != 0, registry will attempt permit and fall back to allowance check if permit reverts
     *      - If permit.deadline == 0, registry requires sufficient allowance
     */
    function increaseStablecoinStakeWithPermit(
        uint256 amount,
        EscrowTypes.PermitParams calldata stablecoinPermit
    ) external;

    /**
     * @notice Increase DAO token stake
     * @param amount Additional DAO tokens to stake
     */
    function increaseDaoTokenStake(uint256 amount) external;

    /**
     * @notice Increase DAO token stake using optional ERC20Permit.
     * @dev Mixed-mode supported:
     *      - If permit.deadline != 0, registry will attempt permit and fall back to allowance check if permit reverts
     *      - If permit.deadline == 0, registry requires sufficient allowance
     */
    function increaseDaoTokenStakeWithPermit(
        uint256 amount,
        EscrowTypes.PermitParams calldata daoTokenPermit
    ) external;

    /**
     * @notice Execute unstake and withdraw all stakes
     * @dev Requirements:
     *      - Agent must be registered
     *      - Agent must be unavailable (isAvailable == false)
     *      - Agent must have no active cases
     *      - Engagement cooldown must have passed (30 days since last case)
     */
    function executeUnstake() external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               AGENT SETTINGS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Toggle agent availability for new disputes
     * @dev When unavailable, agent won't pass validation for new contracts
     *      but can still resolve existing cases
     * 
     * @param available True to enable selection, false to disable
     */
    function setAvailability(bool available) external;

    /**
     * @notice Update agent profile information
     * @dev Only callable by the registered agent
     * 
     * @param description New description (max 150 chars, empty to clear)
     * @param contact New contact info (max 50 chars, empty to clear)
     */
    function updateAgentProfile(
        string calldata description,
        string calldata contact
    ) external;

    /**
     * @notice Update agent's dispute fee
     * @dev Only callable by the registered agent
     *      Fee must be within bounds (minFeeBps to maxFeeBps)
     * 
     * @param feeBps New fee in basis points
     */
    function updateAgentDisputeFee(uint256 feeBps) external;

    /**
     * @notice Update agent's assignment fee
     * @dev Only callable by the registered agent
     *      Fee must be within bounds (minFeeBps to maxFeeBps)
     * 
     * @param feeBps New fee in basis points
     */
    function updateAgentAssignmentFee(uint256 feeBps) external;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Get full agent information
     * @param agent The agent address
     * @return info The AgentInfo struct
     */
    function getAgentInfo(
        address agent
    ) external view returns (EscrowTypes.AgentInfo memory info);

    /**
     * @notice Get list of all registered agents
     * @return agents Array of agent addresses
     */
    function getAgentList() external view returns (address[] memory agents);

    /**
     * @notice Check if an address is a registered agent
     * @param agent The address to check
     * @return isRegistered True if registered (may be inactive)
     */
    function isAgent(address agent) external view returns (bool isRegistered);

    /**
     * @notice Get the DAO token address used for staking
     * @return The DAO token contract address
     */
    function daoToken() external view returns (address);

    /**
     * @notice Get the escrow factory address
     * @return The factory contract address
     */
    function escrowFactory() external view returns (address);

    /**
     * @notice Get current parameter values
     * @return minStablecoinStake_ Minimum stablecoin stake (in WAD)
     * @return minDaoTokenStake_ Minimum DAO token stake
     * @return maxAssignmentFeeBps_ Maximum assignment fee
     * @return maxDisputeFeeBps_ Maximum dispute fee
     * @return mavMultiplier_ MAV multiplier
     * @return unstakeCooldown_ Cooldown period in seconds
     */
    function getParameters() external view returns (
        uint256 minStablecoinStake_,
        uint256 minDaoTokenStake_,
        uint256 maxAssignmentFeeBps_,
        uint256 maxDisputeFeeBps_,
        uint256 mavMultiplier_,
        uint256 unstakeCooldown_
    );

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              DAO ADMIN FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Slash agent's stablecoin stake for misconduct
     * @dev Only callable by DAO (owner)
     * 
     * @param agent The agent to slash
     * @param amount Amount to slash (native token units)
     * @param recipient Address to receive slashed funds (typically treasury)
     */
    function slashStablecoin(
        address agent,
        uint256 amount,
        address recipient
    ) external;

    /**
     * @notice Slash agent's DAO token stake for misconduct
     * @dev Only callable by DAO (owner)
     * 
     * @param agent The agent to slash
     * @param amount Amount to slash
     * @param recipient Address to receive slashed tokens
     */
    function slashDaoToken(
        address agent,
        uint256 amount,
        address recipient
    ) external;

    /**
     * @notice Update minimum stablecoin stake requirement
     * @dev Only callable by DAO (owner). Value is in WAD (18 decimals).
     * 
     * @param amount New minimum (in WAD)
     */
    function setMinStablecoinStake(uint256 amount) external;

    /**
     * @notice Update minimum DAO token stake requirement
     * @dev Only callable by DAO (owner)
     * 
     * @param amount New minimum
     */
    function setMinDaoTokenStake(uint256 amount) external;

    /**
     * @notice Update maximum assignment fee bound
     * @dev Only callable by DAO (owner)
     *      V1 enforces this is capped at 1000 (10%)
     * 
     * @param bps New maximum assignment fee in basis points
     */
    function setMaxAssignmentFeeBps(uint256 bps) external;

    /**
     * @notice Update maximum dispute fee bound
     * @dev Only callable by DAO (owner)
     *      V1 enforces this is capped at 1000 (10%)
     * 
     * @param bps New maximum dispute fee in basis points
     */
    function setMaxDisputeFeeBps(uint256 bps) external;

    /**
     * @notice Update MAV multiplier
     * @dev Only callable by DAO (owner)
     *      Example: multiplier=20 means agent can arbitrate 20x their stake
     * 
     * @param multiplier New multiplier
     */
    function setMavMultiplier(uint256 multiplier) external;

    /**
     * @notice Update unstake cooldown period
     * @dev Only callable by DAO (owner)
     * 
     * @param period New cooldown in seconds
     */
    function setUnstakeCooldown(uint256 period) external;

    /**
     * @notice Update the escrow factory address
     * @dev Only callable by DAO (owner)
     * 
     * @param factory New factory address
     */
    function setEscrowFactory(address factory) external;

    /**
     * @notice Update the fee manager address
     * @dev Only callable by DAO (owner)
     * 
     * @param feeManager_ New fee manager address
     */
    function setFeeManager(address feeManager_) external;
}
