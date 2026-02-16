// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IEscrowFactory} from "../interfaces/IEscrowFactory.sol";
import {IEscrow} from "../interfaces/IEscrow.sol";
import {IFeeManager} from "../interfaces/IFeeManager.sol";
import {IAgentRegistry} from "../interfaces/IAgentRegistry.sol";
import {EscrowTypes} from "../libraries/EscrowTypes.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";

/**
 * @title EscrowFactory
 * @author Zenland
 * @notice Factory for deploying escrow contracts as minimal proxies (EIP-1167 clones)
 * @dev Uses UUPS upgradeable pattern for factory upgrades.
 *      Escrow clones are NOT upgradeable - they use the implementation at creation time.
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    KEY FEATURES
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. Deterministic Addresses (CREATE2):
 *    - predictAddress() returns escrow address BEFORE creation
 *    - Enables PDF generation with contract address embedded
 *    - finalSalt = keccak256(userSalt, buyer) prevents salt collision across buyers
 * 
 * 2. Atomic Create+Fund:
 *    - Escrow is deployed, funded, and initialized in one transaction
 *    - Prevents front-running and initialization attacks
 *    - Protocol fee transferred directly to treasury
 * 
 * 3. Version Management:
 *    - Multiple escrow implementations can be registered
 *    - Default version used when version=0
 *    - Enables gradual rollout of new escrow logic
 * 
 * 4. Safety Guards:
 *    - expectedEscrow parameter prevents address mismatch
 *    - All parameters validated before deployment
 *    - Agent re-validated at invitation time (not just creation)
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    FRONTEND WORKFLOW
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * 1. UI generates `userSalt` (random bytes32)
 * 2. UI calls `quoteCreateEscrow(...)` → gets `predictedEscrow`, `versionUsed`, `creationFee`
 * 3. UI generates PDF including `predictedEscrow` and all terms
 * 4. UI computes `termsHash = keccak256(pdfBytes)`
 * 5. User approves token for `amount + creationFee`
 * 6. UI submits `createEscrow(..., termsHash, versionUsed, expectedEscrow=predictedEscrow)`
 * 7. Factory creates escrow at predicted address, transfers funds atomically
 */
contract EscrowFactory is 
    Initializable, 
    UUPSUpgradeable, 
    OwnableUpgradeable, 
    ReentrancyGuardUpgradeable,
    IEscrowFactory 
{
    using SafeERC20 for IERC20;
    using Clones for address;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    CONSTANTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Minimum buyer protection time (1 day)
    uint256 public constant override MIN_BUYER_PROTECTION_TIME = 1 days;

    /// @notice Default agent response timeout (7 days)
    uint256 public constant DEFAULT_AGENT_RESPONSE_TIME = 7 days;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                     STORAGE
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Maps version number to implementation address
    mapping(uint256 => address) public override escrowImplementations;

    /// @notice Latest registered version number
    uint256 public override latestVersion;

    /// @notice Default version used when version=0 is passed
    uint256 public override defaultVersion;

    /// @notice AgentRegistry contract address
    address public override agentRegistry;

    /// @notice FeeManager contract address
    address public override feeManager;

    /// @notice Maps escrow address to registration status (for trust boundary checks)
    mapping(address => bool) public override isEscrow;

    /// @notice Agent response timeout (snapshotted to each escrow at creation)
    /// @dev DAO can update this for future escrows; existing escrows keep their value
    uint256 public override agentResponseTime;

    /// @notice Seller acceptance window (snapshotted to each escrow at creation)
    /// @dev DAO can update this for future escrows; existing escrows keep their value
    uint256 public override sellerAcceptTime;

    /// @notice Optional semver metadata for each registered implementation version
    /// @dev For off-chain UX/debugging only. Empty string means "unset".
    mapping(uint256 => string) private _implementationSemver;

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                   CONSTRUCTOR
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Disable initializers on implementation contract
     * @dev Prevents initialization of the implementation itself (security best practice)
     * @custom:oz-upgrades-unsafe-allow constructor
     */
    constructor() {
        _disableInitializers();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                   INITIALIZER
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Initialize the factory proxy
     * @dev Called once after proxy deployment. Owner should be deployer initially,
     *      then transferred to DAO Timelock.
     * 
     * @param agentRegistry_ Address of the AgentRegistry contract
     * @param feeManager_ Address of the FeeManager contract
     * @param owner_ Address of the initial owner (typically deployer)
     */
    function initialize(
        address agentRegistry_,
        address feeManager_,
        address owner_
    ) external initializer {
        if (agentRegistry_ == address(0)) {
            revert EscrowErrors.Factory__AgentRegistryIsZeroAddress();
        }
        if (feeManager_ == address(0)) {
            revert EscrowErrors.Factory__FeeManagerIsZeroAddress();
        }

        __Ownable_init(owner_);
        __UUPSUpgradeable_init();
        __ReentrancyGuard_init();

        agentRegistry = agentRegistry_;
        feeManager = feeManager_;
        agentResponseTime = DEFAULT_AGENT_RESPONSE_TIME;
        sellerAcceptTime = 7 days;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               ADDRESS PREDICTION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrowFactory
     * @dev Computes deterministic address using CREATE2.
     *      finalSalt = keccak256(userSalt, buyer) ensures unique addresses per buyer.
     */
    function predictAddress(
        bytes32 userSalt,
        address buyer,
        uint256 version
    ) public view override returns (address escrow) {
        // Resolve version
        uint256 resolvedVersion = version == 0 ? defaultVersion : version;
        address implementation = escrowImplementations[resolvedVersion];
        
        if (implementation == address(0)) {
            revert EscrowErrors.Factory__VersionNotRegistered(resolvedVersion);
        }

        // Compute final salt
        bytes32 finalSalt = keccak256(abi.encodePacked(userSalt, buyer));

        // Predict deterministic address
        return implementation.predictDeterministicAddress(finalSalt, address(this));
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function quoteCreateEscrow(
        bytes32 userSalt,
        address buyer,
        address token,
        uint256 amount,
        uint256 versionHint
    ) external view override returns (EscrowTypes.EscrowQuote memory quote) {
        // Resolve version
        uint256 resolvedVersion = versionHint == 0 ? defaultVersion : versionHint;

        // Compute final salt
        bytes32 finalSalt = keccak256(abi.encodePacked(userSalt, buyer));

        // Get predicted address
        address predictedEscrow = predictAddress(userSalt, buyer, resolvedVersion);

        // Calculate creation fee
        uint256 creationFee = IFeeManager(feeManager).calculateFee(token, amount);

        return EscrowTypes.EscrowQuote({
            predictedEscrow: predictedEscrow,
            finalSalt: finalSalt,
            versionUsed: resolvedVersion,
            creationFee: creationFee,
            assignmentFee: 0
        });
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function quoteCreateEscrowWithAgent(
        bytes32 userSalt,
        address buyer,
        address agent,
        address token,
        uint256 amount,
        uint256 versionHint
    ) external view override returns (EscrowTypes.EscrowQuote memory quote) {
        // Agent cannot be the same as buyer (unless locked escrow with agent=0)
        if (agent != address(0) && agent == buyer) {
            revert EscrowErrors.Factory__AgentIsBuyer();
        }

        // Resolve version
        uint256 resolvedVersion = versionHint == 0 ? defaultVersion : versionHint;

        // Compute final salt
        bytes32 finalSalt = keccak256(abi.encodePacked(userSalt, buyer));

        // Get predicted address
        address predictedEscrow = predictAddress(userSalt, buyer, resolvedVersion);

        // Calculate creation fee
        uint256 creationFee = IFeeManager(feeManager).calculateFee(token, amount);

        // Calculate assignment fee (0 if no agent)
        uint256 assignmentFee = 0;
        if (agent != address(0)) {
            uint256 assignmentFeeBps = IAgentRegistry(agentRegistry).getAgentAssignmentFeeBps(agent);
            assignmentFee = (amount * assignmentFeeBps) / 10_000;
        }

        return EscrowTypes.EscrowQuote({
            predictedEscrow: predictedEscrow,
            finalSalt: finalSalt,
            versionUsed: resolvedVersion,
            creationFee: creationFee,
            assignmentFee: assignmentFee
        });
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               ESCROW CREATION
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrowFactory
     */
    function createEscrow(
        EscrowTypes.CreateEscrowParams calldata params
    ) external override nonReentrant returns (address escrow) {
        return _createEscrow(params);
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function createEscrowWithPermit(
        EscrowTypes.CreateEscrowParams calldata params,
        EscrowTypes.PermitParams calldata permit
    ) external override nonReentrant returns (address escrow) {
        // Calculate total amount needed
        uint256 creationFee = IFeeManager(feeManager).calculateFee(params.token, params.amount);
        uint256 assignmentFee;
        if (params.agent != address(0)) {
            uint256 assignmentFeeBps = IAgentRegistry(agentRegistry).getAgentAssignmentFeeBps(params.agent);
            assignmentFee = (params.amount * assignmentFeeBps) / 10_000;
        }
        uint256 totalAmount = params.amount + creationFee + assignmentFee;

        // Try permit (may fail for non-permit tokens like USDT)
        try IERC20Permit(params.token).permit(
            msg.sender,
            address(this),
            totalAmount,
            permit.deadline,
            permit.v,
            permit.r,
            permit.s
        ) {} catch {
            // Permit failed - check if we have sufficient allowance
            uint256 allowance = IERC20(params.token).allowance(msg.sender, address(this));
            if (allowance < totalAmount) {
                revert EscrowErrors.Factory__PermitFailed();
            }
        }

        return _createEscrow(params);
    }

    /**
     * @notice Internal function to create an escrow
     * @dev Performs all validation, deploys clone, transfers funds, initializes escrow.
     *      Uses scoped blocks to manage stack depth.
     * @param params CreateEscrowParams struct containing all escrow parameters
     * @return escrow The address of the created escrow
     */
    function _createEscrow(
        EscrowTypes.CreateEscrowParams calldata params
    ) internal returns (address escrow) {
        address buyer = msg.sender;
        uint256 contractValueWad;
        uint256 resolvedVersion;

        // ═══════════════════════════════════════════════════════════════════════════════
        //                                VALIDATIONS
        // ═══════════════════════════════════════════════════════════════════════════════
        {
            // Validate seller
            if (params.seller == address(0)) {
                revert EscrowErrors.Factory__SellerIsZeroAddress();
            }
            if (params.seller == buyer) {
                revert EscrowErrors.Factory__SellerIsBuyer();
            }

            // Validate token
            if (!IFeeManager(feeManager).validateToken(params.token)) {
                revert EscrowErrors.Factory__TokenNotWhitelisted(params.token);
            }

            // Validate amount
            uint256 tokenMinimum = IFeeManager(feeManager).getTokenMinimum(params.token);
            if (params.amount < tokenMinimum) {
                revert EscrowErrors.Factory__AmountBelowMinimum(params.amount, tokenMinimum);
            }

            // Validate buyer protection time
            if (params.buyerProtectionTime < MIN_BUYER_PROTECTION_TIME) {
                revert EscrowErrors.Factory__ProtectionTimeTooShort(
                    params.buyerProtectionTime,
                    MIN_BUYER_PROTECTION_TIME
                );
            }

            // Get token decimals and calculate WAD value
            uint8 tokenDecimals = IERC20Metadata(params.token).decimals();
            if (tokenDecimals > 18) {
                revert EscrowErrors.Factory__TokenDecimalsExceedWad(params.token, tokenDecimals);
            }
            contractValueWad = params.amount * (10 ** (18 - tokenDecimals));

            // Validate agent (if provided)
            if (params.agent != address(0)) {
                if (params.agent == buyer) {
                    revert EscrowErrors.Factory__AgentIsBuyer();
                }
                if (params.agent == params.seller) {
                    revert EscrowErrors.Factory__AgentIsSeller();
                }
                if (!IAgentRegistry(agentRegistry).validateAgentForContract(params.agent, contractValueWad)) {
                    revert EscrowErrors.Factory__AgentInvalid(params.agent);
                }
            }
            // Note: agent == address(0) is allowed for "locked" escrows
        }

        // ═══════════════════════════════════════════════════════════════════════════════
        //                              DEPLOY CLONE
        // ═══════════════════════════════════════════════════════════════════════════════
        {
            // Resolve version
            resolvedVersion = params.version == 0 ? defaultVersion : params.version;
            address implementation = escrowImplementations[resolvedVersion];
            if (implementation == address(0)) {
                revert EscrowErrors.Factory__VersionNotRegistered(resolvedVersion);
            }

            // Compute final salt and deploy clone
            bytes32 finalSalt = keccak256(abi.encodePacked(params.userSalt, buyer));
            escrow = implementation.cloneDeterministic(finalSalt);

            // Safety check: verify address matches expected
            if (params.expectedEscrow != address(0) && escrow != params.expectedEscrow) {
                revert EscrowErrors.Factory__AddressMismatch(escrow, params.expectedEscrow);
            }

            // Register escrow
            isEscrow[escrow] = true;
        }

        // ═══════════════════════════════════════════════════════════════════════════════
        //                              TRANSFER FUNDS
        // ═══════════════════════════════════════════════════════════════════════════════
        uint256 creationFee;
        {
            creationFee = IFeeManager(feeManager).calculateFee(params.token, params.amount);
            address treasury = IFeeManager(feeManager).treasury();

            // Calculate assignment fee (0 if locked)
            uint256 assignmentFee;
            if (params.agent != address(0)) {
                uint256 assignmentFeeBps = IAgentRegistry(agentRegistry).getAgentAssignmentFeeBps(params.agent);
                assignmentFee = (params.amount * assignmentFeeBps) / 10_000;
            }

            // Transfer creation fee to treasury
            if (creationFee > 0) {
                IERC20(params.token).safeTransferFrom(buyer, treasury, creationFee);
                emit EscrowEvents.ProtocolFeePaid(buyer, params.token, creationFee);
            }

            // Transfer assignment fee directly to agent
            if (assignmentFee > 0) {
                IERC20(params.token).safeTransferFrom(buyer, params.agent, assignmentFee);
                emit EscrowEvents.AgentAssignmentFeePaid(buyer, params.agent, params.token, assignmentFee);
            }

            // Transfer escrow amount to the new escrow contract
            IERC20(params.token).safeTransferFrom(buyer, escrow, params.amount);
        }

        // ═══════════════════════════════════════════════════════════════════════════════
        //                            INITIALIZE ESCROW
        // ═══════════════════════════════════════════════════════════════════════════════
        {
            // Prepare initialization parameters
            EscrowTypes.EscrowInitParams memory initParams = EscrowTypes.EscrowInitParams({
                buyer: buyer,
                seller: params.seller,
                agent: params.agent,
                token: params.token,
                amount: params.amount,
                buyerProtectionTime: params.buyerProtectionTime,
                termsHash: params.termsHash,
                agentResponseTime: agentResponseTime, // Snapshot current value
                sellerAcceptTime: sellerAcceptTime, // Snapshot current value
                contractValueWad: contractValueWad,
                factory: address(this),
                feeManager: feeManager,
                agentRegistry: agentRegistry
            });

            // Initialize the escrow
            IEscrow(escrow).initialize(initParams);
        }

        // Emit creation event (using minimal variables in scope)
        emit EscrowEvents.EscrowCreated(
            escrow,
            buyer,
            params.seller,
            params.agent,
            params.token,
            params.amount,
            creationFee,
            resolvedVersion
        );
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              ADMIN FUNCTIONS (DAO)
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @inheritdoc IEscrowFactory
     */
    function registerImplementation(
        uint256 version,
        address implementation
    ) external override onlyOwner {
        if (version == 0) {
            revert EscrowErrors.Factory__VersionZeroReserved();
        }
        if (implementation == address(0)) {
            revert EscrowErrors.Factory__ImplementationIsZeroAddress();
        }

        escrowImplementations[version] = implementation;

        // Update latest version if higher
        if (version > latestVersion) {
            latestVersion = version;
        }

        emit EscrowEvents.ImplementationRegistered(version, implementation);
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function setDefaultVersion(uint256 version) external override onlyOwner {
        if (escrowImplementations[version] == address(0)) {
            revert EscrowErrors.Factory__VersionNotRegistered(version);
        }

        defaultVersion = version;
        emit EscrowEvents.DefaultVersionSet(version);
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function setAgentRegistry(address agentRegistry_) external override onlyOwner {
        if (agentRegistry_ == address(0)) {
            revert EscrowErrors.Factory__AgentRegistryIsZeroAddress();
        }
        agentRegistry = agentRegistry_;
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function setFeeManager(address feeManager_) external override onlyOwner {
        if (feeManager_ == address(0)) {
            revert EscrowErrors.Factory__FeeManagerIsZeroAddress();
        }
        feeManager = feeManager_;
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function setAgentResponseTime(uint256 responseTime) external override onlyOwner {
        uint256 oldValue = agentResponseTime;
        agentResponseTime = responseTime;
        emit EscrowEvents.AgentResponseTimeUpdated(oldValue, responseTime);
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function setSellerAcceptTime(uint256 acceptTime) external override onlyOwner {
        uint256 oldValue = sellerAcceptTime;
        sellerAcceptTime = acceptTime;
        emit EscrowEvents.SellerAcceptTimeUpdated(oldValue, acceptTime);
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function implementationSemver(uint256 version)
        external
        view
        override
        returns (string memory)
    {
        return _implementationSemver[version];
    }

    /**
     * @inheritdoc IEscrowFactory
     */
    function setImplementationSemver(uint256 version, string calldata semver)
        external
        override
        onlyOwner
    {
        if (escrowImplementations[version] == address(0)) {
            revert EscrowErrors.Factory__VersionNotRegistered(version);
        }

        _implementationSemver[version] = semver;
        emit EscrowEvents.ImplementationSemverSet(version, semver);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 UUPS UPGRADE
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Authorize upgrade to new implementation
     * @dev Only owner (DAO Timelock) can authorize upgrades
     * @param newImplementation Address of the new implementation
     */
    function _authorizeUpgrade(address newImplementation) internal override onlyOwner {
        // Owner (DAO) authorization is sufficient
        // Additional validation could be added here if needed
    }
}
