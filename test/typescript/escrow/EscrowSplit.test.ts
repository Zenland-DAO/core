/**
 * @fileoverview EscrowImplementation split flow tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";

import {
    createDeployWithEscrowFixture,
} from "../fixtures/index.js";
import {
    EscrowState,
    assertEscrowState,
    getBalance,
    calculateSplit,
    BPS_100_PERCENT,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithEscrowFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithEscrowFixture>>>;

describe("EscrowImplementation - Split Flow", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithEscrowFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployWithEscrowFixture) {
            deployWithEscrowFixture = async () => createDeployWithEscrowFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithEscrowFixture);
    });

    describe("proposeSplit", function () {
        it("should allow buyer to propose split in ACTIVE state", async function () {
            const { escrow, buyer } = fixture;

            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            const proposedBuyerBps = await escrow.read.proposedBuyerBps();
            const proposedSellerBps = await escrow.read.proposedSellerBps();
            const splitProposer = await escrow.read.splitProposer();

            assert.equal(proposedBuyerBps, 7000n);
            assert.equal(proposedSellerBps, 3000n);
            assert.equal(splitProposer.toLowerCase(), buyer.account.address.toLowerCase());
        });

        it("should allow seller to propose split", async function () {
            const { escrow, seller } = fixture;

            await escrow.write.proposeSplit([4000n, 6000n], { account: seller.account });

            const splitProposer = await escrow.read.splitProposer();
            assert.equal(splitProposer.toLowerCase(), seller.account.address.toLowerCase());
        });

        it("should auto-approve proposer's own proposal", async function () {
            const { escrow, buyer } = fixture;

            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            const buyerApproved = await escrow.read.buyerApprovedSplit();
            assert.equal(buyerApproved, true);
        });

        it("should allow proposer to overwrite their own proposal", async function () {
            const { escrow, buyer } = fixture;

            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });
            await escrow.write.proposeSplit([6000n, 4000n], { account: buyer.account });

            const proposedBuyerBps = await escrow.read.proposedBuyerBps();
            assert.equal(proposedBuyerBps, 6000n);
        });

        it("should allow other party to counter-propose", async function () {
            const { escrow, buyer, seller } = fixture;

            // Buyer proposes 70/30
            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            // Seller counter-proposes 40/60
            await escrow.write.proposeSplit([4000n, 6000n], { account: seller.account });

            const proposedBuyerBps = await escrow.read.proposedBuyerBps();
            const proposedSellerBps = await escrow.read.proposedSellerBps();
            const splitProposer = await escrow.read.splitProposer();

            assert.equal(proposedBuyerBps, 4000n);
            assert.equal(proposedSellerBps, 6000n);
            assert.equal(splitProposer.toLowerCase(), seller.account.address.toLowerCase());

            // Seller should be auto-approved now
            const sellerApproved = await escrow.read.sellerApprovedSplit();
            assert.equal(sellerApproved, true);

            // Buyer approval should be reset
            const buyerApproved = await escrow.read.buyerApprovedSplit();
            assert.equal(buyerApproved, false);
        });

        it("should reject split with BPS not summing to 10000", async function () {
            const { escrow, buyer } = fixture;

            await assert.rejects(async () => {
                await escrow.write.proposeSplit([5000n, 4000n], { account: buyer.account }); // Only 9000
            });
        });

        it("should reject split from non-party", async function () {
            const { escrow, randomUser } = fixture;

            await assert.rejects(async () => {
                await escrow.write.proposeSplit([5000n, 5000n], { account: randomUser.account });
            });
        });

        it("should allow split in DISPUTED state", async function () {
            const { escrow, buyer, seller } = fixture;

            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.proposeSplit([5000n, 5000n], { account: seller.account });

            const proposedBuyerBps = await escrow.read.proposedBuyerBps();
            assert.equal(proposedBuyerBps, 5000n);
        });

        it("should reject split in terminal state", async function () {
            const { escrow, buyer, seller } = fixture;

            // Release first
            await escrow.write.release({ account: buyer.account });

            await assert.rejects(async () => {
                await escrow.write.proposeSplit([5000n, 5000n], { account: seller.account });
            });
        });
    });

    describe("approveSplit", function () {
        it("should auto-execute split on second approval", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            // Buyer proposes 70/30
            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);

            // Seller approves - should auto-execute
            await escrow.write.approveSplit([7000n, 3000n], { account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);

            const { buyerAmount, sellerAmount } = calculateSplit(escrowParams.amount, 7000n, 3000n);

            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);

            await assertEscrowState(escrow, EscrowState.SPLIT);
        });

        it("should execute 50/50 split correctly", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.proposeSplit([5000n, 5000n], { account: buyer.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.approveSplit([5000n, 5000n], { account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);

            const { buyerAmount, sellerAmount } = calculateSplit(escrowParams.amount, 5000n, 5000n);

            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);
        });

        it("should execute 100/0 split (full refund)", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.proposeSplit([BPS_100_PERCENT, 0n], { account: buyer.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);

            await escrow.write.approveSplit([BPS_100_PERCENT, 0n], { account: seller.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);

            assert.equal(buyerAfter - buyerBefore, escrowParams.amount);
            await assertEscrowState(escrow, EscrowState.SPLIT);
        });

        it("should execute 0/100 split (full release)", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            await escrow.write.proposeSplit([0n, BPS_100_PERCENT], { account: seller.account });

            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.approveSplit([0n, BPS_100_PERCENT], { account: buyer.account });

            const sellerAfter = await getBalance(usdc, seller.account.address);

            assert.equal(sellerAfter - sellerBefore, escrowParams.amount);
        });

        it("should reject approval from proposer", async function () {
            const { escrow, buyer } = fixture;

            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            await assert.rejects(async () => {
                await escrow.write.approveSplit([7000n, 3000n], { account: buyer.account });
            });
        });

        it("should reject approval with wrong expected values (front-running protection)", async function () {
            const { escrow, buyer, seller } = fixture;

            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            // Try to approve with different values
            await assert.rejects(async () => {
                await escrow.write.approveSplit([6000n, 4000n], { account: seller.account });
            });
        });

        it("should reject approval from non-party", async function () {
            const { escrow, buyer, randomUser } = fixture;

            await escrow.write.proposeSplit([5000n, 5000n], { account: buyer.account });

            await assert.rejects(async () => {
                await escrow.write.approveSplit([5000n, 5000n], { account: randomUser.account });
            });
        });
    });

    describe("Split in AGENT_INVITED state", function () {
        it("should allow split negotiation even with agent invited", async function () {
            const { escrow, usdc, buyer, seller, escrowParams } = fixture;

            // Open dispute and invite agent
            await escrow.write.openDispute({ account: buyer.account });
            await escrow.write.inviteAgent({ account: buyer.account });

            // Parties can still negotiate split
            await escrow.write.proposeSplit([5000n, 5000n], { account: seller.account });

            const buyerBefore = await getBalance(usdc, buyer.account.address);
            const sellerBefore = await getBalance(usdc, seller.account.address);

            await escrow.write.approveSplit([5000n, 5000n], { account: buyer.account });

            const buyerAfter = await getBalance(usdc, buyer.account.address);
            const sellerAfter = await getBalance(usdc, seller.account.address);

            const { buyerAmount, sellerAmount } = calculateSplit(escrowParams.amount, 5000n, 5000n);

            assert.equal(buyerAfter - buyerBefore, buyerAmount);
            assert.equal(sellerAfter - sellerBefore, sellerAmount);

            await assertEscrowState(escrow, EscrowState.SPLIT);
        });
    });

    describe("Edge Cases", function () {
        it("should handle proposal overwrite correctly resetting approvals", async function () {
            const { escrow, buyer, seller } = fixture;

            // Buyer proposes 70/30
            await escrow.write.proposeSplit([7000n, 3000n], { account: buyer.account });

            // Seller proposes different split (counter)
            await escrow.write.proposeSplit([4000n, 6000n], { account: seller.account });

            // Buyer's approval should be reset
            const buyerApproved = await escrow.read.buyerApprovedSplit();
            assert.equal(buyerApproved, false);

            // Seller should be auto-approved (they're the new proposer)
            const sellerApproved = await escrow.read.sellerApprovedSplit();
            assert.equal(sellerApproved, true);
        });
    });
});
