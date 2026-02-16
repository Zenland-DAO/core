/**
 * @fileoverview EscrowImplementation dispute flow tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";

import {
    createDeployWithEscrowFixture,
    TIME,
    FEES,
} from "../fixtures/index.js";
import {
    EscrowState,
    assertEscrowState,
    advanceTime,
    getBalance,
    calculateAgentResolution,
    BPS_100_PERCENT,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithEscrowFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithEscrowFixture>>>;

describe("EscrowImplementation - Dispute Flow", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithEscrowFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        // Create stable fixture function if not yet defined
        if (!deployWithEscrowFixture) {
            deployWithEscrowFixture = async () => createDeployWithEscrowFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithEscrowFixture);
    });

    describe("openDispute", function () {
        it("should allow buyer to open dispute in ACTIVE state", async function () {
            const { escrow, buyer } = fixture;

            await escrow.write.openDispute({ account: buyer.account });

            await assertEscrowState(escrow, EscrowState.DISPUTED);
        });

        it("should allow buyer to open dispute in FULFILLED state", async function () {
            const { escrow, buyer, seller } = fixture;

            await escrow.write.confirmFulfillment({ account: seller.account });
            await escrow.write.openDispute({ account: buyer.account });

            await assertEscrowState(escrow, EscrowState.DISPUTED);
        });

        it("should reject non-buyer from opening dispute", async function () {
            const { escrow, seller } = fixture;

            await assert.rejects(async () => {
                await escrow.write.openDispute({ account: seller.account });
            });
        });

        it("should reject opening dispute in wrong state", async function () {
            const { escrow, buyer } = fixture;

            // Open dispute first
            await escrow.write.openDispute({ account: buyer.account });

            // Try to open again
            await assert.rejects(async () => {
                await escrow.write.openDispute({ account: buyer.account });
            });
        });
    });

    describe("inviteAgent", function () {
        it("should allow buyer to invite agent", async function () {
            const { escrow, buyer, agentRegistry, agent } = fixture;

            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });

            await assertEscrowState(escrow, EscrowState.AGENT_INVITED);

            // Verify agent's active cases incremented
            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 1n);
        });

        it("should allow seller to invite agent", async function () {
            const { escrow, buyer, seller } = fixture;

            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: seller.account });

            await assertEscrowState(escrow, EscrowState.AGENT_INVITED);
        });

        it("should record agent invited timestamp", async function () {
            const { escrow, buyer, networkHelpers } = fixture;

            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });

            const agentInvitedAt = await escrow.read.agentInvitedAt();
            const currentTime = await networkHelpers.time.latest();

            assert.ok(agentInvitedAt >= BigInt(currentTime) - 5n);
        });

        it("should reject inviting agent when not in DISPUTED state", async function () {
            const { escrow, buyer } = fixture;

            // Still in ACTIVE state
            await assert.rejects(async () => {
                await escrow.write.inviteAgent({ account: buyer.account });
            });
        });

        it("should reject inviting agent when agent is unavailable", async function () {
            const { escrow, buyer, agentRegistry, agent } = fixture;

            // Make agent unavailable
            await agentRegistry.write.setAvailability([false], { account: agent.account });

            await escrow.write.openDispute({ account: buyer.account });

            await assert.rejects(async () => {
                await escrow.write.inviteAgent({ account: buyer.account });
            });
        });
    });

    describe("agentResolve", function () {
        async function setupAgentInvited() {
            const { escrow, buyer } = fixture;
            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });
        }

        it("should allow agent to resolve 100-0 (buyer wins)", async function () {
            const { escrow, usdc, buyer, seller, agent, escrowParams } = fixture;
            await setupAgentInvited();

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);
            const agentBefore = await getBalance(usdc, agent.account.address);

            await escrow.write.agentResolve([BPS_100_PERCENT, 0n], { account: agent.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);
            const agentAfter = await getBalance(usdc, agent.account.address);

            // Calculate expected amounts
            const { agentFee, buyerAmount, sellerAmount } = calculateAgentResolution(
                escrowParams.amount,
                FEES.AGENT_DISPUTE_FEE_BPS,
                BPS_100_PERCENT,
                0n
            );

            assert.equal(agentAfter - agentBefore, agentFee);
            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);

            await assertEscrowState(escrow, EscrowState.AGENT_RESOLVED);
        });

        it("should allow agent to resolve 0-100 (seller wins)", async function () {
            const { escrow, usdc, buyer, seller, agent, escrowParams } = fixture;
            await setupAgentInvited();

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);
            const agentBefore = await getBalance(usdc, agent.account.address);

            await escrow.write.agentResolve([0n, BPS_100_PERCENT], { account: agent.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);
            const agentAfter = await getBalance(usdc, agent.account.address);

            const { agentFee, buyerAmount, sellerAmount } = calculateAgentResolution(
                escrowParams.amount,
                FEES.AGENT_DISPUTE_FEE_BPS,
                0n,
                BPS_100_PERCENT
            );

            assert.equal(agentAfter - agentBefore, agentFee);
            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);

            await assertEscrowState(escrow, EscrowState.AGENT_RESOLVED);
        });

        it("should allow agent to resolve 50-50", async function () {
            const { escrow, usdc, buyer, seller, agent, escrowParams } = fixture;
            await setupAgentInvited();

            const agentBefore = await getBalance(usdc, agent.account.address);

            await escrow.write.agentResolve([5000n, 5000n], { account: agent.account });

            const agentAfter = await getBalance(usdc, agent.account.address);

            const { agentFee } = calculateAgentResolution(
                escrowParams.amount,
                FEES.AGENT_DISPUTE_FEE_BPS,
                5000n,
                5000n
            );

            assert.equal(agentAfter - agentBefore, agentFee);
            await assertEscrowState(escrow, EscrowState.AGENT_RESOLVED);
        });

        it("should decrement agent active cases on resolution", async function () {
            const { escrow, buyer, agentRegistry, agent } = fixture;
            await setupAgentInvited();

            // Verify active cases is 1
            let agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 1n);

            await escrow.write.agentResolve([5000n, 5000n], { account: agent.account });

            // Verify active cases is 0
            agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 0n);
        });

        it("should increment agent total resolved", async function () {
            const { escrow, buyer, agentRegistry, agent } = fixture;
            await setupAgentInvited();

            const infoBefore = await agentRegistry.read.getAgentInfo([agent.account.address]);

            await escrow.write.agentResolve([5000n, 5000n], { account: agent.account });

            const infoAfter = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(infoAfter.totalResolved - infoBefore.totalResolved, 1n);
        });

        it("should reject non-agent from resolving", async function () {
            const { escrow, buyer } = fixture;
            await setupAgentInvited();

            await assert.rejects(async () => {
                await escrow.write.agentResolve([5000n, 5000n], { account: buyer.account });
            });
        });

        it("should reject resolve when not in AGENT_INVITED state", async function () {
            const { escrow, buyer, agent } = fixture;

            // Only open dispute, don't invite agent
            await escrow.write.openDispute({ account: buyer.account });

            await assert.rejects(async () => {
                await escrow.write.agentResolve([5000n, 5000n], { account: agent.account });
            });
        });

        it("should reject resolve when BPS don't sum to 10000", async function () {
            const { escrow, buyer, agent } = fixture;
            await setupAgentInvited();

            await assert.rejects(async () => {
                await escrow.write.agentResolve([5000n, 4000n], { account: agent.account }); // Only 9000
            });
        });
    });

    describe("claimAgentTimeout", function () {
        async function setupAgentInvited() {
            const { escrow, buyer } = fixture;
            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });
        }

        it("should allow buyer to claim timeout after response time", async function () {
            const { escrow, buyer, networkHelpers } = fixture;
            await setupAgentInvited();

            // Advance time past agent response time
            await advanceTime(networkHelpers, TIME.DEFAULT_AGENT_RESPONSE + 1n);

            await escrow.write.claimAgentTimeout({ account: buyer.account });

            // Should return to DISPUTED state
            await assertEscrowState(escrow, EscrowState.DISPUTED);

            // Agent should be cleared
            const agentAddr = await escrow.read.agent();
            assert.equal(agentAddr, "0x0000000000000000000000000000000000000000");
        });

        it("should allow seller to claim timeout", async function () {
            const { escrow, buyer, seller, networkHelpers } = fixture;
            await setupAgentInvited();

            await advanceTime(networkHelpers, TIME.DEFAULT_AGENT_RESPONSE + 1n);

            await escrow.write.claimAgentTimeout({ account: seller.account });

            await assertEscrowState(escrow, EscrowState.DISPUTED);
        });

        it("should decrement agent active cases on timeout", async function () {
            const { escrow, buyer, agentRegistry, agent, networkHelpers } = fixture;
            await setupAgentInvited();

            let agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 1n);

            await advanceTime(networkHelpers, TIME.DEFAULT_AGENT_RESPONSE + 1n);
            await escrow.write.claimAgentTimeout({ account: buyer.account });

            agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 0n);
        });

        it("should reject timeout before response time expires", async function () {
            const { escrow, buyer, networkHelpers } = fixture;
            await setupAgentInvited();

            // Only advance partial time
            await advanceTime(networkHelpers, TIME.ONE_DAY);

            await assert.rejects(async () => {
                await escrow.write.claimAgentTimeout({ account: buyer.account });
            });
        });

        it("should reject timeout when not in AGENT_INVITED state", async function () {
            const { escrow, buyer, networkHelpers } = fixture;

            await escrow.write.openDispute({ account: buyer.account });
            // Don't invite agent

            await advanceTime(networkHelpers, TIME.DEFAULT_AGENT_RESPONSE + 1n);

            await assert.rejects(async () => {
                await escrow.write.claimAgentTimeout({ account: buyer.account });
            });
        });
    });

    describe("sellerRefund during dispute", function () {
        it("should release agent's active case when seller refunds during AGENT_INVITED", async function () {
            const { escrow, buyer, seller, agentRegistry, agent } = fixture;

            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });

            // Verify active case
            let agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 1n);

            // Seller refunds
            await escrow.write.sellerRefund({ account: seller.account });

            // Active case should be released
            agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.activeCases, 0n);

            await assertEscrowState(escrow, EscrowState.REFUNDED);
        });
    });
});
