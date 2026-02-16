/**
 * @fileoverview Complete end-to-end flow tests with gas benchmarks
 */

import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployWithAgentFixture,
    USDC_DECIMALS,
    AMOUNTS,
    TIME,
    FEES,
} from "../fixtures/index.js";
import {
    EscrowState,
    generateSalt,
    generateTermsHash,
    mintAndApprove,
    advanceTime,
    getBalance,
    calculateAgentResolution,
    calculateSplit,
    recordGas,
    printGasBenchmarks,
    clearGasBenchmarks,
    BPS_100_PERCENT,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithAgentFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithAgentFixture>>>;

describe("Complete Flows - End to End", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployWithAgentFixture) {
            deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
    });

    after(function () {
        printGasBenchmarks();
        clearGasBenchmarks();
    });

    describe("Happy Path: Create → Fulfill → Release", function () {
        it("should complete full happy path flow", async function () {
            const { escrowFactory, feeManager, usdc, buyer, seller, agent, viem, networkHelpers } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            // Step 1: Get quote
            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            // Step 2: Mint and approve
            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            // Step 3: Create escrow
            const createTx = await escrowFactory.write.createEscrow(
                [
                    {
                        userSalt,
                        seller: seller.account.address,
                        agent: agent.account.address,
                        token: usdc.address,
                        amount,
                        buyerProtectionTime: TIME.SEVEN_DAYS,
                        termsHash,
                        version: 1n,
                        expectedEscrow: quote.predictedEscrow,
                    },
                ],
                { account: buyer.account }
            );

            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            assert.equal(await escrow.read.state(), EscrowState.PENDING);

            await escrow.write.accept({ account: seller.account });
            assert.equal(await escrow.read.state(), EscrowState.ACTIVE);

            // Step 4: Seller confirms fulfillment
            await escrow.write.confirmFulfillment({ account: seller.account });
            assert.equal(await escrow.read.state(), EscrowState.FULFILLED);

            // Step 5: Buyer releases
            const sellerBefore = await getBalance(usdc, seller.account.address);
            await escrow.write.release({ account: buyer.account });
            const sellerAfter = await getBalance(usdc, seller.account.address);

            assert.equal(sellerAfter - sellerBefore, amount);
            assert.equal(await escrow.read.state(), EscrowState.RELEASED);
        });

        it("should allow seller to claim after protection period", async function () {
            const { escrowFactory, usdc, buyer, seller, agent, viem, networkHelpers } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await escrowFactory.write.createEscrow(
                [
                    {
                        userSalt,
                        seller: seller.account.address,
                        agent: agent.account.address,
                        token: usdc.address,
                        amount,
                        buyerProtectionTime: TIME.SEVEN_DAYS,
                        termsHash,
                        version: 1n,
                        expectedEscrow: quote.predictedEscrow,
                    },
                ],
                { account: buyer.account }
            );

            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            await escrow.write.accept({ account: seller.account });

            // Seller confirms
            await escrow.write.confirmFulfillment({ account: seller.account });

            // Wait for protection period
            await advanceTime(networkHelpers, TIME.SEVEN_DAYS + 1n);

            // Seller claims
            const sellerBefore = await getBalance(usdc, seller.account.address);
            await escrow.write.release({ account: seller.account });
            const sellerAfter = await getBalance(usdc, seller.account.address);

            assert.equal(sellerAfter - sellerBefore, amount);
        });
    });

    describe("Dispute → Agent Resolution (Buyer Wins)", function () {
        it("should complete dispute with buyer victory", async function () {
            const { escrowFactory, usdc, buyer, seller, agent, viem, networkHelpers } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await escrowFactory.write.createEscrow(
                [
                    {
                        userSalt,
                        seller: seller.account.address,
                        agent: agent.account.address,
                        token: usdc.address,
                        amount,
                        buyerProtectionTime: TIME.SEVEN_DAYS,
                        termsHash,
                        version: 1n,
                        expectedEscrow: quote.predictedEscrow,
                    },
                ],
                { account: buyer.account }
            );

            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            await escrow.write.accept({ account: seller.account });

            // Dispute flow
            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });

            // Agent resolves 100% to buyer
            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const agentBefore = await getBalance(usdc, agent.account.address);

            await escrow.write.agentResolve([BPS_100_PERCENT, 0n], { account: agent.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const agentAfter = await getBalance(usdc, agent.account.address);

            const { agentFee, buyerAmount } = calculateAgentResolution(
                amount,
                FEES.AGENT_DISPUTE_FEE_BPS,
                BPS_100_PERCENT,
                0n
            );

            assert.equal(agentAfter - agentBefore, agentFee);
            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(await escrow.read.state(), EscrowState.AGENT_RESOLVED);
        });
    });

    describe("Dispute → Agent Resolution (Seller Wins)", function () {
        it("should complete dispute with seller victory", async function () {
            const { escrowFactory, usdc, buyer, seller, agent, viem, networkHelpers } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await escrowFactory.write.createEscrow(
                [
                    {
                        userSalt,
                        seller: seller.account.address,
                        agent: agent.account.address,
                        token: usdc.address,
                        amount,
                        buyerProtectionTime: TIME.SEVEN_DAYS,
                        termsHash,
                        version: 1n,
                        expectedEscrow: quote.predictedEscrow,
                    },
                ],
                { account: buyer.account }
            );

            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            await escrow.write.accept({ account: seller.account });

            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: seller.account });

            // Agent resolves 100% to seller
            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.agentResolve([0n, BPS_100_PERCENT], { account: agent.account });

            const sellerAfter = await getBalance(usdc, seller.account.address);

            const { sellerAmount } = calculateAgentResolution(
                amount,
                FEES.AGENT_DISPUTE_FEE_BPS,
                0n,
                BPS_100_PERCENT
            );

            assert.equal(sellerAfter - sellerBefore, sellerAmount);
        });
    });

    describe("Dispute → Agent Timeout → Split Negotiation", function () {
        it("should handle agent timeout and split settlement", async function () {
            const { escrowFactory, usdc, buyer, seller, agent, viem, networkHelpers } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await escrowFactory.write.createEscrow(
                [
                    {
                        userSalt,
                        seller: seller.account.address,
                        agent: agent.account.address,
                        token: usdc.address,
                        amount,
                        buyerProtectionTime: TIME.SEVEN_DAYS,
                        termsHash,
                        version: 1n,
                        expectedEscrow: quote.predictedEscrow,
                    },
                ],
                { account: buyer.account }
            );

            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            await escrow.write.accept({ account: seller.account });

            // Open dispute and invite agent
            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });

            // Wait for agent timeout
            await advanceTime(networkHelpers, TIME.DEFAULT_AGENT_RESPONSE + 1n);
            await escrow.write.claimAgentTimeout({ account: buyer.account });

            // Escrow is now locked (agent = 0), parties must negotiate
            assert.equal(await escrow.read.state(), EscrowState.DISPUTED);
            assert.equal(await escrow.read.agent(), "0x0000000000000000000000000000000000000000");

            // Negotiate split
            await escrow.write.proposeSplit([6000n, 4000n], { account: buyer.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.approveSplit([6000n, 4000n], { account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);

            const { buyerAmount, sellerAmount } = calculateSplit(amount, 6000n, 4000n);

            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);
            assert.equal(await escrow.read.state(), EscrowState.SPLIT);
        });
    });

    describe("Locked Escrow → Split Settlement", function () {
        it("should handle locked escrow (no agent) with split", async function () {
            const { escrowFactory, usdc, buyer, seller, viem, networkHelpers } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();
            const zeroAddress = "0x0000000000000000000000000000000000000000";

            const quote = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            // Create locked escrow (no agent)
            await escrowFactory.write.createEscrow(
                [
                    {
                        userSalt,
                        seller: seller.account.address,
                        agent: zeroAddress,
                        token: usdc.address,
                        amount,
                        buyerProtectionTime: TIME.SEVEN_DAYS,
                        termsHash,
                        version: 1n,
                        expectedEscrow: quote.predictedEscrow,
                    },
                ],
                { account: buyer.account }
            );

            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            await escrow.write.accept({ account: seller.account });

            // Negotiate split (only option in locked escrow if parties disagree)
            await escrow.write.proposeSplit([5000n, 5000n], { account: seller.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.approveSplit([5000n, 5000n], { account: buyer.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);

            const { buyerAmount, sellerAmount } = calculateSplit(amount, 5000n, 5000n);

            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);
        });
    });

    describe("Multiple Escrows with Same Agent", function () {
        it("should track multiple active cases for agent", async function () {
            const { escrowFactory, agentRegistry, usdc, buyer, seller, agent, viem, networkHelpers } = fixture;

            // Create first escrow
            const salt1 = generateSalt();
            const amount = AMOUNTS.SMALL_TRADE;
            const quote1 = await escrowFactory.read.quoteCreateEscrowWithAgent([
                salt1,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);
            await mintAndApprove(usdc, escrowFactory.address, buyer, amount + quote1.creationFee + quote1.assignmentFee);
            await escrowFactory.write.createEscrow([{
                userSalt: salt1,
                seller: seller.account.address,
                agent: agent.account.address,
                token: usdc.address,
                amount,
                buyerProtectionTime: TIME.SEVEN_DAYS,
                termsHash: generateTermsHash(),
                version: 1n,
                expectedEscrow: quote1.predictedEscrow,
            }], { account: buyer.account });
            const escrow1 = await viem.getContractAt("EscrowImplementation", quote1.predictedEscrow);
            await escrow1.write.accept({ account: seller.account });

            // Create second escrow
            const salt2 = generateSalt();
            const quote2 = await escrowFactory.read.quoteCreateEscrowWithAgent([
                salt2,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);
            await mintAndApprove(usdc, escrowFactory.address, buyer, amount + quote2.creationFee + quote2.assignmentFee);
            await escrowFactory.write.createEscrow([{
                userSalt: salt2,
                seller: seller.account.address,
                agent: agent.account.address,
                token: usdc.address,
                amount,
                buyerProtectionTime: TIME.SEVEN_DAYS,
                termsHash: generateTermsHash(),
                version: 1n,
                expectedEscrow: quote2.predictedEscrow,
            }], { account: buyer.account });
            const escrow2 = await viem.getContractAt("EscrowImplementation", quote2.predictedEscrow);
            await escrow2.write.accept({ account: seller.account });

            // Open disputes on both
            await escrow1.write.openDispute({ account: buyer.account });
            await escrow1.write.inviteAgent({ account: buyer.account });

            await escrow2.write.openDispute({ account: buyer.account });
            await escrow2.write.inviteAgent({ account: buyer.account });

            // Check active cases = 2
            let agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 2n);

            // Resolve first
            await escrow1.write.agentResolve([5000n, 5000n], { account: agent.account });
            agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 1n);

            // Resolve second
            await escrow2.write.agentResolve([5000n, 5000n], { account: agent.account });
            agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 0n);
            assert.equal(agentInfo.totalResolved, 2n);
        });
    });
});
