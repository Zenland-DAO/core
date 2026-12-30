#!/usr/bin/env node
/**
 * @fileoverview Prints the deployer's transactions for each chain from the chain's live state. Read-only: public RPC
 * reads, no key, sends nothing.
 *
 *   npx hardhat build --build-profile production
 *   node deploy/v2/print-plan.ts [ethereum|arbitrum|base|polygon ...]     (default: all four)
 *
 * Writes the full transactions (with calldata) to deploy/v2/out/<chain>.plan.json (not committed).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createPublicClient, http } from "viem";
import { CHAINS, chainByName } from "./config.ts";
import { buildPlan, formatPlan, toJson } from "./plan.ts";
import { loadRelease } from "./release.ts";
import { readChainState } from "./state.ts";

const OUT = new URL("./out/", import.meta.url);

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CHAINS);
mkdirSync(OUT, { recursive: true });
let refused = false;
for (const name of names) {
    const chain = chainByName(name);
    const release = loadRelease({ deployer: chain.profile.deployer }); // CreateX addresses depend on the deployer
    console.log(`escrow v2 ${release.escrowV2}, Erc6492Deployer ${release.sigDeployer} (production build)`);
    const client = createPublicClient({ transport: http(chain.rpc) });
    try {
        const plan = buildPlan(await readChainState(client as any, chain, release), chain, release);
        console.log(formatPlan(plan) + "\n");
        writeFileSync(new URL(`${name}.plan.json`, OUT), toJson(plan));
    } catch (e) {
        refused = true;
        console.log(`${name}: REFUSED: ${(e as Error).message}\n`);
    }
}
process.exit(refused ? 1 : 0);
