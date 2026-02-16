/**
 * @fileoverview DAO → AgentRegistry governance tests
 * @description Tests for DAO controlling AgentRegistry via governance proposals (including slashing)
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployProtocolWithDAOAndAgentFixture,
    type ProtocolWithDAOAndAgentFixture,
    TIME,
    AMOUNTS,
} from "../fixtures/index.js";
import {
    createProposal,
    proposeAndExecute,
    encodeRegistrySlashStablecoin,
    encodeRegistrySlashDaoToken,
    encodeRegistrySetMinStablecoinStake,
    encodeRegistrySetMinDaoTokenStake,
    encodeRegistrySetMaxAssignmentFeeBps,
    encodeRegistrySetMaxDisputeFeeBps,
    encodeRegistrySetMavMultiplier,
    encodeRegistrySetUnstakeCooldown,
    encodeTransferOwnership,
} from "../helpers/dao.js";

// Module-scoped fixture function for loadFixture
let deployProtocolWithDAOAndAgentFixture: () => Promise<ProtocolWithDAOAndAgentFixture>;

describe("DAO → AgentRegistry Governance", function () {
    let fixture: ProtocolWithDAOAndAgentFixture;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployProtocolWithDAOAndAgentFixture) {
            deployProtocolWithDAOAndAgentFixture = async () => createDeployProtocolWithDAOAndAgentFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployProtocolWithDAOAndAgentFixture);
    });

    describe("Ownership Verification", function () {
        it("should have DAO Timelock as AgentRegistry owner", async function () {
            const { agentRegistry, daoTimelock } = fixture;

            const owner = await agentRegistry.read.owner();
            assert.equal(owner.toLowerCase(), daoTimelock.address.toLowerCase());
        });

        it("should reject direct owner calls from non-timelock", async function () {
            const { agentRegistry, daoCreator } = fixture;

            await assert.rejects(async () => {
                await agentRegistry.write.setMinStablecoinStake(
                    [parseUnits("200", 18)],
                    { account: daoCreator.account }
                );
            });
        });
    });

    describe("Agent Slashing via Governance", function () {
        describe("slashStablecoin", function () {
            it("should slash agent stablecoin stake via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, treasury, usdc, networkHelpers } = fixture;

                // Get agent info before slashing
                const agentInfoBefore = await agentRegistry.read.getAgentInfo([agent.account.address]);
                const slashAmount = agentInfoBefore.stablecoinStake / 2n; // Slash 50%

                // Treasury balance before
                const treasuryBalanceBefore = await usdc.read.balanceOf([treasury.account.address]);

                // Create and execute slashing proposal
                const calldata = encodeRegistrySlashStablecoin(
                    agent.account.address,
                    slashAmount,
                    treasury.account.address
                );

                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Slash agent stablecoin stake for misconduct"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                // Verify agent stake was reduced
                const agentInfoAfter = await agentRegistry.read.getAgentInfo([agent.account.address]);
                assert.equal(agentInfoAfter.stablecoinStake, agentInfoBefore.stablecoinStake - slashAmount);

                // Verify treasury received slashed amount
                const treasuryBalanceAfter = await usdc.read.balanceOf([treasury.account.address]);
                assert.equal(treasuryBalanceAfter - treasuryBalanceBefore, slashAmount);
            });

            it("should reduce agent MAV after slashing", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, treasury, networkHelpers } = fixture;

                // Get MAV before slashing
                const mavBefore = await agentRegistry.read.getMaxArbitratableValue([agent.account.address]);

                // Get agent info and calculate slash
                const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
                const slashAmount = agentInfo.stablecoinStake / 2n; // Slash 50%

                // Create and execute slashing proposal
                const calldata = encodeRegistrySlashStablecoin(
                    agent.account.address,
                    slashAmount,
                    treasury.account.address
                );

                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(agentRegistry.address, calldata, "Slash stablecoin"),
                    networkHelpers
                );

                // Verify MAV was reduced (approximately by 50%)
                const mavAfter = await agentRegistry.read.getMaxArbitratableValue([agent.account.address]);
                assert.ok(mavAfter < mavBefore);
                // MAV should be roughly half
                assert.ok(mavAfter >= (mavBefore / 2n) - 1n && mavAfter <= (mavBefore / 2n) + 1n);
            });

            it("should allow slashing entire stablecoin stake", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, treasury, networkHelpers } = fixture;

                const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
                const fullSlash = agentInfo.stablecoinStake;

                const calldata = encodeRegistrySlashStablecoin(
                    agent.account.address,
                    fullSlash,
                    treasury.account.address
                );

                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(agentRegistry.address, calldata, "Full slash"),
                    networkHelpers
                );

                // Verify stake is now 0
                const agentInfoAfter = await agentRegistry.read.getAgentInfo([agent.account.address]);
                assert.equal(agentInfoAfter.stablecoinStake, 0n);

                // Agent should still be active but with 0 MAV
                assert.equal(agentInfoAfter.isActive, true);
                const mav = await agentRegistry.read.getMaxArbitratableValue([agent.account.address]);
                assert.equal(mav, 0n);
            });
        });

        describe("slashDaoToken", function () {
            it("should slash agent DAO token stake via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, treasury, mockDaoToken, networkHelpers } = fixture;

                // Get agent info before slashing
                const agentInfoBefore = await agentRegistry.read.getAgentInfo([agent.account.address]);
                const slashAmount = agentInfoBefore.daoTokenStake / 2n; // Slash 50%

                // Treasury DAO token balance before
                const treasuryBalanceBefore = await mockDaoToken.read.balanceOf([treasury.account.address]);

                // Create and execute slashing proposal
                const calldata = encodeRegistrySlashDaoToken(
                    agent.account.address,
                    slashAmount,
                    treasury.account.address
                );

                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Slash agent DAO token stake for protocol misalignment"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                // Verify agent DAO stake was reduced
                const agentInfoAfter = await agentRegistry.read.getAgentInfo([agent.account.address]);
                assert.equal(agentInfoAfter.daoTokenStake, agentInfoBefore.daoTokenStake - slashAmount);

                // Verify treasury received slashed amount
                const treasuryBalanceAfter = await mockDaoToken.read.balanceOf([treasury.account.address]);
                assert.equal(treasuryBalanceAfter - treasuryBalanceBefore, slashAmount);
            });

            it("should allow slashing to a different recipient", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, mockDaoToken, networkHelpers, viem } = fixture;
                const [, , , , , customRecipient] = await viem.getWalletClients();

                const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
                const slashAmount = parseUnits("100", 18);

                const recipientBalanceBefore = await mockDaoToken.read.balanceOf([customRecipient.account.address]);

                const calldata = encodeRegistrySlashDaoToken(
                    agent.account.address,
                    slashAmount,
                    customRecipient.account.address
                );

                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(agentRegistry.address, calldata, "Slash to custom recipient"),
                    networkHelpers
                );

                const recipientBalanceAfter = await mockDaoToken.read.balanceOf([customRecipient.account.address]);
                assert.equal(recipientBalanceAfter - recipientBalanceBefore, slashAmount);
            });
        });

        describe("Combined Slashing", function () {
            it("should allow slashing both stakes in separate proposals", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, treasury, networkHelpers } = fixture;

                const agentInfoBefore = await agentRegistry.read.getAgentInfo([agent.account.address]);

                // Slash stablecoin
                const stablecoinSlash = agentInfoBefore.stablecoinStake / 4n;
                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(
                        agentRegistry.address,
                        encodeRegistrySlashStablecoin(agent.account.address, stablecoinSlash, treasury.account.address),
                        "Slash stablecoin"
                    ),
                    networkHelpers
                );

                // Slash DAO token
                const daoTokenSlash = agentInfoBefore.daoTokenStake / 4n;
                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(
                        agentRegistry.address,
                        encodeRegistrySlashDaoToken(agent.account.address, daoTokenSlash, treasury.account.address),
                        "Slash DAO token"
                    ),
                    networkHelpers
                );

                // Verify both slashes applied
                const agentInfoAfter = await agentRegistry.read.getAgentInfo([agent.account.address]);
                assert.equal(agentInfoAfter.stablecoinStake, agentInfoBefore.stablecoinStake - stablecoinSlash);
                assert.equal(agentInfoAfter.daoTokenStake, agentInfoBefore.daoTokenStake - daoTokenSlash);
            });
        });
    });

    describe("Parameter Updates via Governance", function () {
        describe("setMinStablecoinStake", function () {
            it("should update minimum stablecoin stake via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                const newMinStake = parseUnits("200", 18); // $200 in WAD

                const calldata = encodeRegistrySetMinStablecoinStake(newMinStake);
                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Increase minimum stablecoin stake to $200"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                const currentMinStake = await agentRegistry.read.minStablecoinStake();
                assert.equal(currentMinStake, newMinStake);
            });
        });

        describe("setMinDaoTokenStake", function () {
            it("should update minimum DAO token stake via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                const newMinStake = parseUnits("500", 18); // 500 tokens

                const calldata = encodeRegistrySetMinDaoTokenStake(newMinStake);
                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Increase minimum DAO token stake to 500"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                const currentMinStake = await agentRegistry.read.minDaoTokenStake();
                assert.equal(currentMinStake, newMinStake);
            });
        });

        describe("setMaxAssignmentFeeBps", function () {
            it("should update maximum assignment fee via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                const newMaxFee = 300n; // 3%

                const calldata = encodeRegistrySetMaxAssignmentFeeBps(newMaxFee);
                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Reduce maximum assignment fee to 3%"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                const currentMaxFee = await agentRegistry.read.maxAssignmentFeeBps();
                assert.equal(currentMaxFee, newMaxFee);
            });

            it("should cap max assignment fee at 10% (hard limit)", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                // Try to set max fee above hard limit (1500 = 15%)
                const excessiveFee = 1500n;

                const calldata = encodeRegistrySetMaxAssignmentFeeBps(excessiveFee);
                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(agentRegistry.address, calldata, "Try excessive max assignment fee"),
                    networkHelpers
                );

                // Should be capped at 1000 (10%)
                const currentMaxFee = await agentRegistry.read.maxAssignmentFeeBps();
                assert.equal(currentMaxFee, 1000n);
            });
        });

        describe("setMaxDisputeFeeBps", function () {
            it("should update maximum dispute fee via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                const newMaxFee = 500n; // 5%

                const calldata = encodeRegistrySetMaxDisputeFeeBps(newMaxFee);
                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Reduce maximum dispute fee to 5%"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                const currentMaxFee = await agentRegistry.read.maxDisputeFeeBps();
                assert.equal(currentMaxFee, newMaxFee);
            });

            it("should cap max dispute fee at 10% (hard limit)", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                // Try to set max fee above hard limit (1500 = 15%)
                const excessiveFee = 1500n;

                const calldata = encodeRegistrySetMaxDisputeFeeBps(excessiveFee);
                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(agentRegistry.address, calldata, "Try excessive max dispute fee"),
                    networkHelpers
                );

                // Should be capped at 1000 (10%)
                const currentMaxFee = await agentRegistry.read.maxDisputeFeeBps();
                assert.equal(currentMaxFee, 1000n);
            });
        });

        describe("setMavMultiplier", function () {
            it("should update MAV multiplier via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, agent, networkHelpers } = fixture;

                // Get MAV before
                const mavBefore = await agentRegistry.read.getMaxArbitratableValue([agent.account.address]);

                const newMultiplier = 10n; // Reduce from 20x to 10x

                const calldata = encodeRegistrySetMavMultiplier(newMultiplier);
                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Reduce MAV multiplier to 10x"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                // Verify multiplier was updated
                const currentMultiplier = await agentRegistry.read.mavMultiplier();
                assert.equal(currentMultiplier, newMultiplier);

                // Verify MAV was affected (should be half since multiplier halved)
                const mavAfter = await agentRegistry.read.getMaxArbitratableValue([agent.account.address]);
                assert.equal(mavAfter, mavBefore / 2n);
            });
        });

        describe("setUnstakeCooldown", function () {
            it("should update unstake cooldown via governance", async function () {
                const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

                const newCooldown = TIME.ONE_DAY * 14n; // 14 days

                const calldata = encodeRegistrySetUnstakeCooldown(newCooldown);
                const proposal = createProposal(
                    agentRegistry.address,
                    calldata,
                    "Reduce unstake cooldown to 14 days"
                );

                await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

                const currentCooldown = await agentRegistry.read.unstakeCooldown();
                assert.equal(currentCooldown, newCooldown);
            });
        });
    });

    describe("transferOwnership via Governance", function () {
        it("should transfer ownership via governance proposal", async function () {
            const { agentRegistry, daoGovernor, daoTimelock, daoCreator, networkHelpers, viem } = fixture;
            const [, , , , , newOwner] = await viem.getWalletClients();

            // Verify current owner is timelock
            const oldOwner = await agentRegistry.read.owner();
            assert.equal(oldOwner.toLowerCase(), daoTimelock.address.toLowerCase());

            // Create and execute proposal
            const calldata = encodeTransferOwnership(newOwner.account.address);

            const proposal = createProposal(
                agentRegistry.address,
                calldata,
                "Transfer AgentRegistry ownership to new owner"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify ownership was transferred
            const currentOwner = await agentRegistry.read.owner();
            assert.equal(currentOwner.toLowerCase(), newOwner.account.address.toLowerCase());
        });
    });

    describe("Edge Cases", function () {
        it("should handle multiple parameter changes in sequence", async function () {
            const { agentRegistry, daoGovernor, daoCreator, networkHelpers } = fixture;

            // Change 1: Min stablecoin stake
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    agentRegistry.address,
                    encodeRegistrySetMinStablecoinStake(parseUnits("150", 18)),
                    "Change 1"
                ),
                networkHelpers
            );

            // Change 2: MAV multiplier
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    agentRegistry.address,
                    encodeRegistrySetMavMultiplier(15n),
                    "Change 2"
                ),
                networkHelpers
            );

            // Change 3: Unstake cooldown
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    agentRegistry.address,
                    encodeRegistrySetUnstakeCooldown(TIME.ONE_DAY * 21n),
                    "Change 3"
                ),
                networkHelpers
            );

            // Verify all changes applied
            assert.equal(await agentRegistry.read.minStablecoinStake(), parseUnits("150", 18));
            assert.equal(await agentRegistry.read.mavMultiplier(), 15n);
            assert.equal(await agentRegistry.read.unstakeCooldown(), TIME.ONE_DAY * 21n);
        });

        it("should allow partial slashing followed by another slash", async function () {
            const { agentRegistry, daoGovernor, daoCreator, agent, treasury, networkHelpers } = fixture;

            const agentInfoInitial = await agentRegistry.read.getAgentInfo([agent.account.address]);

            // First slash: 25%
            const firstSlash = agentInfoInitial.stablecoinStake / 4n;
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    agentRegistry.address,
                    encodeRegistrySlashStablecoin(agent.account.address, firstSlash, treasury.account.address),
                    "First slash"
                ),
                networkHelpers
            );

            // Second slash: 25% of original (50% of remaining)
            const secondSlash = agentInfoInitial.stablecoinStake / 4n;
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    agentRegistry.address,
                    encodeRegistrySlashStablecoin(agent.account.address, secondSlash, treasury.account.address),
                    "Second slash"
                ),
                networkHelpers
            );

            // Verify total slashed is 50%
            const agentInfoFinal = await agentRegistry.read.getAgentInfo([agent.account.address]);
            const totalSlashed = firstSlash + secondSlash;
            assert.equal(agentInfoFinal.stablecoinStake, agentInfoInitial.stablecoinStake - totalSlashed);
        });
    });

    describe("Slashing Validation", function () {
        it("should not allow slashing more than staked", async function () {
            const { agentRegistry, daoGovernor, daoCreator, agent, treasury, networkHelpers } = fixture;

            const agentInfo = await agentRegistry.read.getAgentInfo([agent.account.address]);
            const excessiveSlash = agentInfo.stablecoinStake + 1n;

            const calldata = encodeRegistrySlashStablecoin(
                agent.account.address,
                excessiveSlash,
                treasury.account.address
            );

            // This should revert during execution
            await assert.rejects(async () => {
                await proposeAndExecute(
                    daoGovernor,
                    daoCreator,
                    createProposal(agentRegistry.address, calldata, "Excessive slash"),
                    networkHelpers
                );
            });
        });
    });
});
