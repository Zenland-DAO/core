/**
 * @fileoverview Sends a plan's transactions one by one, with the guards that protect the factory address.
 *
 * Used by the fork dry run (dry-run.ts, the fork test) with an impersonated deployer, and by testnet.ts with the
 * test key (the only real sends so far: testnets, v2-plan step 8). The launch (step 12) reuses it with the owner's key.
 *
 * Before the first transaction: the deployer has no code (audit AU5-N2: an EIP-7702 delegation would let other code
 * spend its nonces, and nonce 33 is the factory address).
 * Before each transaction (any failure throws and sends nothing more):
 * 1. The node's chain id is the plan's.
 * 2. The deployer's nonce (pending) is exactly the transaction's nonce. A stale plan never sends.
 * 3. On a new chain, nothing but the proxy creation may use nonce ≥ 33 (W10: nonce 33 is the factory address).
 * 4. The contract it will create has no code yet.
 * 5. eth_call of the exact transaction succeeds: a transaction that would revert is never sent, so a reverting
 *    initializeFresh can't burn nonce 33.
 * After it: receipt status success, and the expected contract has code (asked again for up to ~20 s: a public RPC
 * behind a load balancer may answer from a node a block behind the one that gave the receipt; seen on Sepolia, T2).
 * A stop carries the transactions already sent (`ExecutionStopped.sent`), so callers can still record their hashes.
 */

import { getAddress, type Account, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import type { Plan, PlannedTx } from "./plan.ts";
import { createAddress } from "./release.ts";

export interface Sent {
    tx: PlannedTx;
    hash: Hex;
    gasUsed: bigint;
    /** What the transaction cost (gasUsed × effectiveGasPrice; on L2s plus nothing else this receipt reports). */
    feeWei: bigint;
}

export class ExecutionStopped extends Error {
    /** Transactions this run had sent before it stopped (set by executePlan). */
    sent: Sent[] = [];
}

/** How often and how long to ask for a new contract's code after its receipt. */
const CODE_POLLS = 10;
const CODE_POLL_MS = 2000;

/** Gas limit = estimate + 25 %: deploys estimated against the same state can still differ slightly at inclusion. */
const GAS_MARGIN_PCT = 125n;

export async function executePlan(
    plan: Pick<Plan, "chainId" | "mode" | "deployer" | "txs">,
    clients: { publicClient: PublicClient; walletClient: WalletClient; account?: Account | Address },
    opts: { log?: (line: string) => void; stopAfter?: number; minTipWei?: bigint } = {},
): Promise<Sent[]> {
    const { publicClient, walletClient } = clients;
    const account = clients.account ?? plan.deployer;
    const log = opts.log ?? (() => {});
    const sent: Sent[] = [];
    try {
        await sendAll();
    } catch (e) {
        if (e instanceof ExecutionStopped) e.sent = sent;
        throw e;
    }
    return sent;

    async function sendAll() {
        const deployerCode = await publicClient.getCode({ address: plan.deployer });
        if (deployerCode && deployerCode !== "0x") {
            throw new ExecutionStopped(`deployer ${plan.deployer} has code (an EIP-7702 delegation?): nothing sent`);
        }

        for (const tx of plan.txs) {
            if (opts.stopAfter !== undefined && sent.length >= opts.stopAfter) break;

            const chainId = await publicClient.getChainId();
            if (chainId !== plan.chainId) throw new ExecutionStopped(`chain id ${chainId}, plan is for ${plan.chainId}`);

            const nonce = await publicClient.getTransactionCount({ address: plan.deployer, blockTag: "pending" });
            if (nonce !== tx.nonce) {
                throw new ExecutionStopped(`deployer nonce is ${nonce}, the next planned transaction is for ${tx.nonce}: re-plan`);
            }
            if (plan.mode === "fresh" && plan.proxyNonce === undefined) throw new ExecutionStopped("a fresh plan without its proxy nonce: re-plan");
            const FACTORY_PROXY_NONCE = plan.proxyNonce!;
            if (plan.mode === "fresh" && tx.nonce >= FACTORY_PROXY_NONCE) {
                // The deployer's proxy-nonce address (config.ts Profile.proxyNonce): the profile's factory proxy.
                const isProxy = tx.kind === "proxy" && tx.nonce === FACTORY_PROXY_NONCE && tx.creates && getAddress(tx.creates) === createAddress(FACTORY_PROXY_NONCE, plan.deployer);
                if (!isProxy) throw new ExecutionStopped(`nonce ${tx.nonce} on a new chain is reserved for the factory proxy`);
            }
            if (tx.creates) {
                const existing = await publicClient.getCode({ address: tx.creates });
                if (existing && existing !== "0x") throw new ExecutionStopped(`${tx.creates} already has code: re-plan`);
            }

            try {
                await publicClient.call({ account: plan.deployer, to: tx.to, data: tx.data, value: 0n });
            } catch (e) {
                throw new ExecutionStopped(`nonce ${tx.nonce} (${tx.label}) would revert, not sent: ${(e as Error).message.split("\n")[0]}`);
            }
            const estimate = await publicClient.estimateGas({ account: plan.deployer, to: tx.to, data: tx.data, value: 0n });
            const gas = (estimate * GAS_MARGIN_PCT) / 100n;

            // Public RPCs often suggest a tip near 0, which builders may leave waiting. With minTipWei: at least that tip,
            // and a cap of twice the base fee so a rising base fee doesn't strand the transaction.
            let fees = {};
            if (opts.minTipWei !== undefined) {
                const [block, suggested] = await Promise.all([publicClient.getBlock(), publicClient.estimateMaxPriorityFeePerGas()]);
                const tip = suggested > opts.minTipWei ? suggested : opts.minTipWei;
                fees = { maxPriorityFeePerGas: tip, maxFeePerGas: block.baseFeePerGas! * 2n + tip };
            }

            const hash = await walletClient.sendTransaction({
                account,
                chain: walletClient.chain,
                to: tx.to,
                data: tx.data,
                value: 0n,
                nonce: tx.nonce,
                gas,
                ...fees,
            } as any);
            const receipt = await publicClient.waitForTransactionReceipt({ hash });
            if (receipt.status !== "success") throw new ExecutionStopped(`nonce ${tx.nonce} (${tx.label}) reverted in ${hash}`);
            const feeWei = receipt.gasUsed * (receipt.effectiveGasPrice ?? 0n);
            sent.push({ tx, hash, gasUsed: receipt.gasUsed, feeWei });
            if (tx.creates) {
                let c: Hex | undefined;
                for (let i = 0; i < CODE_POLLS && (!c || c === "0x"); i++) {
                    if (i > 0) await new Promise((r) => setTimeout(r, CODE_POLL_MS));
                    c = await publicClient.getCode({ address: tx.creates });
                }
                if (!c || c === "0x") throw new ExecutionStopped(`nonce ${tx.nonce}: no code at ${tx.creates} after ${hash}`);
            }
            log(`  sent nonce ${tx.nonce}: ${tx.label} (gas ${receipt.gasUsed})`);
        }
    }
}
