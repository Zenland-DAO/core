/**
 * @fileoverview Runs a chain's whole deploy on a local Hardhat fork: read state → plan → send as the impersonated deployer
 * → the DAO's actions as the impersonated owner → check. Nothing reaches a real chain.
 *
 * Shared by dry-run.ts (the command, production build) and test/typescript/v2/DeployV2Fork.test.ts.
 */

import { encodeFunctionData, parseEther, parseAbiItem, type AbiFunction, type PublicClient, type WalletClient } from "viem";
import type { ChainConfig } from "./config.ts";
import { runChecks } from "./check.ts";
import { executePlan, type Sent } from "./execute.ts";
import { buildPlan, type Plan } from "./plan.ts";
import type { Release } from "./release.ts";
import { readChainState } from "./state.ts";

/** The parts of a Hardhat 3 network connection this uses. */
export interface ForkConn {
    viem: {
        getPublicClient(): Promise<PublicClient>;
        getWalletClient(address: `0x${string}`): Promise<WalletClient>;
    };
    networkHelpers: {
        impersonateAccount(a: string): Promise<void>;
        stopImpersonatingAccount(a: string): Promise<void>;
        setBalance(a: string, v: bigint): Promise<void>;
    };
}

export async function planOnFork(conn: ForkConn, chain: ChainConfig, release: Release): Promise<Plan> {
    const pc = await conn.viem.getPublicClient();
    return buildPlan(await readChainState(pc, chain, release), chain, release);
}

/** Sends the plan as the deployer (impersonated, given test ETH; only nonces matter for addresses). */
export async function sendOnFork(conn: ForkConn, plan: Plan, opts: { log?: (s: string) => void; stopAfter?: number } = {}): Promise<Sent[]> {
    const pc = await conn.viem.getPublicClient();
    const deployer = plan.deployer; // the profile's: the v1 deployer, a testnet key or the fresh stack's (stand-in)
    await conn.networkHelpers.impersonateAccount(deployer);
    await conn.networkHelpers.setBalance(deployer, parseEther("100"));
    const wallet = await conn.viem.getWalletClient(deployer);
    try {
        return await executePlan(plan, { publicClient: pc, walletClient: wallet }, opts);
    } finally {
        await conn.networkHelpers.stopImpersonatingAccount(deployer);
    }
}

/**
 * The plan's DAO actions as they arrive on that chain: from the timelock on Ethereum, from alias(timelock) on
 * Arbitrum/Base, from the receiver on Polygon (= plan.addresses.owner). The bridges and the 3 h delay are tested in
 * CrossChainGovernanceFork.test.ts; here only the effect matters.
 */
export async function daoActionsOnFork(conn: ForkConn, plan: Plan) {
    const pc = await conn.viem.getPublicClient();
    const from = plan.addresses.owner;
    await conn.networkHelpers.impersonateAccount(from);
    await conn.networkHelpers.setBalance(from, parseEther("1"));
    const wallet = await conn.viem.getWalletClient(from);
    try {
        for (const a of plan.daoActions) {
            const fn = parseAbiItem(`function ${a.signature}`) as AbiFunction;
            const data = encodeFunctionData({ abi: [fn], args: a.args as any });
            const hash = await wallet.sendTransaction({ account: from, chain: wallet.chain, to: a.target, data } as any);
            const r = await pc.waitForTransactionReceipt({ hash });
            if (r.status !== "success") throw new Error(`DAO action ${a.signature} reverted`);
        }
    } finally {
        await conn.networkHelpers.stopImpersonatingAccount(from);
    }
}

/** The whole dry run for one chain. */
export async function dryRunChain(conn: ForkConn, chain: ChainConfig, release: Release, opts: { log?: (s: string) => void; daoActions?: boolean } = {}) {
    const log = opts.log ?? (() => {});
    const pc = await conn.viem.getPublicClient();
    const plan = await planOnFork(conn, chain, release);
    const sent = await sendOnFork(conn, plan, { log });
    const before = chain.mode === "upgrade" ? await runChecks(pc, chain, release) : undefined;
    if (opts.daoActions ?? true) await daoActionsOnFork(conn, plan);
    const checks = await runChecks(pc, chain, release);
    return { plan, sent, checksBeforeDao: before, checks };
}
