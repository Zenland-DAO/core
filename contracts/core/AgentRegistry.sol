// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IAgentRegistry} from "../interfaces/IAgentRegistry.sol";
import {IFeeManager} from "../interfaces/IFeeManager.sol";
import {IEscrowFactory} from "../interfaces/IEscrowFactory.sol";
import {EscrowTypes} from "../libraries/EscrowTypes.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";

/**
 * @title AgentRegistry
 * @author Zenland
 * @notice Manages agent registration, dual staking, MAV calculation, and reputation
 * @dev Agents must stake both stablecoins (for MAV) and DAO tokens (for alignment).
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    DUAL STAKING MODEL
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. Stablecoin Stake (USDC/USDT):
 *    - Determines MAV (Maximum Arbitratable Value)
 *    - Normalized to 18-decimal WAD for cross-token comparison
 *    - MAV = normalizedStakeWad * mavMultiplier
 * 
 * 2. DAO Token Stake:
 *    - Aligns agent incentives with protocol
 *    - Subject to DAO slashing for misconduct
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
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    SECURITY NOTES
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * - Trust Boundary: Only registered escrows can call onCaseOpened/onCaseClosed
 * - activeCases prevents unstaking during active disputes (griefing protection)
 * - Cooldown period prevents "unstake-then-collude" attacks
 * - FeeManager is the source of truth for accepted stablecoins
 */
contract AgentRegistry is IAgentRegistry, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    CONSTANTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Maximum description length in characters
    uint256 public constant MAX_DESCRIPTION_LENGTH = 150;

    /// @notice Maximum contact info length in characters
    uint256 public constant MAX_CONTACT_LENGTH = 50;

    /// @notice Maximum agent fee allowed (10% = 1000 bps)
    /// @dev Hard cap to prevent agents from taking majority of funds
    uint256 public constant MAX_ALLOWED_FEE_BPS = 1000;

    /// @notice Basis points denominator
    uint256 public constant BPS_DENOMINATOR = 10000;

    /// @notice WAD precision (18 decimals)
    uint256 public constant WAD = 1e18;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                     STORAGE
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice DAO token used for alignment staking
    address public override daoToken;

    /// @notice EscrowFactory address for trust boundary checks
    address public override escrowFactory;

    /// @notice FeeManager address for stablecoin validation
    address public feeManager;

    /// @notice Agent information mapping
    mapping(address => EscrowTypes.AgentInfo) private _agents;

    /// @notice List of all registered agents for enumeration
    address[] private _agentList;

    /// @notice Index of each agent in the list (1-indexed for existence check)
    mapping(address => uint256) private _agentIndex;

    // DAO-controlled parameters
    /// @notice Minimum stablecoin stake required (in WAD, 18 decimals)
    uint256 public minStablecoinStake;

    /// @notice Minimum DAO token stake required
    uint256 public minDaoTokenStake;

    /// @notice Maximum assignment fee in basis points (paid at escrow creation)
    uint256 public maxAssignmentFeeBps;

    /// @notice Maximum dispute fee in basis points (paid on resolution)
    uint256 public maxDisputeFeeBps;

    /// @notice MAV multiplier (e.g., 20 means agent can arbitrate 20x their stake)
    uint256 public mavMultiplier;

    /// @notice Cooldown period before unstake can be executed (in seconds)
    uint256 public unstakeCooldown;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    MODIFIERS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Restricts function to registered escrow contracts only
     * @dev Checks Factory.isEscrow(msg.sender) for trust boundary
     */
    modifier onlyEscrow() {
        if (escrowFactory == address(0)) {
            revert EscrowErrors.Agent__FactoryIsZeroAddress();
        }
        if (!IEscrowFactory(escrowFactory).isEscrow(msg.sender)) {
            revert EscrowErrors.Agent__NotEscrow();
        }
        _;
    }

    /**
     * @notice Restricts function to registered agents only
     */
    modifier onlyRegisteredAgent() {
        if (!_agents[msg.sender].isActive) {
            revert EscrowErrors.Agent__NotRegistered();
        }
        _;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                   CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Initialize the AgentRegistry with initial parameters
     * @dev Sets sensible defaults for V1. Owner should be deployer initially,
     *      then transferred to DAO Timelock.
     * 
     * @param initialOwner Address of the initial owner (typically deployer)
     * @param daoToken_ Address of the DAO token for staking
     * @param feeManager_ Address of the FeeManager for token validation
     */
    constructor(
        address initialOwner,
        address daoToken_,
        address feeManager_
    ) Ownable(initialOwner) {
        if (daoToken_ == address(0)) {
            revert EscrowErrors.Agent__DaoTokenIsZeroAddress();
        }
        if (feeManager_ == address(0)) {
            revert EscrowErrors.Agent__FeeManagerIsZeroAddress();
        }

        daoToken = daoToken_;
        feeManager = feeManager_;

        // Set V1 defaults
        minStablecoinStake = 1 * WAD;       // $1 minimum (in WAD)
        minDaoTokenStake = 100 * WAD;       // 100 DAO tokens minimum
        maxAssignmentFeeBps = MAX_ALLOWED_FEE_BPS;  // 10% max assignment fee
        maxDisputeFeeBps = MAX_ALLOWED_FEE_BPS;     // 10% max dispute fee
        mavMultiplier = 20;                  // Can arbitrate 20x stake
        unstakeCooldown = 30 days;           // 30 days cooldown

        // Emit initial parameter snapshot for indexers.
        // (Constructor events are captured in the deployment tx logs.)
        emit EscrowEvents.MavMultiplierUpdated(0, mavMultiplier);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                AGENT VALIDATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IAgentRegistry
     * @dev Checks all conditions for agent eligibility:
     *      - Must be active (registered and staked)
     *      - Must be available (not disabled by agent)
     *      - MAV must be >= contractValueWad
     */
    function validateAgentForContract(
        address agent,
        uint256 contractValueWad
    ) external view override returns (bool isValid) {
        EscrowTypes.AgentInfo storage info = _agents[agent];
        
        // Check active status
        if (!info.isActive) {
            return false;
        }

        // Check availability
        if (!info.isAvailable) {
            return false;
        }

        // Check MAV >= contract value
        uint256 mav = info.normalizedStakeWad * mavMultiplier;
        if (mav < contractValueWad) {
            return false;
        }

        return true;
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function getMaxArbitratableValue(address agent) external view override returns (uint256 mav) {
        return _agents[agent].normalizedStakeWad * mavMultiplier;
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function getAgentDisputeFeeBps(address agent)
        external
        view
        override
        returns (uint256 feeBps)
    {
        return _agents[agent].disputeFeeBps;
    }

    function getAgentAssignmentFeeBps(address agent)
        external
        view
        override
        returns (uint256 feeBps)
    {
        return _agents[agent].assignmentFeeBps;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                            ESCROW CALLBACK FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IAgentRegistry
     * @dev Called by escrow when agent is invited to a dispute.
     *      Increments activeCases to prevent unstaking during dispute.
     */
    function onCaseOpened(address agent) external override onlyEscrow {
        EscrowTypes.AgentInfo storage info = _agents[agent];
        
        // Increment active cases
        info.activeCases++;
        info.lastEngagementTimestamp = block.timestamp;
    }

    /**
     * @inheritdoc IAgentRegistry
     * @dev Called by escrow when case is resolved or timed out.
     *      Decrements activeCases and updates reputation.
     */
    function onCaseClosed(address agent, bool timedOut) external override onlyEscrow {
        EscrowTypes.AgentInfo storage info = _agents[agent];
        
        // Decrement active cases (safe: onCaseOpened always called first)
        if (info.activeCases > 0) {
            info.activeCases--;
        }
        
        // Update reputation
        info.totalResolved++;
        info.lastEngagementTimestamp = block.timestamp;

        emit EscrowEvents.ResolutionRecorded(agent, timedOut);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               AGENT REGISTRATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IAgentRegistry
     * @dev Validates all inputs and transfers both stakes from caller.
     */
    function registerAgent(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact
    ) external override nonReentrant {
        _registerAgent(
            stablecoinToken,
            stablecoinAmount,
            daoTokenAmount,
            assignmentFeeBps,
            disputeFeeBps,
            description,
            contact
        );
    }

    /**
     * @inheritdoc IAgentRegistry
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
    ) external override nonReentrant {
        // Optional stablecoin permit
        _tryPermitOrCheckAllowance(
            stablecoinToken,
            stablecoinAmount,
            stablecoinPermit
        );

        // Optional DAO token permit
        _tryPermitOrCheckAllowance(
            daoToken,
            daoTokenAmount,
            daoTokenPermit
        );

        _registerAgent(
            stablecoinToken,
            stablecoinAmount,
            daoTokenAmount,
            assignmentFeeBps,
            disputeFeeBps,
            description,
            contact
        );
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function increaseStablecoinStake(uint256 amount) external override onlyRegisteredAgent nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[msg.sender];

        // Transfer additional stake
        IERC20(info.stablecoinToken).safeTransferFrom(msg.sender, address(this), amount);

        // Update stake values
        info.stablecoinStake += amount;
        info.normalizedStakeWad += amount * (10 ** (18 - info.stablecoinDecimals));

        emit EscrowEvents.StablecoinStakeIncreased(msg.sender, info.stablecoinStake);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function increaseStablecoinStakeWithPermit(
        uint256 amount,
        EscrowTypes.PermitParams calldata stablecoinPermit
    ) external override onlyRegisteredAgent nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[msg.sender];

        _tryPermitOrCheckAllowance(
            info.stablecoinToken,
            amount,
            stablecoinPermit
        );

        // Transfer additional stake
        IERC20(info.stablecoinToken).safeTransferFrom(msg.sender, address(this), amount);

        // Update stake values
        info.stablecoinStake += amount;
        info.normalizedStakeWad += amount * (10 ** (18 - info.stablecoinDecimals));

        emit EscrowEvents.StablecoinStakeIncreased(msg.sender, info.stablecoinStake);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function increaseDaoTokenStake(uint256 amount) external override onlyRegisteredAgent nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[msg.sender];

        // Transfer additional stake
        IERC20(daoToken).safeTransferFrom(msg.sender, address(this), amount);

        // Update stake
        info.daoTokenStake += amount;

        emit EscrowEvents.DaoTokenStakeIncreased(msg.sender, info.daoTokenStake);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function increaseDaoTokenStakeWithPermit(
        uint256 amount,
        EscrowTypes.PermitParams calldata daoTokenPermit
    ) external override onlyRegisteredAgent nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[msg.sender];

        _tryPermitOrCheckAllowance(
            daoToken,
            amount,
            daoTokenPermit
        );

        // Transfer additional stake
        IERC20(daoToken).safeTransferFrom(msg.sender, address(this), amount);

        // Update stake
        info.daoTokenStake += amount;

        emit EscrowEvents.DaoTokenStakeIncreased(msg.sender, info.daoTokenStake);
    }

    /**
     * @inheritdoc IAgentRegistry
     * @dev Requirements:
     *      - Agent must be unavailable (isAvailable == false)
     *      - Agent must have no active cases
     *      - Engagement cooldown must have passed (30 days since last case)
     */
    function executeUnstake() external override onlyRegisteredAgent nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[msg.sender];

        // Check agent has disabled availability (required before unstaking)
        if (info.isAvailable) {
            revert EscrowErrors.Agent__MustBeUnavailable();
        }

        // Check no active cases
        if (info.activeCases > 0) {
            revert EscrowErrors.Agent__HasActiveCases(info.activeCases);
        }

        // Check engagement cooldown (30 days since last case)
        if (info.lastEngagementTimestamp > 0) {
            uint256 engagementReadyAt = info.lastEngagementTimestamp + unstakeCooldown;
            if (block.timestamp < engagementReadyAt) {
                revert EscrowErrors.Agent__EngagementCooldownActive(
                    info.lastEngagementTimestamp,
                    unstakeCooldown
                );
            }
        }

        // Store amounts before clearing
        uint256 stablecoinAmount = info.stablecoinStake;
        uint256 daoTokenAmount = info.daoTokenStake;
        address stablecoinToken = info.stablecoinToken;

        // Remove from agent list
        _removeFromAgentList(msg.sender);

        // Clear agent info
        delete _agents[msg.sender];

        // Return stakes
        IERC20(stablecoinToken).safeTransfer(msg.sender, stablecoinAmount);
        IERC20(daoToken).safeTransfer(msg.sender, daoTokenAmount);

        emit EscrowEvents.AgentUnstaked(msg.sender, stablecoinAmount, daoTokenAmount);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               AGENT SETTINGS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IAgentRegistry
     */
    function setAvailability(bool available) external override onlyRegisteredAgent {
        _agents[msg.sender].isAvailable = available;
        emit EscrowEvents.AgentAvailabilitySet(msg.sender, available);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function updateAgentProfile(
        string calldata description,
        string calldata contact
    ) external override onlyRegisteredAgent {
        // Validate lengths
        if (bytes(description).length > MAX_DESCRIPTION_LENGTH) {
            revert EscrowErrors.Agent__DescriptionTooLong(bytes(description).length, MAX_DESCRIPTION_LENGTH);
        }
        if (bytes(contact).length > MAX_CONTACT_LENGTH) {
            revert EscrowErrors.Agent__ContactTooLong(bytes(contact).length, MAX_CONTACT_LENGTH);
        }

        _agents[msg.sender].description = description;
        _agents[msg.sender].contact = contact;

        emit EscrowEvents.AgentProfileUpdated(msg.sender, description, contact);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function updateAgentDisputeFee(uint256 feeBps) external override onlyRegisteredAgent {
        if (feeBps > maxDisputeFeeBps) {
            revert EscrowErrors.Agent__FeeExceedsMax(feeBps, maxDisputeFeeBps);
        }

        uint256 oldFeeBps = _agents[msg.sender].disputeFeeBps;
        _agents[msg.sender].disputeFeeBps = feeBps;
        emit EscrowEvents.AgentDisputeFeeUpdated(msg.sender, oldFeeBps, feeBps);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function updateAgentAssignmentFee(uint256 feeBps) external override onlyRegisteredAgent {
        if (feeBps > maxAssignmentFeeBps) {
            revert EscrowErrors.Agent__FeeExceedsMax(feeBps, maxAssignmentFeeBps);
        }

        uint256 oldFeeBps = _agents[msg.sender].assignmentFeeBps;
        _agents[msg.sender].assignmentFeeBps = feeBps;
        emit EscrowEvents.AgentAssignmentFeeUpdated(msg.sender, oldFeeBps, feeBps);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  VIEW FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IAgentRegistry
     */
    function getAgentInfo(
        address agent
    ) external view override returns (EscrowTypes.AgentInfo memory info) {
        return _agents[agent];
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function getAgentList() external view override returns (address[] memory agents) {
        return _agentList;
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function isAgent(address agent) external view override returns (bool isRegistered) {
        return _agents[agent].isActive;
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function getParameters() external view override returns (
        uint256 minStablecoinStake_,
        uint256 minDaoTokenStake_,
        uint256 maxAssignmentFeeBps_,
        uint256 maxDisputeFeeBps_,
        uint256 mavMultiplier_,
        uint256 unstakeCooldown_
    ) {
        return (
            minStablecoinStake,
            minDaoTokenStake,
            maxAssignmentFeeBps,
            maxDisputeFeeBps,
            mavMultiplier,
            unstakeCooldown
        );
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              DAO ADMIN FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IAgentRegistry
     */
    function slashStablecoin(
        address agent,
        uint256 amount,
        address recipient
    ) external override onlyOwner nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[agent];
        
        if (!info.isActive) {
            revert EscrowErrors.Agent__NotRegistered();
        }
        if (amount > info.stablecoinStake) {
            revert EscrowErrors.Agent__SlashExceedsStake(amount, info.stablecoinStake);
        }

        // Update stake values
        info.stablecoinStake -= amount;
        
        // Calculate normalized reduction
        uint256 normalizedReduction = amount * (10 ** (18 - info.stablecoinDecimals));
        info.normalizedStakeWad -= normalizedReduction;

        // Transfer slashed amount
        IERC20(info.stablecoinToken).safeTransfer(recipient, amount);

        emit EscrowEvents.StablecoinSlashed(agent, amount, recipient);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function slashDaoToken(
        address agent,
        uint256 amount,
        address recipient
    ) external override onlyOwner nonReentrant {
        EscrowTypes.AgentInfo storage info = _agents[agent];
        
        if (!info.isActive) {
            revert EscrowErrors.Agent__NotRegistered();
        }
        if (amount > info.daoTokenStake) {
            revert EscrowErrors.Agent__SlashExceedsStake(amount, info.daoTokenStake);
        }

        // Update stake
        info.daoTokenStake -= amount;

        // Transfer slashed amount
        IERC20(daoToken).safeTransfer(recipient, amount);

        emit EscrowEvents.DaoTokenSlashed(agent, amount, recipient);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function setMinStablecoinStake(uint256 amount) external override onlyOwner {
        minStablecoinStake = amount;
        emit EscrowEvents.ParameterUpdated("minStablecoinStake", amount);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function setMinDaoTokenStake(uint256 amount) external override onlyOwner {
        minDaoTokenStake = amount;
        emit EscrowEvents.ParameterUpdated("minDaoTokenStake", amount);
    }

    /**
     * @inheritdoc IAgentRegistry
     * @dev Enforces hard cap of MAX_ALLOWED_FEE_BPS (10%)
     */
    function setMaxAssignmentFeeBps(uint256 bps) external override onlyOwner {
        // V1: Hard cap at 10%
        if (bps > MAX_ALLOWED_FEE_BPS) {
            bps = MAX_ALLOWED_FEE_BPS;
        }
        maxAssignmentFeeBps = bps;
        emit EscrowEvents.ParameterUpdated("maxAssignmentFeeBps", bps);
    }

    /**
     * @inheritdoc IAgentRegistry
     * @dev Enforces hard cap of MAX_ALLOWED_FEE_BPS (10%)
     */
    function setMaxDisputeFeeBps(uint256 bps) external override onlyOwner {
        // V1: Hard cap at 10%
        if (bps > MAX_ALLOWED_FEE_BPS) {
            bps = MAX_ALLOWED_FEE_BPS;
        }
        maxDisputeFeeBps = bps;
        emit EscrowEvents.ParameterUpdated("maxDisputeFeeBps", bps);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function setMavMultiplier(uint256 multiplier) external override onlyOwner {
        uint256 old = mavMultiplier;
        mavMultiplier = multiplier;
        emit EscrowEvents.ParameterUpdated("mavMultiplier", multiplier);
        emit EscrowEvents.MavMultiplierUpdated(old, multiplier);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function setUnstakeCooldown(uint256 period) external override onlyOwner {
        unstakeCooldown = period;
        emit EscrowEvents.ParameterUpdated("unstakeCooldown", period);
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function setEscrowFactory(address factory) external override onlyOwner {
        if (factory == address(0)) {
            revert EscrowErrors.Agent__FactoryIsZeroAddress();
        }
        escrowFactory = factory;
    }

    /**
     * @inheritdoc IAgentRegistry
     */
    function setFeeManager(address feeManager_) external override onlyOwner {
        if (feeManager_ == address(0)) {
            revert EscrowErrors.Agent__FeeManagerIsZeroAddress();
        }
        feeManager = feeManager_;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                INTERNAL FUNCTIONS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Remove agent from the enumerable list
     * @dev Uses swap-and-pop for gas efficiency
     * 
     * @param agent Address to remove
     */
    function _removeFromAgentList(address agent) internal {
        uint256 index = _agentIndex[agent];
        if (index == 0) return; // Not in list

        uint256 arrayIndex = index - 1; // Convert to 0-indexed
        uint256 lastIndex = _agentList.length - 1;

        if (arrayIndex != lastIndex) {
            // Swap with last element
            address lastAgent = _agentList[lastIndex];
            _agentList[arrayIndex] = lastAgent;
            _agentIndex[lastAgent] = index; // Store 1-indexed
        }

        // Remove last element
        _agentList.pop();
        delete _agentIndex[agent];
    }

    /**
     * @notice Shared agent registration implementation
     * @dev Contains the full registerAgent logic to avoid duplication between registerAgent and registerAgentWithPermit.
     */
    function _registerAgent(
        address stablecoinToken,
        uint256 stablecoinAmount,
        uint256 daoTokenAmount,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        string calldata description,
        string calldata contact
    ) internal {
        // Check not already registered
        if (_agents[msg.sender].isActive) {
            revert EscrowErrors.Agent__AlreadyRegistered();
        }

        // Validate stablecoin is whitelisted
        if (!IFeeManager(feeManager).validateToken(stablecoinToken)) {
            revert EscrowErrors.Agent__StablecoinNotAccepted(stablecoinToken);
        }

        // Get token decimals and validate
        uint8 decimals = IERC20Metadata(stablecoinToken).decimals();
        if (decimals > 18) {
            revert EscrowErrors.Agent__TokenDecimalsExceedWad(stablecoinToken, decimals);
        }

        // Calculate normalized stake in WAD
        uint256 normalizedStakeWad = stablecoinAmount * (10 ** (18 - decimals));

        // Validate minimum stakes
        if (normalizedStakeWad < minStablecoinStake) {
            revert EscrowErrors.Agent__StablecoinStakeTooLow(normalizedStakeWad, minStablecoinStake);
        }
        if (daoTokenAmount < minDaoTokenStake) {
            revert EscrowErrors.Agent__DaoTokenStakeTooLow(daoTokenAmount, minDaoTokenStake);
        }

        // Validate fees (agents can set fees to 0, but not above max)
        if (assignmentFeeBps > maxAssignmentFeeBps) {
            revert EscrowErrors.Agent__FeeExceedsMax(assignmentFeeBps, maxAssignmentFeeBps);
        }
        if (disputeFeeBps > maxDisputeFeeBps) {
            revert EscrowErrors.Agent__FeeExceedsMax(disputeFeeBps, maxDisputeFeeBps);
        }

        // Validate profile fields
        if (bytes(description).length > MAX_DESCRIPTION_LENGTH) {
            revert EscrowErrors.Agent__DescriptionTooLong(bytes(description).length, MAX_DESCRIPTION_LENGTH);
        }
        if (bytes(contact).length > MAX_CONTACT_LENGTH) {
            revert EscrowErrors.Agent__ContactTooLong(bytes(contact).length, MAX_CONTACT_LENGTH);
        }

        // Transfer stakes
        IERC20(stablecoinToken).safeTransferFrom(msg.sender, address(this), stablecoinAmount);
        IERC20(daoToken).safeTransferFrom(msg.sender, address(this), daoTokenAmount);

        // Store agent info
        _agents[msg.sender] = EscrowTypes.AgentInfo({
            isActive: true,
            isAvailable: true,
            stablecoinToken: stablecoinToken,
            stablecoinDecimals: decimals,
            stablecoinStake: stablecoinAmount,
            normalizedStakeWad: normalizedStakeWad,
            daoTokenStake: daoTokenAmount,
            disputeFeeBps: disputeFeeBps,
            assignmentFeeBps: assignmentFeeBps,
            description: description,
            contact: contact,
            lastEngagementTimestamp: 0,
            totalResolved: 0,
            registrationTime: block.timestamp,
            activeCases: 0
        });

        // Add to enumerable list
        _agentList.push(msg.sender);
        _agentIndex[msg.sender] = _agentList.length;

        emit EscrowEvents.AgentRegistered(
            msg.sender,
            stablecoinToken,
            stablecoinAmount,
            daoTokenAmount,
            decimals,
            disputeFeeBps,
            assignmentFeeBps,
            description,
            contact
        );
    }

    /**
     * @notice Attempts an ERC20 permit, and falls back to allowance check.
     * @dev Passing deadline=0 will skip permit attempt.
     */
    function _tryPermitOrCheckAllowance(
        address token,
        uint256 amount,
        EscrowTypes.PermitParams calldata permit
    ) internal {
        // Skip permit attempt
        if (permit.deadline != 0) {
            // Try permit (may fail for non-permit tokens like USDT)
            try IERC20Permit(token).permit(
                msg.sender,
                address(this),
                amount,
                permit.deadline,
                permit.v,
                permit.r,
                permit.s
            ) {} catch {
                // Permit failed - check if we have sufficient allowance
                uint256 allowance = IERC20(token).allowance(msg.sender, address(this));
                if (allowance < amount) {
                    revert EscrowErrors.Agent__PermitFailed();
                }
            }
        } else {
            // No permit provided - require allowance
            uint256 allowance = IERC20(token).allowance(msg.sender, address(this));
            if (allowance < amount) {
                revert EscrowErrors.Agent__PermitFailed();
            }
        }
    }
}
