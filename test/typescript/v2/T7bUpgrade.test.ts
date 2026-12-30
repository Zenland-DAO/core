/**
 * @fileoverview v2-plan T7b (deploy/v2/t7b.ts): the testnet upgrade proposal's rules on synthetic chain views, and its
 * calls decoded back from the builder's output. No network. The live chains are rehearsed by
 * TestnetUpgradeFork.test.ts (ZENLAND_FORK=1) and by `t7b.ts` + `govern.ts --dry-run` on anvil forks.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, parseAbi, type Address } from "viem";
import { TESTNET, TESTNET_CHAINS } from "../../../deploy/v2/config.ts";
import { STEPS, t7bInput, upgraderOf, type ChainView } from "../../../deploy/v2/t7b.ts";
import { SendRefused } from "../../../deploy/v2/send.ts";
import { SEPOLIA_BRIDGE, buildProposal } from "../../../deploy/governance/crossChain.ts";

const OLD: Address = "0xD5b4D3b7969b219057619BC3127F29A23b4552B4";
const NEW_L1: Address = "0xf9d86c8fc089ee6cF3cb15f440895949d2A0a635";
const NEW_L2: Address = "0x17907888DE0854df13d74e438eDe8F014a19f763";
const UPGRADE_ABI = parseAbi(["function upgradeToAndCall(address newImplementation, bytes data)"]);

function views(over: Partial<Record<keyof typeof TESTNET_CHAINS, Partial<ChainView>>> = {}): ChainView[] {
    return (Object.keys(TESTNET_CHAINS) as (keyof typeof TESTNET_CHAINS)[]).map((name) => {
        const chain = TESTNET_CHAINS[name];
        return {
            chain,
            liveImpl: OLD,
            newImpl: name === "sepolia" ? NEW_L1 : NEW_L2,
            owner: upgraderOf(chain),
            upgraded: false,
            deployerNonce: 48,
            deployerBalance: 10n ** 15n,
            ...over[name],
        };
    });
}

describe("T7b proposal (t7b.ts)", () => {
    it("the upgrader is the timelock on Sepolia and its L2 alias on Arbitrum/Base Sepolia", () => {
        assert.equal(upgraderOf(TESTNET_CHAINS.sepolia), TESTNET.timelock);
        assert.equal(upgraderOf(TESTNET_CHAINS.arbitrumSepolia), TESTNET.timelockAlias);
        assert.equal(upgraderOf(TESTNET_CHAINS.baseSepolia), TESTNET.timelockAlias);
        assert.notEqual(TESTNET.timelock.toLowerCase(), TESTNET.timelockAlias.toLowerCase());
    });

    it("one plain upgradeToAndCall(impl, 0x) per chain on the factory proxy, through the Sepolia bridges", () => {
        const input = t7bInput(views(), 4);
        assert.match(input.title, /^ZIP-004 \(test\)/);
        assert.deepEqual(input.actions.map((a) => a.chain), ["ethereum", "arbitrum", "base"]);
        const p = buildProposal(input, { timelock: TESTNET.timelock });
        const g = p.governor;
        assert.equal(g.targets.length, 3);
        // Sepolia: the timelock calls the proxy itself.
        assert.equal(getAddress(g.targets[0]), getAddress(TESTNET.factoryProxy));
        const l1 = decodeFunctionData({ abi: UPGRADE_ABI, data: g.calldatas[0] });
        assert.deepEqual(l1.args, [NEW_L1, "0x"]);
        // L2s: a retryable ticket to Arbitrum Sepolia's Inbox, a deposit to Base Sepolia's portal.
        assert.equal(getAddress(g.targets[1]), getAddress(SEPOLIA_BRIDGE.arbitrumInbox));
        assert.equal(getAddress(g.targets[2]), getAddress(SEPOLIA_BRIDGE.baseOptimismPortal));
        for (const m of p.messages.slice(1)) {
            assert.equal(getAddress(m.l2.calls[0].target), getAddress(TESTNET.factoryProxy));
            assert.deepEqual(decodeFunctionData({ abi: UPGRADE_ABI, data: m.l2.calls[0].data }).args, [NEW_L2, "0x"]);
        }
        assert.ok(p.executeValueWei > 0n, "execute pays the Arbitrum ticket");
    });

    it("S3d: the same upgrade with its own title and text (spec D24)", () => {
        const input = t7bInput(views(), 6, "s3d");
        assert.equal(input.title, "ZIP-006 (test): private orders carry their locked terms on the testnets");
        assert.match(input.summary, /v2-plan S3d/);
        assert.match(input.summary, /OrderTermsText/);
        assert.doesNotMatch(input.summary, /T7b/);
        assert.deepEqual(input.actions, t7bInput(views(), 6).actions, "same calls as T7b's shape");
        assert.equal(STEPS.t7b.label, "T7b");
    });

    it("refuses when an implementation is missing, a chain already runs this build, or an owner moved", () => {
        assert.throws(() => t7bInput(views({ baseSepolia: { newImpl: undefined } }), 4), SendRefused);
        assert.throws(() => t7bInput(views({ arbitrumSepolia: { upgraded: true } }), 4), SendRefused);
        assert.throws(() => t7bInput(views({ sepolia: { owner: TESTNET.timelockAlias } }), 4), SendRefused);
        assert.throws(() => t7bInput(views({ baseSepolia: { owner: TESTNET.timelock } }), 4), SendRefused);
    });
});
