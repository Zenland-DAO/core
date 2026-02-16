/**
 * @fileoverview DAO → FeeManager governance tests
 * @description Tests for DAO controlling FeeManager via governance proposals
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployProtocolWithDAOFixture,
    type ProtocolWithDAOFixture,
    USDC_DECIMALS,
    DAI_DECIMALS,
} from "../fixtures/index.js";
import {
    ProposalState,
    createProposal,
    proposeAndExecute,
    encodeFeeManagerAddToken,
    encodeFeeManagerRemoveToken,
    encodeFeeManagerUpdateMinimum,
    encodeFeeManagerUpdateFeeConfig,
    encodeFeeManagerSetTreasury,
    encodeTransferOwnership,
} from "../helpers/dao.js";

// Module-scoped fixture function for loadFixture
let deployProtocolWithDAOFixture: () => Promise<ProtocolWithDAOFixture>;

describe("DAO → FeeManager Governance", function () {
    let fixture: ProtocolWithDAOFixture;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployProtocolWithDAOFixture) {
            deployProtocolWithDAOFixture = async () => createDeployProtocolWithDAOFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployProtocolWithDAOFixture);
    });

    describe("Ownership Verification", function () {
        it("should have DAO Timelock as FeeManager owner", async function () {
            const { feeManager, daoTimelock } = fixture;

            const owner = await feeManager.read.owner();
            assert.equal(owner.toLowerCase(), daoTimelock.address.toLowerCase());
        });

        it("should reject direct owner calls from non-timelock", async function () {
            const { feeManager, daoCreator, viem } = fixture;

            const newToken = await viem.deployContract("MockERC20", ["Test", "TST", 18]);

            await assert.rejects(async () => {
                await feeManager.write.addWhitelistedToken(
                    [newToken.address, parseUnits("10", 18), 100n, parseUnits("0.5", 18), parseUnits("50", 18)],
                    { account: daoCreator.account }
                );
            });
        });
    });

    describe("addWhitelistedToken via Governance", function () {
        it("should add new token via governance proposal", async function () {
            const { feeManager, daoGovernor, daoCreator, networkHelpers, viem } = fixture;

            // Deploy new token
            const newToken = await viem.deployContract("MockERC20", [
                "Test Token",
                "TEST",
                18,
            ]);

            // Verify not whitelisted
            const isValidBefore = await feeManager.read.validateToken([newToken.address]);
            assert.equal(isValidBefore, false);

            // Create and execute proposal
            const calldata = encodeFeeManagerAddToken(
                newToken.address,
                parseUnits("100", 18), // $100 minimum
                100n,                   // 1% fee
                parseUnits("1", 18),   // $1 min fee
                parseUnits("100", 18)  // $100 max fee
            );

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Add TEST token to whitelist"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify token is now whitelisted
            const isValidAfter = await feeManager.read.validateToken([newToken.address]);
            assert.equal(isValidAfter, true);

            // Verify config is correct
            const config = await feeManager.read.getTokenConfig([newToken.address]);
            assert.equal(config.isWhitelisted, true);
            assert.equal(config.minimum, parseUnits("100", 18));
            assert.equal(config.feeBps, 100n);
        });
    });

    describe("removeWhitelistedToken via Governance", function () {
        it("should remove token via governance proposal", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, networkHelpers } = fixture;

            // Verify USDC is whitelisted
            const isValidBefore = await feeManager.read.validateToken([usdc.address]);
            assert.equal(isValidBefore, true);

            // Create and execute proposal
            const calldata = encodeFeeManagerRemoveToken(usdc.address);

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Remove USDC from whitelist"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify USDC is no longer whitelisted
            const isValidAfter = await feeManager.read.validateToken([usdc.address]);
            assert.equal(isValidAfter, false);
        });
    });

    describe("updateTokenMinimum via Governance", function () {
        it("should update token minimum via governance proposal", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, networkHelpers } = fixture;

            const oldMinimum = await feeManager.read.getTokenMinimum([usdc.address]);
            const newMinimum = parseUnits("50", USDC_DECIMALS); // $50 minimum

            // Create and execute proposal
            const calldata = encodeFeeManagerUpdateMinimum(usdc.address, newMinimum);

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Update USDC minimum to $50"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify minimum was updated
            const currentMinimum = await feeManager.read.getTokenMinimum([usdc.address]);
            assert.equal(currentMinimum, newMinimum);
            assert.notEqual(currentMinimum, oldMinimum);
        });
    });

    describe("updateTokenFeeConfig via Governance", function () {
        it("should update fee config via governance proposal", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, networkHelpers } = fixture;

            const newFeeBps = 200n; // 2%
            const newMinFee = parseUnits("1", USDC_DECIMALS); // $1
            const newMaxFee = parseUnits("100", USDC_DECIMALS); // $100

            // Create and execute proposal
            const calldata = encodeFeeManagerUpdateFeeConfig(
                usdc.address,
                newFeeBps,
                newMinFee,
                newMaxFee
            );

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Update USDC fee config: 2% with $1-$100 bounds"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify fee config was updated
            const config = await feeManager.read.getTokenConfig([usdc.address]);
            assert.equal(config.feeBps, newFeeBps);
            assert.equal(config.minFee, newMinFee);
            assert.equal(config.maxFee, newMaxFee);

            // Verify fee calculation reflects new config
            const testAmount = parseUnits("100", USDC_DECIMALS); // $100
            const fee = await feeManager.read.calculateFee([usdc.address, testAmount]);
            const expectedFee = parseUnits("2", USDC_DECIMALS); // 2% of $100 = $2
            assert.equal(fee, expectedFee);
        });

        it("should apply min fee bound after config update", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, networkHelpers } = fixture;

            const newMinFee = parseUnits("5", USDC_DECIMALS); // $5 min fee

            const calldata = encodeFeeManagerUpdateFeeConfig(
                usdc.address,
                100n, // 1%
                newMinFee,
                parseUnits("100", USDC_DECIMALS)
            );

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Update USDC min fee to $5"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Small trade: 1% of $100 = $1, but min is $5
            const smallAmount = parseUnits("100", USDC_DECIMALS);
            const fee = await feeManager.read.calculateFee([usdc.address, smallAmount]);
            assert.equal(fee, newMinFee);
        });

        it("should apply max fee bound after config update", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, networkHelpers } = fixture;

            const newMaxFee = parseUnits("10", USDC_DECIMALS); // $10 max fee

            const calldata = encodeFeeManagerUpdateFeeConfig(
                usdc.address,
                100n, // 1%
                parseUnits("0.5", USDC_DECIMALS),
                newMaxFee
            );

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Update USDC max fee to $10"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Large trade: 1% of $10000 = $100, but max is $10
            const largeAmount = parseUnits("10000", USDC_DECIMALS);
            const fee = await feeManager.read.calculateFee([usdc.address, largeAmount]);
            assert.equal(fee, newMaxFee);
        });
    });

    describe("setTreasury via Governance", function () {
        it("should update treasury via governance proposal", async function () {
            const { feeManager, daoGovernor, daoCreator, networkHelpers, viem } = fixture;
            const [, , , , newTreasury] = await viem.getWalletClients();

            const oldTreasury = await feeManager.read.treasury();

            // Create and execute proposal
            const calldata = encodeFeeManagerSetTreasury(newTreasury.account.address);

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Change treasury to new address"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify treasury was updated
            const currentTreasury = await feeManager.read.treasury();
            assert.equal(currentTreasury.toLowerCase(), newTreasury.account.address.toLowerCase());
            assert.notEqual(currentTreasury.toLowerCase(), oldTreasury.toLowerCase());
        });
    });

    describe("transferOwnership via Governance", function () {
        it("should transfer ownership via governance proposal", async function () {
            const { feeManager, daoGovernor, daoTimelock, daoCreator, networkHelpers, viem } = fixture;
            const [, , , , newOwner] = await viem.getWalletClients();

            // Verify current owner is timelock
            const oldOwner = await feeManager.read.owner();
            assert.equal(oldOwner.toLowerCase(), daoTimelock.address.toLowerCase());

            // Create and execute proposal
            const calldata = encodeTransferOwnership(newOwner.account.address);

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Transfer FeeManager ownership to new owner"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Verify ownership was transferred
            const currentOwner = await feeManager.read.owner();
            assert.equal(currentOwner.toLowerCase(), newOwner.account.address.toLowerCase());
        });
    });

    describe("Edge Cases", function () {
        it("should handle fee config change mid-escrow creation flow", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, escrowFactory, buyer, seller, networkHelpers } = fixture;

            // Quote an escrow with current fees
            const userSalt = `0x${"ab".repeat(32)}` as `0x${string}`;
            const amount = parseUnits("1000", USDC_DECIMALS);

            const quoteBefore = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            // Change fees via governance
            const newFeeBps = 200n; // 2%
            const calldata = encodeFeeManagerUpdateFeeConfig(
                usdc.address,
                newFeeBps,
                parseUnits("1", USDC_DECIMALS),
                parseUnits("100", USDC_DECIMALS)
            );

            const proposal = createProposal(
                feeManager.address,
                calldata,
                "Double USDC fees"
            );

            await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);

            // Quote again - fee should be different
            const quoteAfter = await escrowFactory.read.quoteCreateEscrow([
                userSalt,
                buyer.account.address,
                usdc.address,
                amount,
                1n,
            ]);

            // 1% of 1000 = 10, but capped at old max 50 → 10
            // 2% of 1000 = 20
            assert.ok(quoteAfter.creationFee > quoteBefore.creationFee);
        });

        it("should allow multiple fee config changes in sequence", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, networkHelpers } = fixture;

            // First change: 2%
            const calldata1 = encodeFeeManagerUpdateFeeConfig(
                usdc.address,
                200n,
                parseUnits("1", USDC_DECIMALS),
                parseUnits("100", USDC_DECIMALS)
            );
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(feeManager.address, calldata1, "Change 1"),
                networkHelpers
            );

            // Second change: 3%
            const calldata2 = encodeFeeManagerUpdateFeeConfig(
                usdc.address,
                300n,
                parseUnits("2", USDC_DECIMALS),
                parseUnits("150", USDC_DECIMALS)
            );
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(feeManager.address, calldata2, "Change 2"),
                networkHelpers
            );

            // Verify final config
            const config = await feeManager.read.getTokenConfig([usdc.address]);
            assert.equal(config.feeBps, 300n);
            assert.equal(config.minFee, parseUnits("2", USDC_DECIMALS));
            assert.equal(config.maxFee, parseUnits("150", USDC_DECIMALS));
        });
    });

    describe("Whitelist Enumeration", function () {
        it("should update whitelist enumeration after add/remove via governance", async function () {
            const { feeManager, daoGovernor, daoCreator, usdc, dai, networkHelpers, viem } = fixture;

            // Initial: USDC and DAI whitelisted
            const tokensBefore = await feeManager.read.getWhitelistedTokens();
            assert.equal(tokensBefore.length, 2);

            // Add new token
            const newToken = await viem.deployContract("MockERC20", ["Test", "TST", 18]);
            const addCalldata = encodeFeeManagerAddToken(
                newToken.address,
                parseUnits("10", 18),
                100n,
                parseUnits("0.5", 18),
                parseUnits("50", 18)
            );
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(feeManager.address, addCalldata, "Add TEST"),
                networkHelpers
            );

            const tokensAfterAdd = await feeManager.read.getWhitelistedTokens();
            assert.equal(tokensAfterAdd.length, 3);

            // Remove USDC
            const removeCalldata = encodeFeeManagerRemoveToken(usdc.address);
            await proposeAndExecute(
                daoGovernor,
                daoCreator,
                createProposal(feeManager.address, removeCalldata, "Remove USDC"),
                networkHelpers
            );

            const tokensAfterRemove = await feeManager.read.getWhitelistedTokens();
            assert.equal(tokensAfterRemove.length, 2);

            // Verify USDC is no longer in the list
            const usdcInList = tokensAfterRemove.some(
                (t: string) => t.toLowerCase() === usdc.address.toLowerCase()
            );
            assert.equal(usdcInList, false);
        });
    });
});
