/**
 * @fileoverview The launch values: the mainnet deployer and the addresses of the Zenland DAO that owns the stack, read
 * from deploy/v2/mainnet-launch.json. `null` while one isn't known.
 *
 * Its own file, with no imports from the rest of the tooling, because both deploy/v2/config.ts (the fresh stack's
 * owners) and deploy/governance/crossChain.ts (the mainnet timelock of every cross-chain proposal) read it, and
 * config.ts imports crossChain.ts.
 */

import { readFileSync } from "node:fs";
import { getAddress, type Address } from "viem";

export interface MainnetLaunch {
    /** The deploy key's address. It must send nothing before the deploy: nonce 0 on every chain it deploys to. */
    deployer: Address | null;
    /** The Zenland DAO's timelock on Ethereum: owner on Ethereum, alias owner on L2s, Polygon's root. */
    timelock: Address | null;
    /** Its governor (proposals); not needed by the deploy itself. */
    governor: Address | null;
    /** Its token, which AgentRegistryV2 stakes. */
    daoToken: Address | null;
}

/** deploy/v2/mainnet-launch.json, or the file in ZENLAND_LAUNCH_FILE (the dry run's stand-ins, mainnet-stand-ins.json). */
export const LAUNCH_FILE: string = process.env.ZENLAND_LAUNCH_FILE ?? new URL("./mainnet-launch.json", import.meta.url).pathname;

export function readLaunch(file: string = LAUNCH_FILE): MainnetLaunch {
    const j = JSON.parse(readFileSync(file, "utf8"));
    const a = (k: keyof MainnetLaunch): Address | null => (j[k] === null || j[k] === undefined ? null : getAddress(j[k]));
    return { deployer: a("deployer"), timelock: a("timelock"), governor: a("governor"), daoToken: a("daoToken") };
}
