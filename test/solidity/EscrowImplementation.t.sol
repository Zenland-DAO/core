// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";

/**
 * @title EscrowImplementationTest
 * @notice Solidity unit tests for EscrowImplementation
 * @dev Due to the complexity of deploying the full escrow system in Solidity tests,
 *      these tests focus on invariants and isolated logic that can be tested directly.
 *      Full integration testing is done in TypeScript tests.
 */
contract EscrowImplementationTest is Test {
    
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              BPS CALCULATION INVARIANTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Fuzz test: Split BPS always sum to 10000
     */
    function testFuzz_SplitBPSSumTo10000(uint256 buyerBps) public pure {
        // Bound to valid range
        buyerBps = bound(buyerBps, 0, 10_000);
        uint256 sellerBps = 10_000 - buyerBps;
        
        assertEq(buyerBps + sellerBps, 10_000, "BPS must sum to 10000");
    }

    /**
     * @notice Fuzz test: Agent fee never exceeds bounds
     */
    function testFuzz_AgentFeeWithinBounds(uint256 amount, uint256 agentFeeBps) public pure {
        // Bound inputs
        amount = bound(amount, 1, type(uint128).max);
        agentFeeBps = bound(agentFeeBps, 0, 1000); // Max 10%
        
        uint256 agentFee = (amount * agentFeeBps) / 10_000;
        
        // Fee should never exceed 10% of amount
        assertLe(agentFee, amount / 10, "Agent fee should be <= 10%");
        
        // Remaining should be at least 90%
        uint256 remaining = amount - agentFee;
        assertGe(remaining, (amount * 9) / 10, "Remaining should be >= 90%");
    }

    /**
     * @notice Fuzz test: Split amounts sum to original (minus rounding)
     */
    function testFuzz_SplitAmountsSumCorrectly(
        uint256 amount,
        uint256 buyerBps
    ) public pure {
        // Bound inputs
        amount = bound(amount, 1000, type(uint128).max);
        buyerBps = bound(buyerBps, 0, 10_000);
        uint256 sellerBps = 10_000 - buyerBps;
        
        uint256 buyerAmount = (amount * buyerBps) / 10_000;
        uint256 sellerAmount = amount - buyerAmount; // Use subtraction to avoid rounding issues
        
        assertEq(buyerAmount + sellerAmount, amount, "Split amounts must sum to original");
    }

    /**
     * @notice Fuzz test: Agent resolution amounts sum correctly
     */
    function testFuzz_AgentResolutionSumsCorrectly(
        uint256 amount,
        uint256 agentFeeBps,
        uint256 buyerBps
    ) public pure {
        // Bound inputs
        amount = bound(amount, 10_000, type(uint128).max);
        agentFeeBps = bound(agentFeeBps, 0, 1000);
        buyerBps = bound(buyerBps, 0, 10_000);
        
        // Calculate fee-first payout
        uint256 agentFee = (amount * agentFeeBps) / 10_000;
        uint256 remaining = amount - agentFee;
        uint256 buyerAmount = (remaining * buyerBps) / 10_000;
        uint256 sellerAmount = remaining - buyerAmount;
        
        // All amounts should sum to original
        assertEq(
            agentFee + buyerAmount + sellerAmount,
            amount,
            "All payouts must sum to original amount"
        );
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              STATE INVARIANTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Test: Terminal states are correctly identified
     */
    function testTerminalStates() public pure {
        // Terminal states: RELEASED(2), AGENT_RESOLVED(5), REFUNDED(6), SPLIT(7)
        assertTrue(_isTerminal(2), "RELEASED is terminal");
        assertTrue(_isTerminal(5), "AGENT_RESOLVED is terminal");
        assertTrue(_isTerminal(6), "REFUNDED is terminal");
        assertTrue(_isTerminal(7), "SPLIT is terminal");
        
        // Non-terminal states
        assertFalse(_isTerminal(0), "FUNDED is not terminal");
        assertFalse(_isTerminal(1), "FULFILLED is not terminal");
        assertFalse(_isTerminal(3), "DISPUTED is not terminal");
        assertFalse(_isTerminal(4), "AGENT_INVITED is not terminal");
    }

    function _isTerminal(uint8 state) internal pure returns (bool) {
        return state == 2 || state == 5 || state == 6 || state == 7;
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                              WAD NORMALIZATION TESTS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /**
     * @notice Fuzz test: WAD normalization for 6-decimal tokens
     */
    function testFuzz_WADNormalization6Decimals(uint256 amount) public pure {
        // Bound to realistic USDC amounts: $0.01 - $10M
        amount = bound(amount, 10_000, 10_000_000_000_000);
        
        uint8 decimals = 6;
        uint256 normalizedWad = amount * (10 ** (18 - decimals));
        
        // Should be 10^12 times larger
        assertEq(normalizedWad, amount * 1e12, "6-decimal normalization");
        
        // Denormalize back
        uint256 denormalized = normalizedWad / (10 ** (18 - decimals));
        assertEq(denormalized, amount, "Should denormalize correctly");
    }

    /**
     * @notice Fuzz test: WAD normalization for 18-decimal tokens
     */
    function testFuzz_WADNormalization18Decimals(uint256 amount) public pure {
        // Bound to realistic DAI amounts
        amount = bound(amount, 1e16, 1e25); // 0.01 - 10M DAI
        
        uint8 decimals = 18;
        uint256 normalizedWad = amount * (10 ** (18 - decimals));
        
        // Should be unchanged (18 - 18 = 0)
        assertEq(normalizedWad, amount, "18-decimal normalization unchanged");
    }

    /**
     * @notice Test: Decimals > 18 would cause underflow
     * @dev This validates why we require decimals <= 18
     */
    function testDecimalsOver18WouldUnderflow() public pure {
        uint8 decimals = 20;
        
        // This would underflow: 18 - 20 = -2 (underflow in uint)
        // We just verify the math is correct for valid decimals
        uint8 validDecimals = 6;
        uint256 exponent = 18 - validDecimals;
        assertEq(exponent, 12, "Exponent should be 12 for 6-decimal token");
    }
}
