/**
 * @fileoverview DAOFactory integration tests
 * @description Tests for DAO deployment via DAOFactory
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseUnits } from "viem";

import {
    createDeployDAOFixture,
    type DAOFixture,
} from "../fixtures/index.js";
import { DAO_TEST_CONFIG } from "../helpers/dao.js";

// Module-scoped fixture function for loadFixture
let deployDAOFixture: () => Promise<DAOFixture>;

describe("DAOFactory", function () {
    let fixture: DAOFixture;

    beforeEach(async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        if (!deployDAOFixture) {
            deployDAOFixture = async () => createDeployDAOFixture(viem, networkHelpers);
        }
        fixture = await networkHelpers.loadFixture(deployDAOFixture);
    });

    describe("Implementation Contracts", function () {
        it("should store correct token implementation address", async function () {
            const { daoFactory, daoTokenImpl } = fixture;
            
            const storedImpl = await daoFactory.read.tokenImplementation();
            assert.equal(storedImpl.toLowerCase(), daoTokenImpl.address.toLowerCase());
        });

        it("should store correct governor implementation address", async function () {
            const { daoFactory, daoGovernorImpl } = fixture;
            
            const storedImpl = await daoFactory.read.governorImplementation();
            assert.equal(storedImpl.toLowerCase(), daoGovernorImpl.address.toLowerCase());
        });

        it("should store correct timelock implementation address", async function () {
            const { daoFactory, daoTimelockImpl } = fixture;
            
            const storedImpl = await daoFactory.read.timelockImplementation();
            assert.equal(storedImpl.toLowerCase(), daoTimelockImpl.address.toLowerCase());
        });
    });

    describe("DAO Creation", function () {
        it("should create a DAO with correct token configuration", async function () {
            const { daoToken, daoCreator } = fixture;

            // Check token name and symbol
            const name = await daoToken.read.name();
            const symbol = await daoToken.read.symbol();
            
            assert.equal(name, "Zenland Governance Token");
            assert.equal(symbol, "ZEN");
        });

        it("should distribute tokens correctly: 1% to creator, 99% to treasury", async function () {
            const { daoToken, daoTimelock, daoCreator } = fixture;

            const totalSupply = DAO_TEST_CONFIG.TOTAL_SUPPLY;
            const creatorExpected = totalSupply / 100n; // 1%
            const treasuryExpected = totalSupply - creatorExpected; // 99%

            const creatorBalance = await daoToken.read.balanceOf([daoCreator.account.address]);
            const treasuryBalance = await daoToken.read.balanceOf([daoTimelock.address]);

            assert.equal(creatorBalance, creatorExpected);
            assert.equal(treasuryBalance, treasuryExpected);
        });

        it("should auto-delegate creator tokens for voting", async function () {
            const { daoToken, daoCreator } = fixture;

            // Creator should be delegated to themselves
            const delegate = await daoToken.read.delegates([daoCreator.account.address]);
            assert.equal(delegate.toLowerCase(), daoCreator.account.address.toLowerCase());

            // Creator should have voting power
            const votes = await daoToken.read.getVotes([daoCreator.account.address]);
            const creatorBalance = await daoToken.read.balanceOf([daoCreator.account.address]);
            assert.equal(votes, creatorBalance);
        });

        it("should configure governor with correct settings", async function () {
            const { daoGovernor } = fixture;

            const votingDelay = await daoGovernor.read.votingDelay();
            const votingPeriod = await daoGovernor.read.votingPeriod();
            const proposalThreshold = await daoGovernor.read.proposalThreshold();

            assert.equal(votingDelay, DAO_TEST_CONFIG.VOTING_DELAY);
            assert.equal(votingPeriod, DAO_TEST_CONFIG.VOTING_PERIOD);
            
            // Proposal threshold should be 1% of total supply
            const expectedThreshold = DAO_TEST_CONFIG.TOTAL_SUPPLY / 100n;
            assert.equal(proposalThreshold, expectedThreshold);
        });

        it("should set governor timelock correctly", async function () {
            const { daoGovernor, daoTimelock } = fixture;

            const timelockAddress = await daoGovernor.read.timelock();
            assert.equal(timelockAddress.toLowerCase(), daoTimelock.address.toLowerCase());
        });

        it("should set creator as initial manager", async function () {
            const { daoGovernor, daoCreator } = fixture;

            const manager = await daoGovernor.read.manager();
            assert.equal(manager.toLowerCase(), daoCreator.account.address.toLowerCase());
        });

        it("should configure timelock with governor as proposer", async function () {
            const { daoGovernor, daoTimelock } = fixture;

            const proposerRole = await daoTimelock.read.PROPOSER_ROLE();
            const hasRole = await daoTimelock.read.hasRole([proposerRole, daoGovernor.address]);
            
            assert.equal(hasRole, true);
        });

        it("should configure timelock with governor as canceller", async function () {
            const { daoGovernor, daoTimelock } = fixture;

            const cancellerRole = await daoTimelock.read.CANCELLER_ROLE();
            const hasRole = await daoTimelock.read.hasRole([cancellerRole, daoGovernor.address]);
            
            assert.equal(hasRole, true);
        });

        it("should allow anyone to execute timelock operations", async function () {
            const { daoTimelock } = fixture;

            // EXECUTOR_ROLE granted to address(0) means anyone can execute
            const executorRole = await daoTimelock.read.EXECUTOR_ROLE();
            const zeroAddress = "0x0000000000000000000000000000000000000000";
            const hasRole = await daoTimelock.read.hasRole([executorRole, zeroAddress]);
            
            assert.equal(hasRole, true);
        });

        it("should revoke admin role from factory", async function () {
            const { daoFactory, daoTimelock } = fixture;

            const adminRole = await daoTimelock.read.DEFAULT_ADMIN_ROLE();
            const hasRole = await daoTimelock.read.hasRole([adminRole, daoFactory.address]);
            
            assert.equal(hasRole, false);
        });
    });

    describe("DAO Enumeration", function () {
        it("should track DAO count correctly", async function () {
            const { daoFactory } = fixture;

            const count = await daoFactory.read.getDAOCount();
            assert.equal(count, 1n);
        });

        it("should return DAO info at index", async function () {
            const { daoFactory, daoToken, daoGovernor, daoTimelock, daoCreator } = fixture;

            const daoInfo = await daoFactory.read.getDAO([0n]);

            assert.equal(daoInfo.token.toLowerCase(), daoToken.address.toLowerCase());
            assert.equal(daoInfo.governor.toLowerCase(), daoGovernor.address.toLowerCase());
            assert.equal(daoInfo.timelock.toLowerCase(), daoTimelock.address.toLowerCase());
            assert.equal(daoInfo.creator.toLowerCase(), daoCreator.account.address.toLowerCase());
            assert.equal(daoInfo.daoName, "Zenland DAO");
        });

        it("should track DAOs by creator", async function () {
            const { daoFactory, daoCreator } = fixture;

            const creatorDAOs = await daoFactory.read.getDAOsByCreator([daoCreator.account.address]);
            
            assert.equal(creatorDAOs.length, 1);
            assert.equal(creatorDAOs[0].daoName, "Zenland DAO");
        });

        it("should revert when getting DAO at invalid index", async function () {
            const { daoFactory } = fixture;

            await assert.rejects(async () => {
                await daoFactory.read.getDAO([999n]);
            });
        });
    });

    describe("Multiple DAO Creation", function () {
        it("should allow creating multiple DAOs", async function () {
            const { daoFactory, daoCreator, viem, networkHelpers } = fixture;

            // Create second DAO
            const params2 = {
                daoName: "Second DAO",
                tokenName: "Second Token",
                tokenSymbol: "SEC",
                totalSupply: parseUnits("500000", 18),
                votingDelay: 10n,
                votingPeriod: 200n,
            };

            // Need to advance time to get different salt
            await networkHelpers.time.increase(1n);

            await daoFactory.write.createDAO([params2], {
                account: daoCreator.account,
            });

            const count = await daoFactory.read.getDAOCount();
            assert.equal(count, 2n);

            const dao2Info = await daoFactory.read.getDAO([1n]);
            assert.equal(dao2Info.daoName, "Second DAO");
        });
    });

    describe("Validation", function () {
        it("should revert on zero total supply", async function () {
            const { daoFactory, daoCreator, networkHelpers } = fixture;

            await networkHelpers.time.increase(1n);

            await assert.rejects(async () => {
                await daoFactory.write.createDAO([{
                    daoName: "Invalid DAO",
                    tokenName: "Invalid Token",
                    tokenSymbol: "INV",
                    totalSupply: 0n,
                    votingDelay: 1n,
                    votingPeriod: 100n,
                }], { account: daoCreator.account });
            });
        });

        it("should revert on empty DAO name", async function () {
            const { daoFactory, daoCreator, networkHelpers } = fixture;

            await networkHelpers.time.increase(1n);

            await assert.rejects(async () => {
                await daoFactory.write.createDAO([{
                    daoName: "",
                    tokenName: "Token",
                    tokenSymbol: "TKN",
                    totalSupply: parseUnits("1000000", 18),
                    votingDelay: 1n,
                    votingPeriod: 100n,
                }], { account: daoCreator.account });
            });
        });

        it("should revert on empty token name", async function () {
            const { daoFactory, daoCreator, networkHelpers } = fixture;

            await networkHelpers.time.increase(1n);

            await assert.rejects(async () => {
                await daoFactory.write.createDAO([{
                    daoName: "DAO",
                    tokenName: "",
                    tokenSymbol: "TKN",
                    totalSupply: parseUnits("1000000", 18),
                    votingDelay: 1n,
                    votingPeriod: 100n,
                }], { account: daoCreator.account });
            });
        });

        it("should revert on empty token symbol", async function () {
            const { daoFactory, daoCreator, networkHelpers } = fixture;

            await networkHelpers.time.increase(1n);

            await assert.rejects(async () => {
                await daoFactory.write.createDAO([{
                    daoName: "DAO",
                    tokenName: "Token",
                    tokenSymbol: "",
                    totalSupply: parseUnits("1000000", 18),
                    votingDelay: 1n,
                    votingPeriod: 100n,
                }], { account: daoCreator.account });
            });
        });

        it("should revert on zero voting period", async function () {
            const { daoFactory, daoCreator, networkHelpers } = fixture;

            await networkHelpers.time.increase(1n);

            await assert.rejects(async () => {
                await daoFactory.write.createDAO([{
                    daoName: "DAO",
                    tokenName: "Token",
                    tokenSymbol: "TKN",
                    totalSupply: parseUnits("1000000", 18),
                    votingDelay: 1n,
                    votingPeriod: 0n,
                }], { account: daoCreator.account });
            });
        });
    });

    describe("Governor Version", function () {
        it("should return correct DAO version", async function () {
            const { daoGovernor } = fixture;

            const version = await daoGovernor.read.daoVersion();
            assert.equal(version, "1.0.0");
        });
    });

    describe("Clock Mode", function () {
        it("should use timestamp-based clock for token", async function () {
            const { daoToken } = fixture;

            const clockMode = await daoToken.read.CLOCK_MODE();
            assert.equal(clockMode, "mode=timestamp");
        });

        it("should use timestamp-based clock for governor", async function () {
            const { daoGovernor } = fixture;

            const clockMode = await daoGovernor.read.CLOCK_MODE();
            assert.equal(clockMode, "mode=timestamp");
        });
    });
});
