// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/**
 * @title FeeManagerTest
 * @notice Solidity unit tests with fuzz testing for FeeManager
 */
contract FeeManagerTest is Test {
    FeeManager public feeManager;
    MockERC20 public usdc;
    
    address public owner = address(0x1);
    address public treasury = address(0x2);
    
    // Fee configuration
    uint256 constant FEE_BPS = 100; // 1%
    uint256 constant MIN_FEE = 500_000; // $0.50 USDC (6 decimals)
    uint256 constant MAX_FEE = 50_000_000; // $50 USDC (6 decimals)
    uint256 constant TOKEN_MINIMUM = 10_000_000; // $10 USDC

    function setUp() public {
        vm.startPrank(owner);
        
        // Deploy mock USDC
        usdc = new MockERC20("USD Coin", "USDC", 6);
        
        // Deploy FeeManager
        feeManager = new FeeManager(owner, treasury);
        
        // Whitelist USDC
        feeManager.addWhitelistedToken(
            address(usdc),
            TOKEN_MINIMUM,
            FEE_BPS,
            MIN_FEE,
            MAX_FEE
        );
        
        vm.stopPrank();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               FEE CALCULATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testCalculateFee_AppliesMinFee() public view {
        // $25 trade * 1% = $0.25, but min is $0.50
        uint256 amount = 25_000_000; // $25 USDC
        uint256 fee = feeManager.calculateFee(address(usdc), amount);
        assertEq(fee, MIN_FEE, "Should apply minimum fee");
    }

    function testCalculateFee_AppliesMaxFee() public view {
        // $10,000 trade * 1% = $100, but max is $50
        uint256 amount = 10_000_000_000; // $10,000 USDC
        uint256 fee = feeManager.calculateFee(address(usdc), amount);
        assertEq(fee, MAX_FEE, "Should apply maximum fee");
    }

    function testCalculateFee_AppliesPercentage() public view {
        // $100 trade * 1% = $1
        uint256 amount = 100_000_000; // $100 USDC
        uint256 fee = feeManager.calculateFee(address(usdc), amount);
        assertEq(fee, 1_000_000, "Should apply 1% fee");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  FUZZ TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Fuzz test: Fee is always within bounds
     * @param amount Random escrow amount (bounded to realistic range)
     */
    function testFuzz_FeeAlwaysWithinBounds(uint256 amount) public view {
        // Bound to realistic range: $10 - $1M USDC
        amount = bound(amount, TOKEN_MINIMUM, 1_000_000_000_000);
        
        uint256 fee = feeManager.calculateFee(address(usdc), amount);
        
        assertGe(fee, MIN_FEE, "Fee should be >= minimum");
        assertLe(fee, MAX_FEE, "Fee should be <= maximum");
    }

    /**
     * @notice Fuzz test: Fee monotonically increases with amount (until max)
     */
    function testFuzz_FeeMonotonicallyIncreases(uint256 amount1, uint256 amount2) public view {
        // Bound to range where percentage fee applies (not min/max)
        amount1 = bound(amount1, 50_000_000, 4_000_000_000); // $50 - $4000
        amount2 = bound(amount2, 50_000_000, 4_000_000_000);
        
        uint256 fee1 = feeManager.calculateFee(address(usdc), amount1);
        uint256 fee2 = feeManager.calculateFee(address(usdc), amount2);
        
        if (amount1 <= amount2) {
            assertLe(fee1, fee2, "Larger amount should have >= fee");
        } else {
            assertGe(fee1, fee2, "Smaller amount should have <= fee");
        }
    }

    /**
     * @notice Fuzz test: Percentage fee is exactly 1% in the normal range
     */
    function testFuzz_PercentageFeeAccuracy(uint256 amount) public view {
        // Bound to range where exact percentage applies (no min/max clipping)
        // Min: $50 USDC (1% = $0.50 = MIN_FEE)
        // Max: $5000 USDC (1% = $50 = MAX_FEE)
        amount = bound(amount, 50_000_000, 5_000_000_000);
        
        uint256 fee = feeManager.calculateFee(address(usdc), amount);
        uint256 expectedFee = (amount * FEE_BPS) / 10_000;
        
        // Only check if expected is within bounds
        if (expectedFee >= MIN_FEE && expectedFee <= MAX_FEE) {
            assertEq(fee, expectedFee, "Fee should be exactly 1%");
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              TOKEN WHITELIST TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testValidateToken_ReturnsTrueForWhitelisted() public view {
        assertTrue(feeManager.validateToken(address(usdc)));
    }

    function testValidateToken_ReturnsFalseForNonWhitelisted() public view {
        address randomToken = address(0x999);
        assertFalse(feeManager.validateToken(randomToken));
    }

    function testGetTokenMinimum_ReturnsCorrectValue() public view {
        assertEq(feeManager.getTokenMinimum(address(usdc)), TOKEN_MINIMUM);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                ACCESS CONTROL TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    function testAddToken_RevertsForNonOwner() public {
        address attacker = address(0x666);
        MockERC20 newToken = new MockERC20("Test", "TST", 18);
        
        vm.prank(attacker);
        vm.expectRevert();
        feeManager.addWhitelistedToken(address(newToken), 1e18, 100, 1e16, 1e19);
    }

    function testRemoveToken_RevertsForNonOwner() public {
        address attacker = address(0x666);
        
        vm.prank(attacker);
        vm.expectRevert();
        feeManager.removeWhitelistedToken(address(usdc));
    }
}
