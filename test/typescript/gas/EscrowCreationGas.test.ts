/**
 * @fileoverview Gas benchmarks for escrow creation flows.
 *
 * Why this exists:
 * Hardhat `--gas-stats` doesn't reliably attribute gas through ERC1967Proxy
 * (delegatecall) and EIP-1167 clones.
 *
 * So here we measure real tx gas usage from receipts.
 */

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";

import {
    createDeployWithAgentFixture,
    AMOUNTS,
    TIME,
} from "../fixtures/index.js";

import {
    createEscrowParams,
    clearGasBenchmarks,
    recordGas,
    printGasBenchmarks,
    signErc20Permit,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithAgentFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithAgentFixture>>>;

describe("Gas Benchmarks - Escrow Creation", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

    // Important: don't clear between tests, otherwise we only print the last one.
    before(function () {
        clearGasBenchmarks();
    });

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployWithAgentFixture) {
            deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
    });

    after(function () {
        // Print once at end of this file run.
        printGasBenchmarks();
    });

    it("createEscrow (with agent)", async function () {
        const { escrowFactory, usdc, buyer, seller, agent, viem } = fixture;
        const publicClient = await viem.getPublicClient();

        const amount = AMOUNTS.MEDIUM_TRADE;
        const userSalt = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as `0x${string}`;
        const termsHash = "0x1111111111111111111111111111111111111111111111111111111111111111" as `0x${string}`;

        const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
            userSalt,
            buyer.account.address,
            agent.account.address,
            usdc.address,
            amount,
            1n,
        ]);

        const totalAmount = amount + quote.creationFee + quote.assignmentFee;
        await usdc.write.mint([buyer.account.address, totalAmount]);
        await usdc.write.approve([escrowFactory.address, totalAmount], { account: buyer.account });

        const hash = await escrowFactory.write.createEscrow(
            [
                createEscrowParams({
                    userSalt,
                    seller: seller.account.address,
                    agent: agent.account.address,
                    token: usdc.address,
                    amount,
                    buyerProtectionTime: TIME.SEVEN_DAYS,
                    termsHash,
                    version: 1n,
                    expectedEscrow: quote.predictedEscrow,
                }),
            ],
            { account: buyer.account }
        );

        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        assert.ok(receipt.status === "success");

        recordGas("createEscrow(agent)", receipt.gasUsed);
    });

    it("createEscrow (locked, agent=0)", async function () {
        const { escrowFactory, usdc, buyer, seller, viem } = fixture;
        const publicClient = await viem.getPublicClient();

        const amount = AMOUNTS.MEDIUM_TRADE;
        const userSalt = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as `0x${string}`;
        const termsHash = "0x2222222222222222222222222222222222222222222222222222222222222222" as `0x${string}`;
        const zeroAddress = "0x0000000000000000000000000000000000000000";

        const quote = await escrowFactory.read.quoteCreateEscrow([
            userSalt,
            buyer.account.address,
            usdc.address,
            amount,
            1n,
        ]);

        const totalAmount = amount + quote.creationFee;
        await usdc.write.mint([buyer.account.address, totalAmount]);
        await usdc.write.approve([escrowFactory.address, totalAmount], { account: buyer.account });

        const hash = await escrowFactory.write.createEscrow(
            [
                createEscrowParams({
                    userSalt,
                    seller: seller.account.address,
                    agent: zeroAddress,
                    token: usdc.address,
                    amount,
                    buyerProtectionTime: TIME.SEVEN_DAYS,
                    termsHash,
                    version: 1n,
                    expectedEscrow: quote.predictedEscrow,
                }),
            ],
            { account: buyer.account }
        );

        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        assert.ok(receipt.status === "success");

        recordGas("createEscrow(locked)", receipt.gasUsed);
    });

    it("createEscrowWithPermit (MockERC20 supports ERC20Permit)", async function () {
        const { escrowFactory, usdc, buyer, seller, agent, viem } = fixture;
        const publicClient = await viem.getPublicClient();
        const chainId = await publicClient.getChainId();

        const amount = AMOUNTS.MEDIUM_TRADE;
        const userSalt = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as `0x${string}`;
        const termsHash = "0x3333333333333333333333333333333333333333333333333333333333333333" as `0x${string}`;

        const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
            userSalt,
            buyer.account.address,
            agent.account.address,
            usdc.address,
            amount,
            1n,
        ]);

        const totalAmount = amount + quote.creationFee + quote.assignmentFee;
        await usdc.write.mint([buyer.account.address, totalAmount]);

        // Sign permit that approves EscrowFactory for totalAmount
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
        const permit = await signErc20Permit({
            token: usdc,
            owner: buyer,
            spender: escrowFactory.address,
            value: totalAmount,
            chainId,
            deadline,
        });

        const hash = await escrowFactory.write.createEscrowWithPermit(
            [
                createEscrowParams({
                    userSalt,
                    seller: seller.account.address,
                    agent: agent.account.address,
                    token: usdc.address,
                    amount,
                    buyerProtectionTime: TIME.SEVEN_DAYS,
                    termsHash,
                    version: 1n,
                    expectedEscrow: quote.predictedEscrow,
                }),
                {
                    deadline: permit.deadline,
                    v: permit.v,
                    r: permit.r,
                    s: permit.s,
                },
            ],
            { account: buyer.account }
        );

        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        assert.ok(receipt.status === "success");

        recordGas("createWithPermit(agent)", receipt.gasUsed);
    });
});
