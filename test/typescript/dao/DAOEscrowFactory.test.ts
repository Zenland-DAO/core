/**
 * @fileoverview DAO → EscrowFactory governance tests
 * @description Tests for DAO controlling EscrowFactory via governance proposals (including UUPS upgrade)
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployProtocolWithDAOFixture,
    type ProtocolWithDAOFixture,
    TIME,
} from "../fixtures/index.js";
import {
    createProposal,
    proposeAndExecute,
    encodeFactoryRegisterImplementation,
    encodeFactorySetDefaultVersion,
    encodeFactorySetAgentResponseTime,
    encodeFactorySetSellerAcceptTime,
    encodeFactoryUpgrade,
    encodeTransferOwnership,
} from "../helpers/dao.js";

// Module-scoped fixture function for loadFixture
let deployProtocolWithDAOFixture: () => Promise<ProtocolWithDAOFixture>;

describe("DAO → EscrowFactory Governance", function () {
    let fixture: ProtocolWithDAOFixture;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployProtocolWithDAOFixture) {
            deployProtocolWithDAOFixture = async () => createDeployProtocolWithDAOFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployProtocolWithDAOFixture);
    });

    describe("Ownership Verification", function () {
        it("should have DAO Timelock as EscrowFactory owner", async function () {
            const { escrowFactory, daoTimelock } = fixture;

            const owner = await escrowFactory.read.owner();
            assert.equal(owner.toLowerCase(), daoTimelock.address.toLowerCase());
        });

        it("should reject direct owner calls from non-timelock", async function () {
            const { escrowFactory, daoCreator, viem } = fixture;

            const newImpl = await viem.deployContract("EscrowImplementation");

            await assert.rejects(async () => {
                await escrowFactory.write.registerImplementation(
                    [2n, newImpl.address],
                    { account: daoCreator.account }
                );
            });
        });
    });

    describe("registerImplementation via Governance", function () {
        it("should register new implementation version via governance", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers, viem } = fixture;

            // Deploy new implementation
            const newImpl = await viem.deployContract("EscrowImplementation");

            // Verify v2 is not registered
            const implBefore = await escrowFactory.read.escrowImplementations([2n]);
            assert.equal(implBefore, "0x0000000000000000000000000000000000000000");

            // Create and execute proposal
            const calldata = encodeFactoryRegisterImplementation(2n, newImpl.address);

            const proposal = createProposal(
                escrowFactory.address,
                calldata,
                "Register EscrowImplementation v2"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify v2 is now registered
            const implAfter = await escrowFactory.read.escrowImplementations([2n]);
            assert.equal(implAfter.toLowerCase(), newImpl.address.toLowerCase());

            // Verify latest version updated
            const latestVersion = await escrowFactory.read.latestVersion();
            assert.equal(latestVersion, 2n);
        });
    });

    describe("setDefaultVersion via Governance", function () {
        it("should set default version via governance", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers, viem } = fixture;

            // First register v2
            const newImpl = await viem.deployContract("EscrowImplementation");
            const registerCalldata = encodeFactoryRegisterImplementation(2n, newImpl.address);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, registerCalldata, "Register v2"),
                networkHelpers
            );

            // Verify default is still v1
            const defaultBefore = await escrowFactory.read.defaultVersion();
            assert.equal(defaultBefore, 1n);

            // Set default to v2
            const calldata = encodeFactorySetDefaultVersion(2n);
            const proposal = createProposal(
                escrowFactory.address,
                calldata,
                "Set default version to v2"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify default is now v2
            const defaultAfter = await escrowFactory.read.defaultVersion();
            assert.equal(defaultAfter, 2n);
        });
    });

    describe("setAgentResponseTime via Governance", function () {
        it("should update agent response time via governance", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers } = fixture;

            const oldResponseTime = await escrowFactory.read.agentResponseTime();
            const newResponseTime = TIME.ONE_DAY * 14n; // 14 days

            // Create and execute proposal
            const calldata = encodeFactorySetAgentResponseTime(newResponseTime);

            const proposal = createProposal(
                escrowFactory.address,
                calldata,
                "Update agent response time to 14 days"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify response time was updated
            const currentResponseTime = await escrowFactory.read.agentResponseTime();
            assert.equal(currentResponseTime, newResponseTime);
            assert.notEqual(currentResponseTime, oldResponseTime);
        });
    });

    describe("setSellerAcceptTime via Governance", function () {
        it("should update seller accept time via governance", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers } = fixture;

            const oldAcceptTime = await escrowFactory.read.sellerAcceptTime();
            const newAcceptTime = TIME.ONE_DAY * 3n; // 3 days

            // Create and execute proposal
            const calldata = encodeFactorySetSellerAcceptTime(newAcceptTime);

            const proposal = createProposal(
                escrowFactory.address,
                calldata,
                "Update seller accept time to 3 days"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify accept time was updated
            const currentAcceptTime = await escrowFactory.read.sellerAcceptTime();
            assert.equal(currentAcceptTime, newAcceptTime);
            assert.notEqual(currentAcceptTime, oldAcceptTime);
        });
    });

    describe("UUPS Upgrade via Governance", function () {
        it("should upgrade factory implementation via governance", async function () {
            const { escrowFactory, escrowFactoryImpl, daoGovernor, daoCreator, networkHelpers, viem } = fixture;

            // Deploy new factory implementation (same contract, but different deployment)
            const newFactoryImpl = await viem.deployContract("EscrowFactory");

            // Create and execute upgrade proposal
            const calldata = encodeFactoryUpgrade(newFactoryImpl.address);

            const proposal = createProposal(
                escrowFactory.address,
                calldata,
                "Upgrade EscrowFactory to new implementation"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify factory still works after upgrade
            const defaultVersion = await escrowFactory.read.defaultVersion();
            assert.equal(defaultVersion, 1n);

            // Verify owner is still timelock
            const owner = await escrowFactory.read.owner();
            assert.equal(owner.toLowerCase(), fixture.daoTimelock.address.toLowerCase());
        });

        it("should preserve state after UUPS upgrade", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers, viem } = fixture;

            // Store state before upgrade
            const defaultVersionBefore = await escrowFactory.read.defaultVersion();
            const latestVersionBefore = await escrowFactory.read.latestVersion();
            const agentResponseTimeBefore = await escrowFactory.read.agentResponseTime();
            const sellerAcceptTimeBefore = await escrowFactory.read.sellerAcceptTime();
            const v1ImplBefore = await escrowFactory.read.escrowImplementations([1n]);

            // Deploy and upgrade to new implementation
            const newFactoryImpl = await viem.deployContract("EscrowFactory");
            const calldata = encodeFactoryUpgrade(newFactoryImpl.address);

            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, calldata, "Upgrade factory"),
                networkHelpers
            );

            // Verify state is preserved
            assert.equal(await escrowFactory.read.defaultVersion(), defaultVersionBefore);
            assert.equal(await escrowFactory.read.latestVersion(), latestVersionBefore);
            assert.equal(await escrowFactory.read.agentResponseTime(), agentResponseTimeBefore);
            assert.equal(await escrowFactory.read.sellerAcceptTime(), sellerAcceptTimeBefore);
            assert.equal(
                (await escrowFactory.read.escrowImplementations([1n])).toLowerCase(),
                v1ImplBefore.toLowerCase()
            );
        });

        it("should reject upgrade from non-owner", async function () {
            const { escrowFactory, daoCreator, viem } = fixture;

            const newFactoryImpl = await viem.deployContract("EscrowFactory");

            await assert.rejects(async () => {
                await escrowFactory.write.upgradeToAndCall(
                    [newFactoryImpl.address, "0x"],
                    { account: daoCreator.account }
                );
            });
        });
    });

    describe("transferOwnership via Governance", function () {
        it("should transfer ownership via governance proposal", async function () {
            const { escrowFactory, daoGovernor, daoTimelock, daoCreator, networkHelpers, viem } = fixture;
            const [, , , , newOwner] = await viem.getWalletClients();

            // Verify current owner is timelock
            const oldOwner = await escrowFactory.read.owner();
            assert.equal(oldOwner.toLowerCase(), daoTimelock.address.toLowerCase());

            // Create and execute proposal
            const calldata = encodeTransferOwnership(newOwner.account.address);

            const proposal = createProposal(
                escrowFactory.address,
                calldata,
                "Transfer EscrowFactory ownership to new owner"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify ownership was transferred
            const currentOwner = await escrowFactory.read.owner();
            assert.equal(currentOwner.toLowerCase(), newOwner.account.address.toLowerCase());
        });
    });

    describe("Configuration Effects on New Escrows", function () {
        it("should apply new seller accept time to new escrows", async function () {
            const { escrowFactory, feeManager, daoGovernor, daoCreator, usdc, buyer, seller, agent, networkHelpers, viem } = fixture;

            // First register an agent
            const { mockDaoToken, agentRegistry } = fixture;
            const stablecoinStake = parseUnits("1000", 6);
            const daoTokenStake = parseUnits("1000", 18);

            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await mockDaoToken.write.mint([agent.account.address, daoTokenStake]);
            await usdc.write.approve([agentRegistry.address, stablecoinStake], { account: agent.account });
            await mockDaoToken.write.approve([agentRegistry.address, daoTokenStake], { account: agent.account });

            await agentRegistry.write.registerAgent(
                [usdc.address, stablecoinStake, daoTokenStake, 200n, 300n, "Test Agent", "telegram:@test"],
                { account: agent.account }
            );

            // Change seller accept time to 3 days via governance
            const newAcceptTime = TIME.ONE_DAY * 3n;
            const calldata = encodeFactorySetSellerAcceptTime(newAcceptTime);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, calldata, "Set 3 day accept"),
                networkHelpers
            );

            // Create an escrow
            const userSalt = `0x${"cd".repeat(32)}` as `0x${string}`;
            const amount = parseUnits("100", 6);
            const termsHash = `0x${"ef".repeat(32)}` as `0x${string}`;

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

            await escrowFactory.write.createEscrow(
                [{
                    userSalt,
                    seller: seller.account.address,
                    agent: agent.account.address,
                    token: usdc.address,
                    amount,
                    buyerProtectionTime: TIME.SEVEN_DAYS,
                    termsHash,
                    version: 1n,
                    expectedEscrow: quote.predictedEscrow,
                }],
                { account: buyer.account }
            );

            // Verify escrow has the new seller accept time
            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            const snapshotTime = await escrow.read.sellerAcceptTimeSnapshot();
            assert.equal(snapshotTime, newAcceptTime);
        });
    });

    describe("Version Management via Governance", function () {
        it("should allow gradual rollout of new escrow version", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers, viem } = fixture;

            // Deploy v2 implementation
            const v2Impl = await viem.deployContract("EscrowImplementation");

            // Register v2 (but don't set as default yet)
            const registerCalldata = encodeFactoryRegisterImplementation(2n, v2Impl.address);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, registerCalldata, "Register v2"),
                networkHelpers
            );

            // Verify default is still v1
            assert.equal(await escrowFactory.read.defaultVersion(), 1n);

            // Verify v2 is available for explicit use
            const v2Address = await escrowFactory.read.escrowImplementations([2n]);
            assert.equal(v2Address.toLowerCase(), v2Impl.address.toLowerCase());

            // After testing in production, set v2 as default
            const setDefaultCalldata = encodeFactorySetDefaultVersion(2n);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, setDefaultCalldata, "Set default to v2"),
                networkHelpers
            );

            // Verify default is now v2
            assert.equal(await escrowFactory.read.defaultVersion(), 2n);
        });

        it("should create escrow with default version when version=0 is specified", async function () {
            const { escrowFactory, daoGovernor, daoCreator, usdc, buyer, seller, agent, networkHelpers, viem } = fixture;

            // Register an agent first
            const { mockDaoToken, agentRegistry } = fixture;
            const stablecoinStake = parseUnits("1000", 6);
            const daoTokenStake = parseUnits("1000", 18);

            await usdc.write.mint([agent.account.address, stablecoinStake]);
            await mockDaoToken.write.mint([agent.account.address, daoTokenStake]);
            await usdc.write.approve([agentRegistry.address, stablecoinStake], { account: agent.account });
            await mockDaoToken.write.approve([agentRegistry.address, daoTokenStake], { account: agent.account });

            await agentRegistry.write.registerAgent(
                [usdc.address, stablecoinStake, daoTokenStake, 200n, 300n, "Test Agent", "telegram:@test"],
                { account: agent.account }
            );

            // Step 1: Deploy and register v2 implementation via governance
            const v2Impl = await viem.deployContract("EscrowImplementation");
            const registerCalldata = encodeFactoryRegisterImplementation(2n, v2Impl.address);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, registerCalldata, "Register v2"),
                networkHelpers
            );

            // Step 2: Set v2 as default version via governance
            const setDefaultCalldata = encodeFactorySetDefaultVersion(2n);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(escrowFactory.address, setDefaultCalldata, "Set default to v2"),
                networkHelpers
            );

            // Verify default version is now v2
            assert.equal(await escrowFactory.read.defaultVersion(), 2n);

            // Step 3: Create escrow with version=0 (should use default v2)
            const userSalt = `0x${"ab".repeat(32)}` as `0x${string}`;
            const amount = parseUnits("100", 6);
            const termsHash = `0x${"cd".repeat(32)}` as `0x${string}`;

            // Quote with version=0 should resolve to default (v2)
            const quote = await escrowFactory.read.quoteCreateEscrowWithAgent([
                userSalt,
                buyer.account.address,
                agent.account.address,
                usdc.address,
                amount,
                0n, // version=0 means use default
            ]);

            // Verify quote resolved to v2
            assert.equal(quote.versionUsed, 2n);

            const totalAmount = amount + quote.creationFee + quote.assignmentFee;
            await usdc.write.mint([buyer.account.address, totalAmount]);
            await usdc.write.approve([escrowFactory.address, totalAmount], { account: buyer.account });

            // Create escrow with version=0
            const publicClient = await viem.getPublicClient();
            const hash = await escrowFactory.write.createEscrow(
                [{
                    userSalt,
                    seller: seller.account.address,
                    agent: agent.account.address,
                    token: usdc.address,
                    amount,
                    buyerProtectionTime: TIME.SEVEN_DAYS,
                    termsHash,
                    version: 0n, // Use default version
                    expectedEscrow: quote.predictedEscrow,
                }],
                { account: buyer.account }
            );

            // Get transaction receipt to check events
            const receipt = await publicClient.waitForTransactionReceipt({ hash });

            // Step 4: Verify EscrowCreated event shows version=2
            const escrowCreatedEvent = receipt.logs.find(log => {
                try {
                    // The EscrowCreated event topic
                    // event EscrowCreated(address indexed escrow, address indexed buyer, address indexed seller, address agent, address token, uint256 amount, uint256 creationFee, uint256 version)
                    const eventSignature = "0x" + Buffer.from(
                        "EscrowCreated(address,address,address,address,address,uint256,uint256,uint256)"
                    ).toString("hex").slice(0, 64);
                    return log.topics[0] !== undefined;
                } catch {
                    return false;
                }
            });

            // Parse the event from logs
            const escrowFactoryAbi = escrowFactory.abi;
            const { parseEventLogs } = await import("viem");
            const events = parseEventLogs({
                abi: escrowFactoryAbi,
                logs: receipt.logs,
                eventName: "EscrowCreated",
            });

            assert.equal(events.length, 1);
            assert.equal(events[0].args.version, 2n, "Escrow should be created with version 2");
            assert.equal(events[0].args.escrow.toLowerCase(), quote.predictedEscrow.toLowerCase());

            // Verify escrow was created and is functional
            const isEscrow = await escrowFactory.read.isEscrow([quote.predictedEscrow]);
            assert.equal(isEscrow, true);

            // Verify the escrow clone uses the v2 implementation
            const escrow = await viem.getContractAt("EscrowImplementation", quote.predictedEscrow);
            assert.equal(await escrow.read.state(), 0); // PENDING state
            assert.equal((await escrow.read.buyer()).toLowerCase(), buyer.account.address.toLowerCase());
        });
    });

    describe("Edge Cases", function () {
        it("should handle multiple configuration changes in sequence", async function () {
            const { escrowFactory, daoGovernor, daoCreator, networkHelpers } = fixture;

            // Change 1: Agent response time
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    escrowFactory.address,
                    encodeFactorySetAgentResponseTime(TIME.ONE_DAY * 10n),
                    "Change 1"
                ),
                networkHelpers
            );

            // Change 2: Seller accept time
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(
                    escrowFactory.address,
                    encodeFactorySetSellerAcceptTime(TIME.ONE_DAY * 5n),
                    "Change 2"
                ),
                networkHelpers
            );

            // Verify both changes applied
            assert.equal(await escrowFactory.read.agentResponseTime(), TIME.ONE_DAY * 10n);
            assert.equal(await escrowFactory.read.sellerAcceptTime(), TIME.ONE_DAY * 5n);
        });
    });
});
