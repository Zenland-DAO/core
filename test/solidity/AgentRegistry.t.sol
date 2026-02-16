// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {AgentRegistry} from "../../contracts/core/AgentRegistry.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";
import {MockDAOToken} from "../../contracts/mocks/MockDAOToken.sol";
import {EscrowTypes} from "../../contracts/libraries/EscrowTypes.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";

/**
 * @title AgentRegistryTest
 * @notice Solidity unit tests for AgentRegistry
 */
contract AgentRegistryTest is Test {
    AgentRegistry public registry;
    FeeManager public feeManager;
    MockERC20 public usdc;
    MockDAOToken public daoToken;
    
    uint256 public ownerPk = 0xA11CE;
    uint256 public agentPk = 0xB0B;
    address public owner;
    address public treasury = address(0x2);
    address public agent;
    
    // Configuration
    uint256 constant STABLECOIN_STAKE = 1_000_000_000; // $1000 USDC
    uint256 constant DAO_STAKE = 1000 ether; // 1000 DAO tokens
    uint256 constant AGENT_ASSIGNMENT_FEE_BPS = 200; // 2%
    uint256 constant AGENT_DISPUTE_FEE_BPS = 300; // 3%

    function setUp() public {
        owner = vm.addr(ownerPk);
        agent = vm.addr(agentPk);

        vm.startPrank(owner);
        
        // Deploy mock tokens
        usdc = new MockERC20("USD Coin", "USDC", 6);
        daoToken = new MockDAOToken("Zenland DAO", "ZEN");
        
        // Deploy FeeManager and whitelist USDC
        feeManager = new FeeManager(owner, treasury);
        feeManager.addWhitelistedToken(
            address(usdc),
            10_000_000, // $10 min
            100, // 1%
            500_000, // $0.50 min fee
            50_000_000 // $50 max fee
        );
        
        // Deploy AgentRegistry
        registry = new AgentRegistry(owner, address(daoToken), address(feeManager));
        
        vm.stopPrank();
        
        // Fund agent
        usdc.mint(agent, STABLECOIN_STAKE);
        daoToken.mint(agent, DAO_STAKE);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                          PERMIT + STAKE INCREASE TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testIncreaseStablecoinStakeWithPermit_WorksWithoutApprove() public {
        _registerAgent();

        uint256 extra = 123_000_000; // 123 USDC
        usdc.mint(agent, extra);

        // Approve was consumed during registerAgent() (allowance reduced to 0).
        // Increase should work via permit.
        EscrowTypes.PermitParams memory p = _signPermit(
            address(usdc),
            agentPk,
            agent,
            address(registry),
            extra
        );

        vm.startPrank(agent);
        registry.increaseStablecoinStakeWithPermit(extra, p);
        vm.stopPrank();

        EscrowTypes.AgentInfo memory info = registry.getAgentInfo(agent);
        assertEq(info.stablecoinStake, STABLECOIN_STAKE + extra, "Stablecoin stake should increase");
    }

    function testIncreaseDaoTokenStakeWithPermit_WorksWithoutApprove() public {
        _registerAgent();

        uint256 extra = 5 ether;
        daoToken.mint(agent, extra);

        EscrowTypes.PermitParams memory p = _signPermit(
            address(daoToken),
            agentPk,
            agent,
            address(registry),
            extra
        );

        vm.startPrank(agent);
        registry.increaseDaoTokenStakeWithPermit(extra, p);
        vm.stopPrank();

        EscrowTypes.AgentInfo memory info = registry.getAgentInfo(agent);
        assertEq(info.daoTokenStake, DAO_STAKE + extra, "DAO stake should increase");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                 MAV CALCULATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testMAV_CalculatedCorrectly() public {
        _registerAgent();
        
        uint256 mav = registry.getMaxArbitratableValue(agent);
        
        // MAV = normalized stake * multiplier
        // Normalized: $1000 USDC = 1000 * 10^6 * 10^12 = 1000 * 10^18 WAD
        // MAV = 1000 * 10^18 * 20 = 20,000 * 10^18
        uint256 expectedMAV = 20_000 ether;
        assertEq(mav, expectedMAV, "MAV should be 20x stake in WAD");
    }

    function testValidateAgent_AcceptsWithinMAV() public {
        _registerAgent();
        
        // $10,000 contract value in WAD (within $20,000 MAV)
        uint256 contractValue = 10_000 ether;
        
        bool isValid = registry.validateAgentForContract(agent, contractValue);
        assertTrue(isValid, "Should accept contract within MAV");
    }

    function testValidateAgent_RejectsExceedingMAV() public {
        _registerAgent();
        
        // $30,000 contract value in WAD (exceeds $20,000 MAV)
        uint256 contractValue = 30_000 ether;
        
        bool isValid = registry.validateAgentForContract(agent, contractValue);
        assertFalse(isValid, "Should reject contract exceeding MAV");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  FUZZ TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Fuzz test: MAV is proportional to stake
     */
    function testFuzz_MAVProportionalToStake(uint256 stakeAmount) public {
        // Bound to realistic range: $100 - $100,000 USDC
        stakeAmount = bound(stakeAmount, 100_000_000, 100_000_000_000);
        
        // Fund and register agent with fuzzed stake
        usdc.mint(agent, stakeAmount);
        daoToken.mint(agent, DAO_STAKE);
        
        vm.startPrank(agent);
        usdc.approve(address(registry), stakeAmount + STABLECOIN_STAKE);
        daoToken.approve(address(registry), DAO_STAKE * 2);
        registry.registerAgent(
            address(usdc),
            stakeAmount,
            DAO_STAKE,
            AGENT_ASSIGNMENT_FEE_BPS,
            AGENT_DISPUTE_FEE_BPS,
            "Test",
            "test"
        );
        vm.stopPrank();
        
        uint256 mav = registry.getMaxArbitratableValue(agent);
        
        // Normalized stake = stakeAmount * 10^12 (USDC has 6 decimals, WAD has 18)
        // MAV = normalizedStake * 20
        uint256 normalizedStake = stakeAmount * 1e12;
        uint256 expectedMAV = normalizedStake * 20;
        
        assertEq(mav, expectedMAV, "MAV should be 20x normalized stake");
    }

    /**
     * @notice Fuzz test: Contract value at MAV boundary
     */
    function testFuzz_MAVBoundaryValidation(uint256 contractValue) public {
        _registerAgent();
        
        uint256 mav = registry.getMaxArbitratableValue(agent);
        
        // Bound contract value around MAV
        contractValue = bound(contractValue, 1 ether, mav * 2);
        
        bool isValid = registry.validateAgentForContract(agent, contractValue);
        
        if (contractValue <= mav) {
            assertTrue(isValid, "Should accept value <= MAV");
        } else {
            assertFalse(isValid, "Should reject value > MAV");
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              STAKE NORMALIZATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testNormalization_6DecimalToken() public {
        _registerAgent();
        
        // Get agent info as struct
        EscrowTypes.AgentInfo memory info = registry.getAgentInfo(agent);
        
        // Native stake should be original amount
        assertEq(info.stablecoinStake, STABLECOIN_STAKE, "Native stake incorrect");
        
        // Normalized should be stake * 10^12
        uint256 expectedNormalized = STABLECOIN_STAKE * 1e12;
        assertEq(info.normalizedStakeWad, expectedNormalized, "Normalized stake incorrect");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              REGISTRATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testRegister_SetsAllFields() public {
        _registerAgent();
        
        EscrowTypes.AgentInfo memory info = registry.getAgentInfo(agent);
        
        assertTrue(info.isActive, "Should be active");
        assertTrue(info.isAvailable, "Should be available");
        assertEq(info.stablecoinToken, address(usdc), "Wrong stablecoin");
        assertEq(info.stablecoinStake, STABLECOIN_STAKE, "Wrong stablecoin stake");
        assertEq(info.daoTokenStake, DAO_STAKE, "Wrong DAO stake");
        assertEq(info.disputeFeeBps, AGENT_DISPUTE_FEE_BPS, "Wrong dispute fee");
        assertEq(info.assignmentFeeBps, AGENT_ASSIGNMENT_FEE_BPS, "Wrong assignment fee");
        assertEq(keccak256(bytes(info.description)), keccak256(bytes("Test Agent")), "Wrong description");
        assertEq(keccak256(bytes(info.contact)), keccak256(bytes("test@test.com")), "Wrong contact");
    }

    function testRegister_RevertsIfAlreadyRegistered() public {
        _registerAgent();
        
        // Try to register again
        vm.startPrank(agent);
        usdc.approve(address(registry), STABLECOIN_STAKE);
        daoToken.approve(address(registry), DAO_STAKE);
        
        vm.expectRevert();
        registry.registerAgent(
            address(usdc),
            STABLECOIN_STAKE,
            DAO_STAKE,
            AGENT_ASSIGNMENT_FEE_BPS,
            AGENT_DISPUTE_FEE_BPS,
            "Test",
            "test"
        );
        vm.stopPrank();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                    HELPERS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _registerAgent() internal {
        vm.startPrank(agent);
        usdc.approve(address(registry), STABLECOIN_STAKE);
        daoToken.approve(address(registry), DAO_STAKE);
        registry.registerAgent(
            address(usdc),
            STABLECOIN_STAKE,
            DAO_STAKE,
            AGENT_ASSIGNMENT_FEE_BPS,
            AGENT_DISPUTE_FEE_BPS,
            "Test Agent",
            "test@test.com"
        );
        vm.stopPrank();
    }

    function _signPermit(
        address token,
        uint256 signerPk,
        address ownerAddr,
        address spender,
        uint256 value
    ) internal view returns (EscrowTypes.PermitParams memory p) {
        uint256 nonce = IERC20Permit(token).nonces(ownerAddr);
        uint256 deadline = block.timestamp + 1 days;

        // keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)")
        bytes32 typehash = 0x6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9;
        bytes32 structHash = keccak256(
            abi.encode(
                typehash,
                ownerAddr,
                spender,
                value,
                nonce,
                deadline
            )
        );

        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", IERC20Permit(token).DOMAIN_SEPARATOR(), structHash)
        );

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        p = EscrowTypes.PermitParams({deadline: deadline, v: v, r: r, s: s});
    }
}
