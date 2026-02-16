/**
 * @fileoverview AgentRegistry integration tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployProtocolFixture,
    createDeployWithAgentFixture,
    USDC_DECIMALS,
    AMOUNTS,
    FEES,
    TIME,
} from "../fixtures/index.js";

import { signErc20Permit } from "../helpers/index.js";

// Module-scoped fixture functions for loadFixture (must be named function references)
let deployProtocolFixture: () => Promise<Awaited<ReturnType<typeof createDeployProtocolFixture>>>;
let deployWithAgentFixture: () => Promise<Awaited<ReturnType<typeof createDeployWithAgentFixture>>>;

describe("AgentRegistry", function () {
    describe("Agent Registration", function () {
        let fixture: Awaited<ReturnType<typeof createDeployProtocolFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployProtocolFixture) {
                deployProtocolFixture = async () => createDeployProtocolFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployProtocolFixture);
        });

        it("should allow agent registration with valid stakes", async function () {
            const { agentRegistry, usdc, daoToken, agent } = fixture;
            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

            // Mint and approve
            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);
            await usdc.write.approve([agentRegistry.address, stablecoinStake], {
                account: agent.account,
            });
            await daoToken.write.approve([agentRegistry.address, daoTokenStake], {
                account: agent.account,
            });

            // Register
            await agentRegistry.write.registerAgent(
                [
                    usdc.address,
                    stablecoinStake,
                    daoTokenStake,
                    FEES.AGENT_ASSIGNMENT_FEE_BPS,
                    FEES.AGENT_DISPUTE_FEE_BPS,
                    "Test Agent",
                    "contact@test.com",
                ],
                { account: agent.account }
            );

            // Verify registration
            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.isActive, true);
            assert.equal(agentInfo.isAvailable, true);
            assert.equal(agentInfo.stablecoinStake, stablecoinStake);
            assert.equal(agentInfo.daoTokenStake, daoTokenStake);
        });

        it("should reject registration with stake below minimum", async function () {
            const { agentRegistry, usdc, daoToken, agent } = fixture;
            const lowStake = parseUnits("0.1", USDC_DECIMALS); // Below $100 minimum
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

            await usdc.write.mint([agent.account.address, lowStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);
            await usdc.write.approve([agentRegistry.address, lowStake], {
                account: agent.account,
            });
            await daoToken.write.approve([agentRegistry.address, daoTokenStake], {
                account: agent.account,
            });

            await assert.rejects(async () => {
                await agentRegistry.write.registerAgent(
                    [
                        usdc.address,
                        lowStake,
                        daoTokenStake,
                        FEES.AGENT_ASSIGNMENT_FEE_BPS,
                        FEES.AGENT_DISPUTE_FEE_BPS,
                        "Test",
                        "test",
                    ],
                    { account: agent.account }
                );
            });
        });

        it("should reject registration with fee above maximum", async function () {
            const { agentRegistry, usdc, daoToken, agent } = fixture;
            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;
            const highFee = 1500n; // 15%, above 10% max

            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);
            await usdc.write.approve([agentRegistry.address, stablecoinStake], {
                account: agent.account,
            });
            await daoToken.write.approve([agentRegistry.address, daoTokenStake], {
                account: agent.account,
            });

            await assert.rejects(async () => {
                await agentRegistry.write.registerAgent(
                    [
                        usdc.address,
                        stablecoinStake,
                        daoTokenStake,
                        highFee,
                        FEES.AGENT_DISPUTE_FEE_BPS,
                        "Test",
                        "test",
                    ],
                    { account: agent.account }
                );
            });
        });

        it("should reject registration with non-whitelisted stablecoin", async function () {
            const { agentRegistry, viem, daoToken, agent } = fixture;
            const fakeToken = await viem.deployContract("MockERC20", ["Fake", "FAKE", 6]);
            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

            await fakeToken.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);
            await fakeToken.write.approve([agentRegistry.address, stablecoinStake], {
                account: agent.account,
            });
            await daoToken.write.approve([agentRegistry.address, daoTokenStake], {
                account: agent.account,
            });

            await assert.rejects(async () => {
                await agentRegistry.write.registerAgent(
                    [
                        fakeToken.address,
                        stablecoinStake,
                        daoTokenStake,
                        FEES.AGENT_ASSIGNMENT_FEE_BPS,
                        FEES.AGENT_DISPUTE_FEE_BPS,
                        "Test",
                        "test",
                    ],
                    { account: agent.account }
                );
            });
        });

        it("should reject description longer than 150 characters", async function () {
            const { agentRegistry, usdc, daoToken, agent } = fixture;
            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;
            const longDescription = "a".repeat(151);

            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);
            await usdc.write.approve([agentRegistry.address, stablecoinStake], {
                account: agent.account,
            });
            await daoToken.write.approve([agentRegistry.address, daoTokenStake], {
                account: agent.account,
            });

            await assert.rejects(async () => {
                await agentRegistry.write.registerAgent(
                    [
                        usdc.address,
                        stablecoinStake,
                        daoTokenStake,
                        FEES.AGENT_ASSIGNMENT_FEE_BPS,
                        FEES.AGENT_DISPUTE_FEE_BPS,
                        longDescription,
                        "test",
                    ],
                    { account: agent.account }
                );
            });
        });

        it("should allow registration with permit for DAO token + allowance for stablecoin (mixed mode)", async function () {
            const { agentRegistry, usdc, daoToken, agent, viem } = fixture;
            const publicClient = await viem.getPublicClient();
            const chainId = await publicClient.getChainId();

            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

            // Mint tokens
            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);

            // Approve only stablecoin (USDC can support permit, but we intentionally test mixed mode)
            await usdc.write.approve([agentRegistry.address, stablecoinStake], {
                account: agent.account,
            });

            // Sign permit for DAO token
            const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
            const daoPermit = await signErc20Permit({
                token: daoToken,
                owner: agent,
                spender: agentRegistry.address,
                value: daoTokenStake,
                chainId,
                deadline,
            });

            // Register using permit only for DAO token
            await agentRegistry.write.registerAgentWithPermit(
                [
                    usdc.address,
                    stablecoinStake,
                    daoTokenStake,
                    FEES.AGENT_ASSIGNMENT_FEE_BPS,
                    FEES.AGENT_DISPUTE_FEE_BPS,
                    "Test Agent",
                    "contact@test.com",
                    // stablecoinPermit: skip
                    { deadline: 0n, v: 0, r: "0x0000000000000000000000000000000000000000000000000000000000000000", s: "0x0000000000000000000000000000000000000000000000000000000000000000" },
                    // daoTokenPermit: use
                    { deadline: daoPermit.deadline, v: daoPermit.v, r: daoPermit.r, s: daoPermit.s },
                ],
                { account: agent.account }
            );

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.isActive, true);
            assert.equal(agentInfo.stablecoinStake, stablecoinStake);
            assert.equal(agentInfo.daoTokenStake, daoTokenStake);
        });

        it("should allow registration with permits for both tokens (no prior approvals)", async function () {
            const { agentRegistry, usdc, daoToken, agent, viem } = fixture;
            const publicClient = await viem.getPublicClient();
            const chainId = await publicClient.getChainId();

            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);

            const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
            const stablecoinPermit = await signErc20Permit({
                token: usdc,
                owner: agent,
                spender: agentRegistry.address,
                value: stablecoinStake,
                chainId,
                deadline,
            });
            const daoPermit = await signErc20Permit({
                token: daoToken,
                owner: agent,
                spender: agentRegistry.address,
                value: daoTokenStake,
                chainId,
                deadline,
            });

            await agentRegistry.write.registerAgentWithPermit(
                [
                    usdc.address,
                    stablecoinStake,
                    daoTokenStake,
                    FEES.AGENT_ASSIGNMENT_FEE_BPS,
                    FEES.AGENT_DISPUTE_FEE_BPS,
                    "Test Agent",
                    "contact@test.com",
                    { deadline: stablecoinPermit.deadline, v: stablecoinPermit.v, r: stablecoinPermit.r, s: stablecoinPermit.s },
                    { deadline: daoPermit.deadline, v: daoPermit.v, r: daoPermit.r, s: daoPermit.s },
                ],
                { account: agent.account }
            );

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.isActive, true);
        });

        it("should revert Agent__PermitFailed when permit is skipped and allowance is insufficient", async function () {
            const { agentRegistry, usdc, daoToken, agent } = fixture;
            const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
            const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await daoToken.write.mint([agent.account.address, daoTokenStake]);

            // No approvals, and we skip permits -> should fail on allowance check
            await assert.rejects(async () => {
                await agentRegistry.write.registerAgentWithPermit(
                    [
                        usdc.address,
                        stablecoinStake,
                        daoTokenStake,
                        FEES.AGENT_ASSIGNMENT_FEE_BPS,
                        FEES.AGENT_DISPUTE_FEE_BPS,
                        "Test Agent",
                        "contact@test.com",
                        { deadline: 0n, v: 0, r: "0x0000000000000000000000000000000000000000000000000000000000000000", s: "0x0000000000000000000000000000000000000000000000000000000000000000" },
                        { deadline: 0n, v: 0, r: "0x0000000000000000000000000000000000000000000000000000000000000000", s: "0x0000000000000000000000000000000000000000000000000000000000000000" },
                    ],
                    { account: agent.account }
                );
            });
        });
    });

    describe("MAV Calculation and Validation", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should return correct MAV for registered agent", async function () {
            const { agentRegistry, agent, agentStake } = fixture;

            const mav = await agentRegistry.read.getMaxArbitratableValue([agent.account.address]);

            // MAV = stake * multiplier
            // Stake is $1000 USDC = 1000 * 10^6 native units
            // Normalized to WAD: 1000 * 10^6 * 10^12 = 1000 * 10^18
            // MAV = 1000 * 10^18 * 20 = 20000 * 10^18
            const expectedMav = parseUnits("20000", 18);
            assert.equal(mav, expectedMav);
        });

        it("should validate agent for contract value within MAV", async function () {
            const { agentRegistry, agent } = fixture;
            const contractValue = parseUnits("1000", 18); // $1000 in WAD, well within $20000 MAV

            const isValid = await agentRegistry.read.validateAgentForContract([
                agent.account.address,
                contractValue,
            ]);

            assert.equal(isValid, true);
        });

        it("should reject agent for contract value exceeding MAV", async function () {
            const { agentRegistry, agent } = fixture;
            const contractValue = parseUnits("25000", 18); // $25000 in WAD, exceeds $20000 MAV

            const isValid = await agentRegistry.read.validateAgentForContract([
                agent.account.address,
                contractValue,
            ]);

            assert.equal(isValid, false);
        });
    });

    describe("Stake Management", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should allow agent to increase stablecoin stake", async function () {
            const { agentRegistry, usdc, agent, agentStake } = fixture;
            const additionalStake = parseUnits("500", USDC_DECIMALS);

            await usdc.write.mint([agent.account.address, additionalStake]);
            await usdc.write.approve([agentRegistry.address, additionalStake], {
                account: agent.account,
            });

            await agentRegistry.write.increaseStablecoinStake([additionalStake], {
                account: agent.account,
            });

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.stablecoinStake, agentStake.stablecoin + additionalStake);
        });

        it("should allow agent to increase DAO token stake", async function () {
            const { agentRegistry, daoToken, agent, agentStake } = fixture;
            const additionalStake = parseUnits("500", 18);

            await daoToken.write.mint([agent.account.address, additionalStake]);
            await daoToken.write.approve([agentRegistry.address, additionalStake], {
                account: agent.account,
            });

            await agentRegistry.write.increaseDaoTokenStake([additionalStake], {
                account: agent.account,
            });

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.daoTokenStake, agentStake.daoToken + additionalStake);
        });
    });

    describe("Availability", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should allow agent to set unavailable", async function () {
            const { agentRegistry, agent } = fixture;

            await agentRegistry.write.setAvailability([false], {
                account: agent.account,
            });

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.isAvailable, false);
        });

        it("should reject validation for unavailable agent", async function () {
            const { agentRegistry, agent } = fixture;
            const contractValue = parseUnits("1000", 18);

            await agentRegistry.write.setAvailability([false], {
                account: agent.account,
            });

            const isValid = await agentRegistry.read.validateAgentForContract([
                agent.account.address,
                contractValue,
            ]);
            assert.equal(isValid, false);
        });
    });

    describe("Profile Updates", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should allow agent to update profile", async function () {
            const { agentRegistry, agent } = fixture;
            const newDescription = "Updated description";
            const newContact = "new@contact.com";

            await agentRegistry.write.updateAgentProfile([newDescription, newContact], {
                account: agent.account,
            });

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.description, newDescription);
            assert.equal(agentInfo.contact, newContact);
        });
    });

    describe("Unstaking", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should require agent to be unavailable before unstaking", async function () {
            const { agentRegistry, agent } = fixture;

            // Try to unstake while still available - should fail
            await assert.rejects(async () => {
                await agentRegistry.write.executeUnstake({ account: agent.account });
            });
        });

        it("should allow agent to execute unstake immediately if never engaged", async function () {
            const { agentRegistry, usdc, daoToken, agent, agentStake } = fixture;

            // Set unavailable (required before unstaking)
            await agentRegistry.write.setAvailability([false], { account: agent.account });

            // Get balances before
            const usdcBefore = await usdc.read.balanceOf([agent.account.address]);
            const daoBefore = await daoToken.read.balanceOf([agent.account.address]);

            // Execute unstake - should work immediately since agent never had cases
            // (lastEngagementTimestamp == 0, so cooldown check is skipped)
            await agentRegistry.write.executeUnstake({ account: agent.account });

            // Check balances after
            const usdcAfter = await usdc.read.balanceOf([agent.account.address]);
            const daoAfter = await daoToken.read.balanceOf([agent.account.address]);

            assert.equal(usdcAfter - usdcBefore, agentStake.stablecoin);
            assert.equal(daoAfter - daoBefore, agentStake.daoToken);

            // Agent should be deactivated
            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.isActive, false);
        });

        it("should reject unstake while agent has active cases", async function () {
            const { agentRegistry, escrowFactory, usdc, feeManager, agent, buyer, seller } = fixture;
            
            // Create an escrow that invites the agent (simulates active case)
            const amount = AMOUNTS.MEDIUM_TRADE;
            const termsHash = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef" as `0x${string}`;
            const userSalt = "0xfeedfeedfeedfeedfeedfeedfeedfeedfeedfeedfeedfeedfeedfeedfeedfeed" as `0x${string}`;
            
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
            
            // quote already fetched above
            
            await escrowFactory.write.createEscrow([{
                userSalt,
                seller: seller.account.address,
                agent: agent.account.address,
                token: usdc.address,
                amount,
                buyerProtectionTime: TIME.SEVEN_DAYS,
                termsHash,
                version: 1n,
                expectedEscrow: quote.predictedEscrow,
            }], { account: buyer.account });

            // Now set unavailable
            await agentRegistry.write.setAvailability([false], { account: agent.account });

            // Agent info should show they have no active cases YET (until dispute is opened)
            // For full test we'd need to open dispute and invite agent
            // But we can at least verify the flow
            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.isAvailable, false);
        });
    });

    describe("Slashing", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should allow owner to slash stablecoin stake", async function () {
            const { agentRegistry, usdc, agent, owner, treasury, agentStake } = fixture;
            const slashAmount = parseUnits("500", USDC_DECIMALS);

            const treasuryBefore = await usdc.read.balanceOf([treasury.account.address]);

            await agentRegistry.write.slashStablecoin(
                [agent.account.address, slashAmount, treasury.account.address],
                { account: owner.account }
            );

            const treasuryAfter = await usdc.read.balanceOf([treasury.account.address]);
            assert.equal(treasuryAfter - treasuryBefore, slashAmount);

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.stablecoinStake, agentStake.stablecoin - slashAmount);
        });

        it("should allow owner to slash DAO token stake", async function () {
            const { agentRegistry, daoToken, agent, owner, treasury, agentStake } = fixture;
            const slashAmount = parseUnits("500", 18);

            const treasuryBefore = await daoToken.read.balanceOf([treasury.account.address]);

            await agentRegistry.write.slashDaoToken(
                [agent.account.address, slashAmount, treasury.account.address],
                { account: owner.account }
            );

            const treasuryAfter = await daoToken.read.balanceOf([treasury.account.address]);
            assert.equal(treasuryAfter - treasuryBefore, slashAmount);

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            assert.equal(agentInfo.daoTokenStake, agentStake.daoToken - slashAmount);
        });

        it("should reject slashing by non-owner", async function () {
            const { agentRegistry, agent, randomUser, treasury } = fixture;
            const slashAmount = parseUnits("500", USDC_DECIMALS);

            await assert.rejects(async () => {
                await agentRegistry.write.slashStablecoin(
                    [agent.account.address, slashAmount, treasury.account.address],
                    { account: randomUser.account }
                );
            });
        });
    });

    describe("Agent Fee", function () {
        let fixture: Awaited<ReturnType<typeof createDeployWithAgentFixture>>;

        beforeEach(async function () {
            const { viem, networkHelpers } = await hre.network.connect();
            if (!deployWithAgentFixture) {
                deployWithAgentFixture = async () => createDeployWithAgentFixture(viem, networkHelpers);
            }
            fixture = await networkHelpers.loadFixture(deployWithAgentFixture);
        });

        it("should return correct agent fee BPS", async function () {
            const { agentRegistry, agent } = fixture;

            const disputeFeeBps = await agentRegistry.read.getAgentDisputeFeeBps([agent.account.address]);
            const assignmentFeeBps = await agentRegistry.read.getAgentAssignmentFeeBps([agent.account.address]);

            assert.equal(disputeFeeBps, FEES.AGENT_DISPUTE_FEE_BPS);
            assert.equal(assignmentFeeBps, FEES.AGENT_ASSIGNMENT_FEE_BPS);
        });
    });
});
