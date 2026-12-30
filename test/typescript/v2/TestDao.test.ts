/**
 * @fileoverview The test Zenland DAO on Sepolia (deploy/v2/test-dao.ts, v2-plan step T1). No network: the clone
 * reader and the share split. The real copy ran on Sepolia (deploy/deployments/sepolia-test-dao.json);
 * `node deploy/v2/test-dao.ts check` reads it back against mainnet.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, parseUnits } from "viem";
import { readFileSync } from "node:fs";
import { DEPLOYER, LARGEST_V1_HOLDER, TEST_DAO, TEST_VOTER } from "../../../deploy/v2/config.ts";
import { TEST_DEPLOYER } from "../../../deploy/v2/testnet.ts";
import {
    COPIED_HOLDERS,
    FAST_TIMINGS,
    SENDABLE_TEST_DAO,
    TEST_DAOS,
    cloneTarget,
    holderOnTestnet,
    testKeyRemainder,
    withTimings,
    type DaoSettings,
} from "../../../deploy/v2/test-dao.ts";

const IMPL = "0xC6Ee7F3D2D3BbA67d0a2a6562d5b6A416e390141";
const CLONE = `0x363d3d373d3d3d363d73${IMPL.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3` as const;

describe("deploy/v2/test-dao.ts", () => {
    it("reads the implementation out of an EIP-1167 clone", () => {
        assert.equal(cloneTarget(CLONE), IMPL);
    });

    it("refuses code that is not exactly a minimal proxy", () => {
        assert.throws(() => cloneTarget(undefined));
        assert.throws(() => cloneTarget("0x"));
        assert.throws(() => cloneTarget(`${CLONE}00`));
        assert.throws(() => cloneTarget(CLONE.replace("5af4", "5af5") as `0x${string}`));
    });

    it("gives the test key only what mainnet's listed holders and timelock don't hold", () => {
        const supply = parseUnits("100000000", 18);
        const shares = [
            { holder: COPIED_HOLDERS[0], amount: parseUnits("10000000", 18) },
            { holder: "timelock" as const, amount: parseUnits("79996000", 18) },
        ];
        assert.equal(testKeyRemainder(supply, shares), parseUnits("10004000", 18));
        assert.throws(() => testKeyRemainder(parseUnits("1", 18), shares), /exceed/);
    });

    it("copies the largest holders' and the mainnet deployer's share, never to the test key", () => {
        const holders = COPIED_HOLDERS.map((a) => getAddress(a));
        assert.ok(holders.includes(getAddress(DEPLOYER)));
        assert.ok(!holders.includes(getAddress(TEST_DEPLOYER)));
        assert.equal(new Set(holders).size, holders.length);
    });

    it("test DAO 2 gives the largest holder's share to the test voting key; test DAO 1 kept it (Z17)", () => {
        assert.equal(holderOnTestnet(LARGEST_V1_HOLDER, TEST_DAOS[2].voter), getAddress(TEST_VOTER));
        assert.equal(holderOnTestnet(LARGEST_V1_HOLDER, TEST_DAOS[1].voter), getAddress(LARGEST_V1_HOLDER));
        for (const h of COPIED_HOLDERS.filter((x) => getAddress(x) !== getAddress(LARGEST_V1_HOLDER))) assert.equal(holderOnTestnet(h, TEST_VOTER), getAddress(h));
        assert.notEqual(TEST_DAOS[1].file, TEST_DAOS[2].file);
        assert.ok(!COPIED_HOLDERS.map((a) => getAddress(a)).includes(getAddress(TEST_VOTER)));
    });

    it("test DAO 3 is test DAO 2 with the fast timings: 60 s delay, 300 s vote, 60 s timelock (Z18)", () => {
        assert.deepEqual(FAST_TIMINGS, { votingDelay: 60n, votingPeriod: 300n, minDelay: 60n });
        assert.equal(TEST_DAOS[3].timings, FAST_TIMINGS);
        assert.equal(TEST_DAOS[3].voter, TEST_DAOS[2].voter);
        assert.equal(TEST_DAOS[1].timings, undefined);
        assert.equal(TEST_DAOS[2].timings, undefined);
        assert.equal(new Set(Object.values(TEST_DAOS).map((d) => d.file)).size, 3);
        assert.equal(SENDABLE_TEST_DAO, 3);
    });

    it("a timing profile replaces only the three timings, never the threshold, quorum, manager or shares", () => {
        const m: DaoSettings = {
            implementations: { token: IMPL, governor: IMPL, timelock: IMPL },
            totalSupply: parseUnits("100000000", 18),
            votingDelay: 10800n,
            votingPeriod: 259200n,
            proposalThreshold: parseUnits("1000000", 18),
            quorumNumerator: 1n,
            minDelay: 10800n,
            manager: DEPLOYER,
            shares: [{ holder: COPIED_HOLDERS[0], amount: 1n }],
        };
        assert.equal(withTimings(m, undefined), m);
        const fast = withTimings(m, FAST_TIMINGS);
        assert.deepEqual({ ...fast, votingDelay: m.votingDelay, votingPeriod: m.votingPeriod, minDelay: m.minDelay }, m);
        assert.equal(fast.votingDelay, 60n);
        assert.equal(fast.votingPeriod, 300n);
        assert.equal(fast.minDelay, 60n);
        assert.equal(m.votingDelay, 10800n, "mainnet's settings object is not changed");
    });

    it("config.ts TEST_DAO is test DAO 3 as recorded on Sepolia (the testnet launch runs on it, Z18)", () => {
        const rec = JSON.parse(readFileSync(TEST_DAOS[SENDABLE_TEST_DAO].file, "utf8"));
        for (const k of ["token", "governor", "timelock"] as const) assert.equal(getAddress(rec[k]), TEST_DAO[k]);
    });
});
