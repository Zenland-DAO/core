/**
 * @fileoverview The first mainnet cycle's settings (deploy/partners/cycle-settings.mainnet.json) name exactly what is
 * deployed: a wrong contract, treasury or program start there would count or pay wrong. No network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCycleInput } from "../../../deploy/partners/cycle-input.ts";
import { CHAINS } from "../../../deploy/v2/config.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../../../deploy/${path}`, import.meta.url), "utf8"));
const settings = read("partners/cycle-settings.mainnet.json");
const NAMES = ["ethereum", "arbitrum", "base"] as const;

describe("mainnet partner settings", function () {
    it("contracts, treasuries and start blocks are the deployment records'; the program starts at PartnerCodes' deploy", function () {
        assert.deepEqual(Object.keys(settings.chains), [...NAMES]);
        for (const name of NAMES) {
            const partners = read(`deployments/mainnet-v2/${name}-partners.json`);
            const v2 = read(`deployments/mainnet-v2/${name}-v2.json`);
            const c = settings.chains[name];
            assert.equal(c.chainId, partners.chainId);
            assert.equal(c.payouts, partners.partnerPayouts);
            assert.equal(c.treasury, partners.owner);
            assert.equal(c.treasury, v2.owner);
            assert.equal(c.factory, v2.factory);
            assert.equal(c.startBlock, Number(v2.factoryStartBlock));
            assert.deepEqual(
                c.tokens,
                CHAINS[name].tokens.map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals, minimum: String(20 * 10 ** t.decimals) })),
            );
        }
        const base = read("deployments/mainnet-v2/base-partners.json");
        assert.deepEqual(settings.codes, { chain: "base", chainId: 8453, address: base.partnerCodes, startBlock: Number(base.partnerCodesStartBlock) });
        assert.equal(settings.programStart, base.partnerCodesDeployedAt);
        assert.equal(settings.shareBps, 5000);
    });

    it("make a valid first cycle", function () {
        const { cyclesBaseUri, ...rest } = settings;
        const pinned = (c: any) => ({ ...c, windowFrom: c.startBlock, windowTo: c.startBlock + 10, stateBlock: c.startBlock + 20 });
        const input = {
            format: 1, cycle: "2027-02", cutoff: "2027-02-01T00:00:00Z", previous: null, reinstate: [], ...rest,
            codes: { ...rest.codes, block: rest.codes.startBlock + 10 },
            chains: Object.fromEntries(Object.entries(rest.chains).map(([k, c]) => [k, pinned(c)])),
            treeBaseUri: `${cyclesBaseUri}2027-02/`,
        };
        assert.equal(parseCycleInput(input).governance.network, "mainnet");
    });
});
