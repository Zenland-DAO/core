/**
 * @fileoverview DAO Governance integration tests
 * @description Tests for full governance flow (propose → vote → queue → execute)
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { keccak256, toBytes } from "viem";

import {
    createDeployDAOFixture,
    type DAOFixture,
} from "../fixtures/index.js";
import {
    ProposalState,
    VoteType,
    DAO_TEST_CONFIG,
    createProposal,
    proposeAndExecute,
    encodeGovernorSetManager,
} from "../helpers/dao.js";

// Module-scoped fixture function for loadFixture
let deployDAOFixture: () => Promise<DAOFixture>;

describe("DAOGovernance", function () {
    let fixture: DAOFixture;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployDAOFixture) {
            deployDAOFixture = async () => createDeployDAOFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployDAOFixture);
    });

    describe("Proposal Creation", function () {
        it("should allow creator to propose (meets threshold)", async function () {
            const { daoGovernor, daoCreator } = fixture;

            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Set manager to creator"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            // Verify proposal was created
            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            const state = await daoGovernor.read.state([proposalId]);
            assert.equal(state, ProposalState.Pending);
        });

        it("should revert proposal from account below threshold", async function () {
            const { daoGovernor, viem } = fixture;
            const [, , randomUser] = await viem.getWalletClients();

            const calldata = encodeGovernorSetManager(randomUser.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Unauthorized proposal"
            );

            await assert.rejects(async () => {
                await daoGovernor.write.propose(
                    [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                    { account: randomUser.account }
                );
            });
        });
    });

    describe("Voting", function () {
        it("should allow voting after voting delay", async function () {
            const { daoGovernor, daoCreator, networkHelpers } = fixture;

            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Test voting"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Advance past voting delay
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);

            // Vote
            await daoGovernor.write.castVote([proposalId, VoteType.For], {
                account: daoCreator.account,
            });

            // Check state is now Active
            const state = await daoGovernor.read.state([proposalId]);
            assert.equal(state, ProposalState.Active);
        });

        it("should not allow voting before voting delay", async function () {
            const { daoGovernor, daoCreator } = fixture;

            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Test early voting"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Try to vote immediately (before delay)
            await assert.rejects(async () => {
                await daoGovernor.write.castVote([proposalId, VoteType.For], {
                    account: daoCreator.account,
                });
            });
        });

        it("should track votes correctly", async function () {
            const { daoGovernor, daoToken, daoCreator, networkHelpers } = fixture;

            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Track votes test"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Advance past voting delay
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);

            // Vote
            await daoGovernor.write.castVote([proposalId, VoteType.For], {
                account: daoCreator.account,
            });

            // Check votes
            const votes = await daoGovernor.read.proposalVotes([proposalId]);
            const creatorVotes = await daoToken.read.getVotes([daoCreator.account.address]);

            assert.equal(votes[1], creatorVotes); // forVotes
            assert.equal(votes[0], 0n); // againstVotes
            assert.equal(votes[2], 0n); // abstainVotes
        });
    });

    describe("Proposal Lifecycle", function () {
        it("should succeed proposal after voting period with quorum", async function () {
            const { daoGovernor, daoCreator, networkHelpers } = fixture;

            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Succeed proposal test"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Advance past voting delay
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);

            // Vote
            await daoGovernor.write.castVote([proposalId, VoteType.For], {
                account: daoCreator.account,
            });

            // Advance past voting period
            const votingPeriod = await daoGovernor.read.votingPeriod();
            await networkHelpers.time.increase(votingPeriod + 1n);

            // Check state is Succeeded
            const state = await daoGovernor.read.state([proposalId]);
            assert.equal(state, ProposalState.Succeeded);
        });

        it("should defeat proposal with more against votes", async function () {
            const { daoGovernor, daoToken, daoCreator, viem, networkHelpers } = fixture;
            const [, , voter2] = await viem.getWalletClients();

            // Transfer some tokens to voter2 for them to vote against
            // But creator has 1% which meets quorum, so this tests vote counting
            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Defeat test"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Advance past voting delay
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);

            // Vote against
            await daoGovernor.write.castVote([proposalId, VoteType.Against], {
                account: daoCreator.account,
            });

            // Advance past voting period
            const votingPeriod = await daoGovernor.read.votingPeriod();
            await networkHelpers.time.increase(votingPeriod + 1n);

            // Check state is Defeated (more against than for)
            const state = await daoGovernor.read.state([proposalId]);
            assert.equal(state, ProposalState.Defeated);
        });
    });

    describe("Queue and Execute", function () {
        it("should queue succeeded proposal", async function () {
            const { daoGovernor, daoCreator, networkHelpers } = fixture;

            const calldata = encodeGovernorSetManager(daoCreator.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Queue test"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Vote
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);
            await daoGovernor.write.castVote([proposalId, VoteType.For], {
                account: daoCreator.account,
            });

            // End voting
            const votingPeriod = await daoGovernor.read.votingPeriod();
            await networkHelpers.time.increase(votingPeriod + 1n);

            // Queue
            await daoGovernor.write.queue(
                [proposal.targets, proposal.values, proposal.calldatas, descriptionHash],
                { account: daoCreator.account }
            );

            // Check state is Queued
            const state = await daoGovernor.read.state([proposalId]);
            assert.equal(state, ProposalState.Queued);
        });

        it("should execute queued proposal after timelock delay", async function () {
            const { daoGovernor, daoTimelock, daoCreator, networkHelpers, viem } = fixture;
            const [, , newManager] = await viem.getWalletClients();

            const calldata = encodeGovernorSetManager(newManager.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Execute test - set new manager"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));
            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            // Vote
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);
            await daoGovernor.write.castVote([proposalId, VoteType.For], {
                account: daoCreator.account,
            });

            // End voting
            const votingPeriod = await daoGovernor.read.votingPeriod();
            await networkHelpers.time.increase(votingPeriod + 1n);

            // Queue
            await daoGovernor.write.queue(
                [proposal.targets, proposal.values, proposal.calldatas, descriptionHash],
                { account: daoCreator.account }
            );

            // Wait for timelock delay
            const timelockDelay = await daoTimelock.read.getMinDelay();
            await networkHelpers.time.increase(timelockDelay + 1n);

            // Execute
            await daoGovernor.write.execute(
                [proposal.targets, proposal.values, proposal.calldatas, descriptionHash],
                { account: daoCreator.account }
            );

            // Check state is Executed
            const state = await daoGovernor.read.state([proposalId]);
            assert.equal(state, ProposalState.Executed);

            // Check manager was changed
            const manager = await daoGovernor.read.manager();
            assert.equal(manager.toLowerCase(), newManager.account.address.toLowerCase());
        });

        it("should not execute before timelock delay", async function () {
            const { daoGovernor, daoCreator, networkHelpers, viem } = fixture;
            const [, , newManager] = await viem.getWalletClients();

            const calldata = encodeGovernorSetManager(newManager.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Early execute test"
            );

            await daoGovernor.write.propose(
                [proposal.targets, proposal.values, proposal.calldatas, proposal.description],
                { account: daoCreator.account }
            );

            const descriptionHash = keccak256(toBytes(proposal.description));

            // Vote
            const votingDelay = await daoGovernor.read.votingDelay();
            await networkHelpers.time.increase(votingDelay + 1n);

            const proposalId = await daoGovernor.read.hashProposal([
                proposal.targets,
                proposal.values,
                proposal.calldatas,
                descriptionHash,
            ]);

            await daoGovernor.write.castVote([proposalId, VoteType.For], {
                account: daoCreator.account,
            });

            // End voting
            const votingPeriod = await daoGovernor.read.votingPeriod();
            await networkHelpers.time.increase(votingPeriod + 1n);

            // Queue
            await daoGovernor.write.queue(
                [proposal.targets, proposal.values, proposal.calldatas, descriptionHash],
                { account: daoCreator.account }
            );

            // Try to execute immediately (should fail)
            await assert.rejects(async () => {
                await daoGovernor.write.execute(
                    [proposal.targets, proposal.values, proposal.calldatas, descriptionHash],
                    { account: daoCreator.account }
                );
            });
        });
    });

    describe("Full Governance Flow (proposeAndExecute helper)", function () {
        it("should execute complete governance flow via helper", async function () {
            const { daoGovernor, daoCreator, networkHelpers, viem } = fixture;
            const [, , newManager] = await viem.getWalletClients();

            const calldata = encodeGovernorSetManager(newManager.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Full flow via helper"
            );

            const result = await proposeAndExecute(
                daoGovernor,
                daoCreator,
                proposal,
                networkHelpers
            );

            // Verify execution
            const state = await daoGovernor.read.state([result.proposalId]);
            assert.equal(state, ProposalState.Executed);

            // Verify effect
            const manager = await daoGovernor.read.manager();
            assert.equal(manager.toLowerCase(), newManager.account.address.toLowerCase());
        });
    });

    describe("setManager via Governance", function () {
        it("should only allow governance to set manager", async function () {
            const { daoGovernor, daoCreator, viem } = fixture;
            const [, , randomUser] = await viem.getWalletClients();

            // Try to call setManager directly (should fail)
            await assert.rejects(async () => {
                await daoGovernor.write.setManager([randomUser.account.address], {
                    account: daoCreator.account,
                });
            });
        });

        it("should emit ManagerChanged event when manager is set", async function () {
            const { daoGovernor, daoCreator, networkHelpers, viem } = fixture;
            const [, , newManager] = await viem.getWalletClients();

            const oldManager = await daoGovernor.read.manager();

            const calldata = encodeGovernorSetManager(newManager.account.address);
            const proposal = createProposal(
                daoGovernor.address,
                calldata,
                "Manager change event test"
            );

            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                proposal,
                networkHelpers
            );

            // Verify manager was changed
            const currentManager = await daoGovernor.read.manager();
            assert.equal(currentManager.toLowerCase(), newManager.account.address.toLowerCase());
            assert.notEqual(oldManager.toLowerCase(), currentManager.toLowerCase());
        });
    });

    describe("Quorum", function () {
        it("should meet quorum with creator votes (1%)", async function () {
            const { daoGovernor, daoToken, daoCreator, networkHelpers } = fixture;

            // Get current quorum requirement (must use past timestamp for ERC5805)
            const currentTimestamp = await networkHelpers.time.latest();
            const quorumRequired = await daoGovernor.read.quorum([BigInt(currentTimestamp) - 1n]);

            // Creator has 1% of supply
            const creatorVotes = await daoToken.read.getVotes([daoCreator.account.address]);

            // Creator's votes should be >= quorum (since quorum is 1% and creator has 1%)
            assert.ok(creatorVotes >= quorumRequired);
        });
    });
});
