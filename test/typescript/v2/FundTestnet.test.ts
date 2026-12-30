/**
 * @fileoverview deploy/v2/fund-testnet.ts's guards (v2-plan T1b/T2b, Z17). No network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEPLOYER, TESTNET_DEPLOYER, TEST_VOTER, LARGEST_V1_HOLDER } from "../../../deploy/v2/config.ts";
import { checkFunding } from "../../../deploy/v2/fund-testnet.ts";

describe("deploy/v2/fund-testnet.ts", () => {
    it("sends only to the testnet launch's keys, on its chains, at most 0.02 ETH", () => {
        assert.equal(checkFunding("sepolia", TEST_VOTER, "0.01").to, TEST_VOTER);
        assert.equal(checkFunding("baseSepolia", TESTNET_DEPLOYER.toLowerCase(), "0.02").to, TESTNET_DEPLOYER);
        assert.throws(() => checkFunding("ethereum", TEST_VOTER, "0.01"), /unknown testnet/);
        assert.throws(() => checkFunding("sepolia", DEPLOYER, "0.01"), /not a testnet launch key/);
        assert.throws(() => checkFunding("sepolia", LARGEST_V1_HOLDER, "0.01"), /not a testnet launch key/);
        assert.throws(() => checkFunding("sepolia", TEST_VOTER, "0.021"), /at most/);
        assert.throws(() => checkFunding("sepolia", TEST_VOTER, "0"), /above 0/);
    });
});
