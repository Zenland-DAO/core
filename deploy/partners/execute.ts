/**
 * @fileoverview Sends a partners plan (spec §8). Used by the fork dry run with an impersonated key and by deploy.ts
 * `send` with a key file.
 *
 * Before each transaction: the sender is allowed (config.ts), the node's chain id is the plan's, the address has no
 * code yet, and an eth_call of the exact transaction succeeds and returns the planned address. After it: success and
 * code at the planned address. Any failure throws and sends nothing more.
 */

import { decodeFunctionResult, getAddress, parseAbi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { assertSenderAllowed } from "./config.ts";
import type { PartnersPlan, PartnersTx } from "./plan.ts";

const CREATEX_ABI = parseAbi(["function deployCreate2(bytes32 salt, bytes initCode) payable returns (address)"]);

export interface PartnersSent {
    tx: PartnersTx;
    hash: Hex;
    gasUsed: bigint;
    feeWei: bigint;
    block: bigint;
}

/** 0.1 gwei: public Ethereum RPCs may suggest a tip of 0, which builders leave waiting. */
const ETHEREUM_MIN_TIP_WEI = 100_000_000n;

export async function executePartnersPlan(
    plan: PartnersPlan,
    clients: { publicClient: PublicClient; walletClient: WalletClient; sender: Address },
    log: (line: string) => void = () => {},
    /** Filled as transactions confirm, so a caller still has them when a later one throws. */
    sent: PartnersSent[] = [],
): Promise<PartnersSent[]> {
    const { publicClient, walletClient, sender } = clients;
    assertSenderAllowed(sender, plan.chainId);
    for (const tx of plan.txs) {
        const chainId = await publicClient.getChainId();
        if (chainId !== plan.chainId) throw new Error(`chain id ${chainId}, plan is for ${plan.chainId}`);
        const existing = await publicClient.getCode({ address: tx.creates });
        if (existing && existing !== "0x") throw new Error(`${tx.creates} already has code: re-plan`);

        let result: Hex | undefined;
        try {
            result = (await publicClient.call({ account: sender, to: tx.to, data: tx.data })).data;
        } catch (e) {
            throw new Error(`${tx.label} would revert, not sent: ${(e as Error).message.split("\n")[0]}`);
        }
        const predicted = getAddress(decodeFunctionResult({ abi: CREATEX_ABI, functionName: "deployCreate2", data: result! }));
        if (predicted !== getAddress(tx.creates)) throw new Error(`${tx.label}: CreateX would create ${predicted}, planned ${tx.creates}: not sent`);

        // The wallet client's own account when it has one (a local key signs; an address alone would make the node
        // sign with eth_sendTransaction, which only an impersonating fork accepts).
        const account = walletClient.account ?? sender;
        if (getAddress(walletClient.account?.address ?? sender) !== getAddress(sender)) throw new Error("wallet account is not the sender");
        let fees = {};
        if (plan.chainId === 1) {
            const [block, suggested] = await Promise.all([publicClient.getBlock(), publicClient.estimateMaxPriorityFeePerGas()]);
            const tip = suggested > ETHEREUM_MIN_TIP_WEI ? suggested : ETHEREUM_MIN_TIP_WEI;
            fees = { maxPriorityFeePerGas: tip, maxFeePerGas: block.baseFeePerGas! * 2n + tip };
        }
        const hash = await walletClient.sendTransaction({ account, chain: walletClient.chain, to: tx.to, data: tx.data, value: 0n, ...fees } as any);
        log(`  sending ${tx.label}: ${hash}`); // before the wait, so a lost connection doesn't lose the hash
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`${tx.label} reverted in ${hash}`);
        let code: Hex | undefined;
        for (let i = 0; i < 10 && (!code || code === "0x"); i++) {
            if (i > 0) await new Promise((r) => setTimeout(r, 2000)); // public RPCs may answer from a node a block behind
            code = await publicClient.getCode({ address: tx.creates });
        }
        if (!code || code === "0x") throw new Error(`no code at ${tx.creates} after ${hash}`);
        sent.push({ tx, hash, gasUsed: receipt.gasUsed, feeWei: receipt.gasUsed * (receipt.effectiveGasPrice ?? 0n), block: receipt.blockNumber });
        log(`  sent ${tx.label} → ${tx.creates} (gas ${receipt.gasUsed})`);
    }
    return sent;
}
