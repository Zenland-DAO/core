/**
 * @fileoverview FeeManager integration tests
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployProtocolFixture,
    USDC_DECIMALS,
    DAI_DECIMALS,
    FEES,
} from "../fixtures/index.js";

// Module-scoped fixture function for loadFixture (must be a named function reference)
let deployProtocolFixture: () => Promise<Awaited<ReturnType<typeof createDeployProtocolFixture>>>;

describe("FeeManager", function () {
    let fixture: Awaited<ReturnType<typeof createDeployProtocolFixture>>;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployProtocolFixture) {
            deployProtocolFixture = async () => createDeployProtocolFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployProtocolFixture);
    });

    describe("Token Whitelisting", function () {
        it("should have USDC whitelisted after deployment", async function () {
            const { feeManager, usdc } = fixture;
            const isValid = await feeManager.read.validateToken([usdc.address]);
            assert.equal(isValid, true);
        });

        it("should have DAI whitelisted after deployment", async function () {
            const { feeManager, dai } = fixture;
            const isValid = await feeManager.read.validateToken([dai.address]);
            assert.equal(isValid, true);
        });

        it("should return false for non-whitelisted tokens", async function () {
            const { feeManager } = fixture;
            const randomAddress = "0x1234567890123456789012345678901234567890";
            const isValid = await feeManager.read.validateToken([randomAddress]);
            assert.equal(isValid, false);
        });

        it("should allow owner to add new whitelisted token", async function () {
            const { feeManager, viem } = fixture;

            const newToken = await viem.deployContract("MockERC20", ["Test Token", "TEST", 18]);

            await feeManager.write.addWhitelistedToken([
                newToken.address,
                parseUnits("10", 18),
                100n, // 1%
                parseUnits("0.5", 18),
                parseUnits("50", 18),
            ]);

            const isValid = await feeManager.read.validateToken([newToken.address]);
            assert.equal(isValid, true);
        });

        it("should allow owner to remove whitelisted token", async function () {
            const { feeManager, usdc } = fixture;

            await feeManager.write.removeWhitelistedToken([usdc.address]);

            const isValid = await feeManager.read.validateToken([usdc.address]);
            assert.equal(isValid, false);
        });

        it("should revert when non-owner tries to add token", async function () {
            const { feeManager, viem, randomUser } = fixture;

            const newToken = await viem.deployContract("MockERC20", ["Test", "T", 18]);

            await assert.rejects(
                async () => {
                    await feeManager.write.addWhitelistedToken(
                        [newToken.address, parseUnits("10", 18), 100n, parseUnits("0.5", 18), parseUnits("50", 18)],
                        { account: randomUser.account }
                    );
                }
            );
        });
    });

    describe("Fee Calculation", function () {
        it("should calculate 1% fee for medium trade", async function () {
            const { feeManager, usdc } = fixture;
            const amount = parseUnits("100", USDC_DECIMALS); // $100

            const fee = await feeManager.read.calculateFee([usdc.address, amount]);

            // 1% of $100 = $1
            const expectedFee = parseUnits("1", USDC_DECIMALS);
            assert.equal(fee, expectedFee);
        });

        it("should apply minimum fee for small trades", async function () {
            const { feeManager, usdc } = fixture;
            const amount = parseUnits("25", USDC_DECIMALS); // $25

            const fee = await feeManager.read.calculateFee([usdc.address, amount]);

            // 1% of $25 = $0.25, but min fee is $0.50
            const expectedFee = FEES.MIN_FEE;
            assert.equal(fee, expectedFee);
        });

        it("should apply maximum fee for large trades", async function () {
            const { feeManager, usdc } = fixture;
            const amount = parseUnits("10000", USDC_DECIMALS); // $10,000

            const fee = await feeManager.read.calculateFee([usdc.address, amount]);

            // 1% of $10,000 = $100, but max fee is $50
            const expectedFee = FEES.MAX_FEE;
            assert.equal(fee, expectedFee);
        });

        it("should calculate fee correctly for 18-decimal tokens", async function () {
            const { feeManager, dai } = fixture;
            const amount = parseUnits("100", DAI_DECIMALS); // 100 DAI

            const fee = await feeManager.read.calculateFee([dai.address, amount]);

            // 1% of 100 DAI = 1 DAI
            const expectedFee = parseUnits("1", DAI_DECIMALS);
            assert.equal(fee, expectedFee);
        });

        it("should revert for non-whitelisted token", async function () {
            const { feeManager } = fixture;
            const amount = parseUnits("100", 18);
            const randomAddress = "0x1234567890123456789012345678901234567890";

            await assert.rejects(async () => {
                await feeManager.read.calculateFee([randomAddress, amount]);
            });
        });
    });

    describe("Token Minimum", function () {
        it("should return correct minimum for USDC", async function () {
            const { feeManager, usdc } = fixture;

            const minimum = await feeManager.read.getTokenMinimum([usdc.address]);

            assert.equal(minimum, parseUnits("10", USDC_DECIMALS));
        });

        it("should allow owner to update token minimum", async function () {
            const { feeManager, usdc } = fixture;
            const newMinimum = parseUnits("50", USDC_DECIMALS);

            await feeManager.write.updateTokenMinimum([usdc.address, newMinimum]);

            const minimum = await feeManager.read.getTokenMinimum([usdc.address]);
            assert.equal(minimum, newMinimum);
        });
    });

    describe("Fee Configuration", function () {
        it("should allow owner to update fee config", async function () {
            const { feeManager, usdc } = fixture;

            await feeManager.write.updateTokenFeeConfig([
                usdc.address,
                200n, // 2%
                parseUnits("1", USDC_DECIMALS), // $1 min
                parseUnits("100", USDC_DECIMALS), // $100 max
            ]);

            // Test new fee calculation - $100 at 2% = $2
            const amount = parseUnits("100", USDC_DECIMALS);
            const fee = await feeManager.read.calculateFee([usdc.address, amount]);
            assert.equal(fee, parseUnits("2", USDC_DECIMALS));
        });
    });

    describe("Treasury", function () {
        it("should return correct treasury address", async function () {
            const { feeManager, treasury } = fixture;

            const treasuryAddress = await feeManager.read.treasury();

            assert.equal(treasuryAddress.toLowerCase(), treasury.account.address.toLowerCase());
        });

        it("should allow owner to update treasury", async function () {
            const { feeManager, randomUser } = fixture;

            await feeManager.write.setTreasury([randomUser.account.address]);

            const newTreasury = await feeManager.read.treasury();
            assert.equal(newTreasury.toLowerCase(), randomUser.account.address.toLowerCase());
        });
    });

    describe("Whitelisted Tokens Enumeration", function () {
        it("should return all whitelisted tokens", async function () {
            const { feeManager, usdc, dai } = fixture;

            const tokens = await feeManager.read.getWhitelistedTokens();

            assert.equal(tokens.length, 2);
            assert.ok(tokens.map((t: string) => t.toLowerCase()).includes(usdc.address.toLowerCase()));
            assert.ok(tokens.map((t: string) => t.toLowerCase()).includes(dai.address.toLowerCase()));
        });
    });
});
