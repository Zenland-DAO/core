/**
 * @fileoverview EscrowImplementation basic flow tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";

import {
    createDeployWithEscrowFixture,
    TIME,
} from "../fixtures/index.js";
import {
    EscrowState,
    assertEscrowState,
    advanceTime,
    getBalance,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithEscrowFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithEscrowFixture>>>;

describe("EscrowImplementation - Basic Flow", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithEscrowFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployWithEscrowFixture) {
            deployWithEscrowFixture = async () => createDeployWithEscrowFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithEscrowFixture);
    });

    describe("Initial State", function () {
        it("should start in ACTIVE state", async function () {
            const { escrow } = fixture;
            await assertEscrowState(escrow, EscrowState.ACTIVE);
        });

        it("should have correct participants", async function () {
            const { escrow, buyer, seller, agent } = fixture;

            assert.equal((await escrow.read.buyer()).toLowerCase(), buyer.account.address.toLowerCase());
            assert.equal((await escrow.read.seller()).toLowerCase(), seller.account.address.toLowerCase());
            assert.equal((await escrow.read.agent()).toLowerCase(), agent.account.address.toLowerCase());
        });

        it("should have correct amount", async function () {
            const { escrow, escrowParams } = fixture;
            assert.equal(await escrow.read.amount(), escrowParams.amount);
        });

        it("should have correct buyer protection time", async function () {
            const { escrow, escrowParams } = fixture;
            assert.equal(await escrow.read.buyerProtectionTime(), escrowParams.buyerProtectionTime);
        });
    });

    describe("confirmFulfillment", function () {
        it("should allow seller to confirm fulfillment", async function () {
            const { escrow, seller } = fixture;

            await escrow.write.confirmFulfillment({ account: seller.account });

            await assertEscrowState(escrow, EscrowState.FULFILLED);
        });

        it("should record fulfillment timestamp", async function () {
            const { escrow, seller, networkHelpers } = fixture;

            await escrow.write.confirmFulfillment({ account: seller.account });

            const fulfilledAt = await escrow.read.fulfilledAt();
            const currentTime = await networkHelpers.time.latest();

            // Should be within a few seconds
            assert.ok(fulfilledAt >= BigInt(currentTime) - 5n);
        });

        it("should reject non-seller calling confirmFulfillment", async function () {
            const { escrow, buyer } = fixture;

            await assert.rejects(async () => {
                await escrow.write.confirmFulfillment({ account: buyer.account });
            });
        });

        it("should reject confirmFulfillment in wrong state", async function () {
            const { escrow, seller, buyer } = fixture;

            // Move to DISPUTED state
            await escrow.write.openDispute({ account: buyer.account });

            await assert.rejects(async () => {
                await escrow.write.confirmFulfillment({ account: seller.account });
            });
        });
    });

    describe("release - Buyer Path", function () {
        it("should allow buyer to release in FUNDED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.release({ account: buyer.account });

            const sellerAfter = await getBalance(usdc, seller.account.address);
            assert.equal(sellerAfter - sellerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.RELEASED);
        });

        it("should allow buyer to release in FULFILLED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.confirmFulfillment({ account: seller.account });

            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.release({ account: buyer.account });

            const sellerAfter = await getBalance(usdc, seller.account.address);
            assert.equal(sellerAfter - sellerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.RELEASED);
        });

        it("should allow buyer to release in DISPUTED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.openDispute({ account: buyer.account });

            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.release({ account: buyer.account });

            const sellerAfter = await getBalance(usdc, seller.account.address);
            assert.equal(sellerAfter - sellerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.RELEASED);
        });
    });

    describe("release - Seller Path", function () {
        it("should allow seller to release after protection period in FULFILLED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams, networkHelpers } = fixture;

            // Seller confirms fulfillment
            await escrow.write.confirmFulfillment({ account: seller.account });

            // Advance time past protection period
            await advanceTime(networkHelpers, escrowParams.buyerProtectionTime + 1n);

            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.release({ account: seller.account });

            const sellerAfter = await getBalance(usdc, seller.account.address);
            assert.equal(sellerAfter - sellerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.RELEASED);
        });

        it("should reject seller release before protection period", async function () {
            const { escrow, seller } = fixture;

            await escrow.write.confirmFulfillment({ account: seller.account });

            // Don't advance time - still in protection period

            await assert.rejects(async () => {
                await escrow.write.release({ account: seller.account });
            });
        });

        it("should reject seller release in FUNDED state", async function () {
            const { escrow, seller, networkHelpers } = fixture;

            // Advance time (but seller hasn't confirmed fulfillment)
            await advanceTime(networkHelpers, TIME.THIRTY_DAYS);

            await assert.rejects(async () => {
                await escrow.write.release({ account: seller.account });
            });
        });
    });

    describe("sellerRefund", function () {
        it("should allow seller to refund in FUNDED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            const buyerBefore = await getBalance(usdc, buyer.account.address);

            await escrow.write.sellerRefund({ account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            assert.equal(buyerAfter - buyerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.REFUNDED);
        });

        it("should allow seller to refund in FULFILLED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.confirmFulfillment({ account: seller.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);

            await escrow.write.sellerRefund({ account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            assert.equal(buyerAfter - buyerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.REFUNDED);
        });

        it("should allow seller to refund in DISPUTED state", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.openDispute({ account: buyer.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);

            await escrow.write.sellerRefund({ account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            assert.equal(buyerAfter - buyerBefore, escrowParams.amount);

            await assertEscrowState(escrow, EscrowState.REFUNDED);
        });

        it("should reject non-seller calling sellerRefund", async function () {
            const { escrow, buyer } = fixture;

            await assert.rejects(async () => {
                await escrow.write.sellerRefund({ account: buyer.account });
            });
        });

        it("should reject sellerRefund in terminal state", async function () {
            const { escrow, buyer, seller } = fixture;

            // Release first
            await escrow.write.release({ account: buyer.account });

            // Try to refund after release
            await assert.rejects(async () => {
                await escrow.write.sellerRefund({ account: seller.account });
            });
        });
    });

    describe("Access Control", function () {
        it("should reject random address from releasing", async function () {
            const { escrow, randomUser } = fixture;

            await assert.rejects(async () => {
                await escrow.write.release({ account: randomUser.account });
            });
        });

        it("should reject random address from confirming fulfillment", async function () {
            const { escrow, randomUser } = fixture;

            await assert.rejects(async () => {
                await escrow.write.confirmFulfillment({ account: randomUser.account });
            });
        });
    });
});
