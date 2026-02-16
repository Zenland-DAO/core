/**
 * @fileoverview EscrowFactory integration tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits, keccak256, encodePacked } from "viem";

import {
    createDeployWithAgentFixture,
    USDC_DECIMALS,
    AMOUNTS,
    TIME,
    FEES,
} from "../fixtures/index.js";
import {
    generateSalt,
    generateTermsHash,
    mintAndApprove,
    EscrowState,
} from "../helpers/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployWithAgentFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithAgentFixture>>>;

describe("EscrowFactory", function () {
    let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployWithAgentFixture) {
            deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
    });

    describe("Address Prediction", function () {
        it("should predict escrow address correctly", async function () {
            const { escrowFactory, buyer, usdc } = fixture;
            const userSalt = generateSalt();

            const predictedAddress = await escrowFactory.read.predictAddress([
                userSalt,
                buyer.account.address,
                1n, // version
            ]);

            assert.ok(predictedAddress.startsWith("0x"));
            assert.equal(predictedAddress.length, 42);
        });

        it("should return different addresses for different salts", async function () {
            const { escrowFactory, buyer } = fixture;
            const salt1 = generateSalt();
            const salt2 = generateSalt();

            const addr1 = await escrowFactory.read.predictAddress([
                salt1,
                buyer.account.address,
                1n,
            ]);
            const addr2 = await escrowFactory.read.predictAddress([
                salt2,
                buyer.account.address,
                1n,
            ]);

            assert.notEqual(addr1, addr2);
        });

        it("should return different addresses for different buyers", async function () {
            const { escrowFactory, buyer, seller } = fixture;
            const salt = generateSalt();

            const addr1 = await escrowFactory.read.predictAddress([
                salt,
                buyer.account.address,
                1n,
            ]);
            const addr2 = await escrowFactory.read.predictAddress([
                salt,
                seller.account.address,
                1n,
            ]);

            assert.notEqual(addr1, addr2);
        });
    });

    describe("Quote Generation", function () {
        it("should return correct quote with fee", async function () {
            const { escrowFactory, feeManager, buyer, usdc } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;

            const quote = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            // Verify predicted escrow address
            const expectedAddress = await escrowFactory.read.predictAddress([
                userSalt,
                buyer.account.address,
                1n,
            ]);
            assert.equal(quote.predictedEscrow, expectedAddress);

            // Verify fee calculation matches FeeManager
            const expectedFee = await feeManager.read.calculateFee([usdc.address, amount]);
            assert.equal(quote.creationFee, expectedFee);

            // No agent provided, so assignment fee should be 0
            assert.equal(quote.assignmentFee, 0n);

            // Verify version
            assert.equal(quote.versionUsed, 1n);
        });
    });

    describe("Escrow Creation", function () {
        it("should reject when agent is buyer", async function () {
            const { escrowFactory, feeManager, agentRegistry, usdc, agent, seller } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();
            const zeroAddress = "0x0000000000000000000000000000000000000000";

            // Calculate total needed without calling quoteCreateEscrowWithAgent (it should revert)
            const creationFee = await feeManager.read.calculateFee([usdc.address, amount]);
            const assignmentFeeBps = await agentRegistry.read.getAgentAssignmentFeeBps([
                agent.account.address,
            ]);
            const assignmentFee = (amount * assignmentFeeBps) / 10_000n;
            const totalAmount = amount + creationFee + assignmentFee;

            await mintAndApprove(usdc, escrowFactory.address, agent, totalAmount);

            await assert.rejects(async () => {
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
                            expectedEscrow: zeroAddress,
                        },
                    ],
                    { account: agent.account }
                );
            });
        });

        it("should reject when agent is seller", async function () {
            const { escrowFactory, feeManager, agentRegistry, usdc, buyer, agent } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();
            const zeroAddress = "0x0000000000000000000000000000000000000000";

            const creationFee = await feeManager.read.calculateFee([usdc.address, amount]);
            const assignmentFeeBps = await agentRegistry.read.getAgentAssignmentFeeBps([
                agent.account.address,
            ]);
            const assignmentFee = (amount * assignmentFeeBps) / 10_000n;
            const totalAmount = amount + creationFee + assignmentFee;

            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await assert.rejects(async () => {
                await escrowFactory.write.createEscrow(
                    [
                        {
                            userSalt,
                            seller: agent.account.address,
                            agent: agent.account.address,
                            token: usdc.address,
                            amount,
                            buyerProtectionTime: TIME.SEVEN_DAYS,
                            termsHash,
                            version: 1n,
                            expectedEscrow: zeroAddress,
                        },
                    ],
                    { account: buyer.account }
                );
            });
        });

        it("should create escrow at predicted address", async function () {
            const { escrowFactory, feeManager, usdc, buyer, seller, agent } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            // Get quote
            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            // Mint and approve
            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            // Create escrow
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

            // Verify escrow is registered
            const isEscrow = await escrowFactory.read.isEscrow([quote.predictedEscrow]);
            assert.equal(isEscrow, true);
        });

        it("should transfer funds to escrow correctly", async function () {
            const { escrowFactory, feeManager, usdc, buyer, seller, agent, viem } = fixture;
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

            // Check escrow balance
            const escrowBalance = await usdc.read.balanceOf([quote.predictedEscrow]);
            assert.equal(escrowBalance, amount);
        });

        it("should transfer fee to treasury", async function () {
            const { escrowFactory, feeManager, usdc, buyer, seller, agent, treasury } = fixture;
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

            const treasuryBefore = await usdc.read.balanceOf([treasury.account.address]);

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

            const treasuryAfter = await usdc.read.balanceOf([treasury.account.address]);
            assert.equal(treasuryAfter - treasuryBefore, quote.creationFee);
        });

        it("should initialize escrow with correct state", async function () {
            const { escrowFactory, usdc, buyer, seller, agent, viem } = fixture;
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

            // Get escrow contract
            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);

            // Verify state
            assert.equal(await escrow.read.state(), EscrowState.PENDING);
            assert.equal((await escrow.read.buyer()).toLowerCase(), buyer.account.address.toLowerCase());
            assert.equal((await escrow.read.seller()).toLowerCase(), seller.account.address.toLowerCase());
            assert.equal((await escrow.read.agent()).toLowerCase(), agent.account.address.toLowerCase());
            assert.equal(await escrow.read.amount(), amount);
            assert.equal(await escrow.read.termsHash(), termsHash);
        });

        it("should support locked escrow (agent=0)", async function () {
            const { escrowFactory, usdc, buyer, seller, viem } = fixture;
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

            const totalAmount = amount + quote.creationFee; // locked escrow => no assignment fee
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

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
            assert.equal(await escrow.read.agent(), zeroAddress);
        });

        it("should reject amount below minimum", async function () {
            const { escrowFactory, usdc, buyer, seller, agent } = fixture;
            const userSalt = generateSalt();
            const amount = parseUnits("5", USDC_DECIMALS); // Below $10 minimum
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await assert.rejects(async () => {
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
            });
        });

        it("should reject buyer protection time below minimum", async function () {
            const { escrowFactory, usdc, buyer, seller, agent } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await assert.rejects(async () => {
                await escrowFactory.write.createEscrow(
                    [
                        {
                            userSalt,
                            seller: seller.account.address,
                            agent: agent.account.address,
                            token: usdc.address,
                            amount,
                            buyerProtectionTime: 3600n, // 1 hour, below 1 day minimum
                            termsHash,
                            version: 1n,
                            expectedEscrow: quote.predictedEscrow,
                        },
                    ],
                    { account: buyer.account }
                );
            });
        });

        it("should reject mismatched expected escrow address", async function () {
            const { escrowFactory, usdc, buyer, seller, agent } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            // Use wrong expected address
            const wrongAddress = "0x1234567890123456789012345678901234567890";

            await assert.rejects(async () => {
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
                            expectedEscrow: wrongAddress,
                        },
                    ],
                    { account: buyer.account }
                );
            });
        });

        it("should reject seller same as buyer", async function () {
            const { escrowFactory, usdc, buyer, agent } = fixture;
            const userSalt = generateSalt();
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = generateTermsHash();

            const quote = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            const totalAmount = amount + quote.creationFee;
            await mintAndApprove(usdc, escrowFactory.address, buyer, totalAmount);

            await assert.rejects(async () => {
                await escrowFactory.write.createEscrow(
                    [
                        {
                            userSalt,
                            seller: buyer.account.address, // Same as buyer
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
            });
        });
    });

    describe("Version Management", function () {
        it("should allow owner to register new implementation", async function () {
            const { escrowFactory, viem, owner } = fixture;

            // Deploy new implementation
            const newImpl = await viem.deployContract("EscrowImplementation");

            // Register as v2
            await escrowFactory.write.registerImplementation([2n, newImpl.address], {
                account: owner.account,
            });

            const registeredAddr = await escrowFactory.read.escrowImplementations([2n]);
            assert.equal(registeredAddr.toLowerCase(), newImpl.address.toLowerCase());

            const latestVersion = await escrowFactory.read.latestVersion();
            assert.equal(latestVersion, 2n);
        });

        it("should allow owner to set default version", async function () {
            const { escrowFactory, viem, owner } = fixture;

            // Deploy and register v2
            const newImpl = await viem.deployContract("EscrowImplementation");
            await escrowFactory.write.registerImplementation([2n, newImpl.address], {
                account: owner.account,
            });

            // Set default to v2
            await escrowFactory.write.setDefaultVersion([2n], {
                account: owner.account,
            });

            const defaultVersion = await escrowFactory.read.defaultVersion();
            assert.equal(defaultVersion, 2n);
        });
        describe("Seller Acceptance Settings", function () {
            it("should allow owner to set seller accept time", async function () {
                const { escrowFactory, owner } = fixture;

                // Default is 7 days
                assert.equal(await escrowFactory.read.sellerAcceptTime(), TIME.SEVEN_DAYS);

                // Change to 3 days
                await escrowFactory.write.setSellerAcceptTime([BigInt(TIME.ONE_DAY * 3n)], {
                    account: owner.account,
                });

                assert.equal(await escrowFactory.read.sellerAcceptTime(), BigInt(TIME.ONE_DAY * 3n));
            });

            it("should snapshot seller accept time on escrow creation", async function () {
                const { escrowFactory, usdc, buyer, seller, agent, owner, viem } = fixture;

                // Change to 3 days
                const threeDays = BigInt(TIME.ONE_DAY * 3n);
                await escrowFactory.write.setSellerAcceptTime([threeDays], {
                    account: owner.account,
                });

                // Create Escrow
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

                const escrow = await viem.getContractAt(
                    "EscrowImplementation",
                    quote.predictedEscrow
                );

                // Check snapshot
                assert.equal(await escrow.read.sellerAcceptTimeSnapshot(), threeDays);

                // Check deadline calculation (approximate)
                const deadline = await escrow.read.sellerAcceptDeadline();
                const client = await viem.getPublicClient();
                const block = await client.getBlock();
                const now = block.timestamp;

                assert.ok(deadline >= now + threeDays - 10n);
                assert.ok(deadline <= now + threeDays + 10n);
            });

            it("should reject setting seller accept time by non-owner", async function () {
                const { escrowFactory, buyer } = fixture;

                await assert.rejects(async () => {
                    await escrowFactory.write.setSellerAcceptTime([BigInt(TIME.ONE_DAY)], {
                        account: buyer.account,
                    });
                });
            });
        });
    });
});
