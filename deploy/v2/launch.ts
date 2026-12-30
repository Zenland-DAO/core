/**
 * @fileoverview The Z19 launch values: what only the owner (W35's deploy key) and DAOLand (the new Zenland DAO) can
 * fill in, read from deploy/v2/mainnet-launch.json. `null` until each exists.
 *
 * Its own file, with no imports from the rest of the tooling, because both deploy/v2/config.ts (the fresh stack's
 * owners) and deploy/governance/crossChain.ts (the mainnet timelock of every cross-chain proposal) read it, and
 * config.ts imports crossChain.ts.
 */

import { readFileSync } from "node:fs";
import { getAddress, type Address } from "viem";

export interface MainnetLaunch {
    /** W35: the new deploy key; nothing sent from it before the launch, nonce 0 on all 4 chains. */
    deployer: Address | null;
    /** The new Zenland DAO's timelock on Ethereum (DAOLand): owner on Ethereum, alias owner on L2s, Polygon's root. */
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
