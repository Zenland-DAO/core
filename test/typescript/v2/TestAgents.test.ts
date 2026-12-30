/**
 * @fileoverview deploy/v2/test-agents.ts's guards (v2-plan T3b, Z18). No network: amounts from the registries'
 * minimums, caps, the key-file check, the USDC purchase. The real run is checked by `node deploy/v2/test-agents.ts check`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseEther, parseUnits } from "viem";
import { generatePrivateKey } from "viem/accounts";
import {
    AGENT_GAS,
    CAPS,
    ETH_PER_AGENT_FLOOR,
    TEST_AGENTS,
    agentEthNeed,
    loadAgentAccounts,
    planAmounts,
    swapEthIn,
    usdcFromWad,
    usdcToBuy,
    type RegistryParams,
} from "../../../deploy/v2/test-agents.ts";

const LIVE: RegistryParams = {
    minStablecoinStakeWad: parseUnits("10", 18),
    minDaoTokenStake: parseUnits("100", 18),
    maxAssignmentFeeBps: 1000n,
    maxDisputeFeeBps: 1000n,
};
const params = { v1: LIVE, v2: LIVE };

describe("deploy/v2/test-agents.ts", () => {
    it("stakes the registry's live minimum, C more, D on the v1 copy only", () => {
        const plan = planAmounts(TEST_AGENTS, params);
        const by = Object.fromEntries(plan.map((p) => [p.agent.id, p]));
        assert.equal(by.A.usdc, parseUnits("10", 6));
        assert.equal(by.A.tzen, parseUnits("100", 18));
        assert.equal(by.B.usdc, parseUnits("10", 6));
        assert.ok(by.C.usdc > by.A.usdc && by.C.usdc > by.B.usdc);
        assert.ok(by.C.tzen > by.A.tzen);
        assert.deepEqual(TEST_AGENTS.filter((a) => a.registry === "v1").map((a) => a.id), ["D"]);
    });

    it("follows a raised minimum, and never stakes below it (WAD rounded up to USDC units)", () => {
        const raised = { ...LIVE, minStablecoinStakeWad: parseUnits("12.5", 18) + 1n };
        const plan = planAmounts(TEST_AGENTS, { v1: LIVE, v2: raised });
        const a = plan.find((p) => p.agent.id === "A")!;
        assert.equal(a.usdc, 12_500_001n);
        assert.ok(a.usdc * 10n ** 12n >= raised.minStablecoinStakeWad);
        assert.equal(usdcFromWad(parseUnits("10", 18)), 10_000_000n);
    });

    it("refuses stakes above the caps, a zero minimum, fees above the registry's maximum", () => {
        assert.throws(() => planAmounts(TEST_AGENTS, { v1: LIVE, v2: { ...LIVE, minStablecoinStakeWad: parseUnits("50", 18) } }), /above the cap/);
        assert.throws(() => planAmounts(TEST_AGENTS, { v1: LIVE, v2: { ...LIVE, minDaoTokenStake: parseUnits("1000", 18) } }), /above the cap/);
        assert.throws(() => planAmounts(TEST_AGENTS, { v1: { ...LIVE, minStablecoinStakeWad: 0n }, v2: LIVE }), /reads 0/);
        assert.throws(() => planAmounts(TEST_AGENTS, { v1: LIVE, v2: { ...LIVE, maxDisputeFeeBps: 250n } }), /fee above/);
    });

    it("profiles fit both registries and the agents' fees differ", () => {
        planAmounts(TEST_AGENTS, params);
        for (const a of TEST_AGENTS) {
            assert.ok(Buffer.byteLength(a.description) <= 150, a.id);
            assert.ok(Buffer.byteLength(a.contact) <= 50, a.id);
            assert.match(a.contact, /example\.org$/);
        }
        const same = TEST_AGENTS.map((a, i) => (i === 1 ? { ...a, assignmentFeeBps: 50n, disputeFeeBps: 300n } : a));
        assert.throws(() => planAmounts(same, params), /same fees/);
    });

    it("loads only a key file whose keys are exactly the four test agents", () => {
        const stranger = JSON.stringify({ accounts: [{ id: "A", privateKey: generatePrivateKey() }] });
        assert.throws(() => loadAgentAccounts(stranger), /not a test agent/);
        assert.throws(() => loadAgentAccounts(JSON.stringify({ accounts: [] })), /missing/);
        assert.throws(() => loadAgentAccounts(JSON.stringify({ accounts: [{ id: "A", privateKey: "0x12" }] })), /no private key/);
    });

    it("buys only the USDC the agents miss beyond what the test key holds", () => {
        assert.equal(usdcToBuy([10_000_000n, 100_000_000n, -5n], 0n), 110_000_000n);
        assert.equal(usdcToBuy([10_000_000n], 4_000_000n), 6_000_000n);
        assert.equal(usdcToBuy([10_000_000n], 10_000_000n), 0n);
    });

    it("pays the quote plus 3 % for the swap, refused above the cap", () => {
        assert.equal(swapEthIn(parseEther("0.001")), parseEther("0.00103"));
        assert.throws(() => swapEthIn(CAPS.swapEth), /above the cap/);
    });

    it("gives each agent gas for its 3 transactions at today's fee, at least the floor, at most the cap", () => {
        assert.equal(agentEthNeed(45_874n), ETH_PER_AGENT_FLOOR); // live Sepolia, 2026-12-18
        assert.equal(agentEthNeed(1_000_000_000n), AGENT_GAS * 2_000_000_000n); // anvil's 1 gwei tip
        assert.throws(() => agentEthNeed(10_000_000_000n), /above the cap/);
    });
});
