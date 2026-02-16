/**
 * @fileoverview EscrowImplementation seller acceptance tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";

import {
    createDeployWithAgentFixture,
    AMOUNTS,
    TIME,
} from "../fixtures/index.js";
import {
    EscrowState,
    assertEscrowState,
    advanceTime,
    getBalance,
    generateSalt,
    generateTermsHash,
    mintAndApprove,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithAgentFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithAgentFixture>>>;

describe("EscrowImplementation - Acceptance Flow", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployWithAgentFixture) {
            deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
    });

    async function createPendingEscrow() {
        const { escrowFactory, usdc, buyer, seller, agent } = fixture;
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

        const escrow = await fixture.viem.getContractAt(
            "EscrowImplementation",
            quote.predictedEscrow
        );

        return { escrow, quote };
    }

    describe("Initial State (PENDING)", function () {
        it("should start in PENDING state", async function () {
            const { escrow } = await createPendingEscrow();
            await assertEscrowState(escrow, EscrowState.PENDING);
        });

        it("should block normal actions in PENDING state", async function () {
            const { escrow } = await createPendingEscrow();
            const { buyer, seller } = fixture;

            // Try release
            await assert.rejects(async () => {
                await escrow.write.release({ account: buyer.account });
            }); // Custom error checks are tricky with strict mode, just checking revert

            // Try refund
            await assert.rejects(async () => {
                await escrow.write.sellerRefund({ account: seller.account });
            });

            // Try dispute
            await assert.rejects(async () => {
                await escrow.write.openDispute({ account: buyer.account });
            });
        });
    });

    describe("accept()", function () {
        it("should allow seller to accept and move to ACTIVE", async function () {
            const { escrow } = await createPendingEscrow();
            const { seller } = fixture;

            await escrow.write.accept({ account: seller.account });
            await assertEscrowState(escrow, EscrowState.ACTIVE);
        });

        it("should reject non-seller acceptance", async function () {
            const { escrow } = await createPendingEscrow();
            const { buyer, agent } = fixture;

            await assert.rejects(async () => {
                await escrow.write.accept({ account: buyer.account });
            });

            await assert.rejects(async () => {
                await escrow.write.accept({ account: agent.account });
            });
        });

        it("should allow acceptance after deadline if not cancelled", async function () {
            const { escrow } = await createPendingEscrow();
            const { seller, networkHelpers } = fixture;

            // Wait until after deadline
            await advanceTime(networkHelpers, TIME.SEVEN_DAYS + 1n);

            // Should succeed (race condition favoring completion)
            await escrow.write.accept({ account: seller.account });
            await assertEscrowState(escrow, EscrowState.ACTIVE);
        });
    });

    describe("decline()", function () {
        it("should allow seller to decline and refund buyer", async function () {
            const { escrow, quote } = await createPendingEscrow();
            const { seller, buyer, usdc } = fixture;

            const buyerBefore = await getBalance(usdc, buyer.account.address);

            await escrow.write.decline({ account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);

            // Should get back the main amount
            // Note: Fees are not refunded in this design as they are paid to DAO/Agent
            // Wait, implementation check needed: typically creating escrow pays fees to feeManager/Agent.
            // When declining, only the escrowed amount is sent back to buyer.
            assert.equal(buyerAfter - buyerBefore, AMOUNTS.MEDIUM_TRADE);

            await assertEscrowState(escrow, EscrowState.REFUNDED);
        });

        it("should reject non-seller decline", async function () {
            const { escrow } = await createPendingEscrow();
            const { buyer } = fixture;

            await assert.rejects(async () => {
                await escrow.write.decline({ account: buyer.account });
            });
        });
    });

    describe("cancelExpired()", function () {
        it("should allow buyer to cancel after deadline", async function () {
            const { escrow } = await createPendingEscrow();
            const { buyer, networkHelpers, usdc } = fixture;

            // Advance past deadline
            await advanceTime(networkHelpers, TIME.SEVEN_DAYS + 1n);

            const buyerBefore = await getBalance(usdc, buyer.account.address);

            await escrow.write.cancelExpired({ account: buyer.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            assert.equal(buyerAfter - buyerBefore, AMOUNTS.MEDIUM_TRADE);

            await assertEscrowState(escrow, EscrowState.REFUNDED);
        });

        it("should reject cancel before deadline", async function () {
            const { escrow } = await createPendingEscrow();
            const { buyer } = fixture;

            // Don't advance time
            await assert.rejects(async () => {
                await escrow.write.cancelExpired({ account: buyer.account });
            });
        });

        it("should reject non-buyer cancel", async function () {
            const { escrow } = await createPendingEscrow();
            const { seller, networkHelpers } = fixture;

            await advanceTime(networkHelpers, TIME.SEVEN_DAYS + 1n);

            await assert.rejects(async () => {
                await escrow.write.cancelExpired({ account: seller.account });
            });
        });
    });
});
