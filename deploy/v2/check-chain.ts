#!/usr/bin/env node
/**
 * @fileoverview Reads back every value step 2c set (and, on Ethereum, the DAO upgrade) and compares it with
 * config.ts and the production build. Read-only.
 *
 *   npx hardhat build --build-profile production
 *   node deploy/v2/check-chain.ts [ethereum|arbitrum|base|polygon ...]     (default: all four)
 *   node deploy/v2/check-chain.ts sepolia arbitrumSepolia baseSepolia      (the testnet launch, v2-plan T2)
 *
 * Exit code 1 if any line FAILs. Before the deploy every chain fails (nothing is there yet): that is expected.
 */

import { createPublicClient, http } from "viem";
import { CHAINS, chainByName } from "./config.ts";
import { formatChecks, runChecks } from "./check.ts";
import { loadRelease } from "./release.ts";

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CHAINS);
let failed = false;
for (const name of names) {
    const chain = chainByName(name);
    if (chain.profile.missing?.length) {
        console.log(`${name}: nothing to check yet: deploy/v2/mainnet-launch.json lacks ${chain.profile.missing.join(", ")} (Z19)\n`);
        continue;
    }
    const release = loadRelease({ deployer: chain.profile.deployer });
    const client = createPublicClient({ transport: http(chain.rpc) });
    const r = await runChecks(client as any, chain, release);
    console.log(formatChecks(name, r) + "\n");
    if (r.failed > 0) failed = true;
}
process.exit(failed ? 1 : 0);
