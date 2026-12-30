#!/usr/bin/env node
/**
 * @fileoverview The launch's broadcasting command (v2-plan step 12): sends the deployer's planned transactions on ONE
 * mainnet chain, then reads every value back. One chain at a time.
 *
 *   npx hardhat build --build-profile production
 *   DEPLOYER_KEY_FILE=<key json outside every repo> node deploy/v2/send.ts <ethereum|arbitrum|base|polygon> [--max-gwei <n>]
 *   node deploy/v2/send.ts <chain> --dry-run --rpc http://127.0.0.1:<port>      (anvil fork: no key, impersonated)
 *   testnet launch (v2-plan T2): the same with <sepolia|arbitrumSepolia|baseSepolia> and the testnet deploy key's file
 *
 * What it does: reads the chain's live state, builds the plan (plan.ts), prints it with the deployer's balance and gas
 * price, asks the operator to type the chain's name, sends with execute.ts's guards, writes
 * deploy/deployments/<chain>-v2.json (real chain only), and runs check.ts. A run that stops half-way is resumed by
 * running the same command again: the plan is rebuilt from the live nonce and what already exists.
 *
 * Rules this file encodes:
 * - The key file must hold the chain's profile's deployer key (mainnet: MAINNET.deployer from mainnet-launch.json, the
 *   new key of W35, Z19; testnet launch: TESTNET_DEPLOYER). Any other key is refused before any read, so the testnet key can't sign for a mainnet chain.
 * - `--dry-run` only talks to a local node (127.0.0.1 / localhost) that answers `anvil_impersonateAccount`, so it can
 *   never reach a real chain; it gives the impersonated deployer 10 ETH there (the real balance is printed first).
 * - The node's chain id must be the chain's (no "Ethereum plan on Base").
 * - `--max-gwei`: refuses to start while the gas price is above it (Ethereum: the launch runbook says which).
 * - Nothing is sent without typing the chain's name, except in `--dry-run`.
 * - execute.ts refuses: a deployer with code (EIP-7702), a stale nonce, anything but the proxy at nonce ≥ 33 on a new
 *   chain, a transaction that would revert, creating where code already is.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, formatGwei, getAddress, http, parseEther, type Account, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAINS, DEPLOYER as MAINNET_DEPLOYER, TESTNET_CHAINS, chainByName, type ChainConfig } from "./config.ts";
import { formatChecks, runChecks } from "./check.ts";
import { ExecutionStopped, executePlan, type Sent } from "./execute.ts";
import { buildPlan, formatPlan, toJson, type Plan } from "./plan.ts";
import { loadRelease, type Release } from "./release.ts";
import { readChainState } from "./state.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));
const DEPLOYMENTS = `${CORE}deploy/deployments/`;
/** 0.1 gwei: Ethereum's builders took ~0.02–0.25 on 2026-12-30 while public RPCs suggested 0. */
const ETHEREUM_MIN_TIP_WEI = 100_000_000n;

export class SendRefused extends Error {}

/** Reads a key file ({"privateKey": "0x…"} or cast's keystore-less {"data":[{"private_key": …}]}) and returns the
 * deployer's account. Refuses a file holding any other key. */
export function loadDeployerAccount(path: string, DEPLOYER: Address = MAINNET_DEPLOYER): Account {
    if (!existsSync(path)) throw new SendRefused(`no key file at ${path}`);
    const j = JSON.parse(readFileSync(path, "utf8"));
    const key = (j.data?.[0]?.private_key ?? j.privateKey) as Hex | undefined;
    if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new SendRefused(`no private key in ${path}`);
    const account = privateKeyToAccount(key);
    if (getAddress(account.address) !== getAddress(DEPLOYER)) {
        throw new SendRefused(`the key file is for ${account.address}, not the deployer ${DEPLOYER}`);
    }
    return account;
}

/** `--dry-run` may only use a node on this machine. */
export function assertLocalRpc(url: string): void {
    let host: string;
    try {
        host = new URL(url).hostname;
    } catch {
        throw new SendRefused(`--rpc ${url} is not a URL`);
    }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) {
        throw new SendRefused(`--dry-run needs a local anvil fork (--rpc http://127.0.0.1:<port>), not ${host}`);
    }
}

/** What goes to deploy/deployments/<chain>-v2.json: addresses, transaction hashes, the blocks the SDK starts from. */
export function deploymentRecord(chain: ChainConfig, plan: Plan, sent: { nonce: number; kind: string; label: string; hash: Hex; block: bigint }[], previous?: any) {
    const txs = [...(previous?.txs ?? []), ...sent.map((s) => ({ nonce: s.nonce, kind: s.kind, label: s.label, hash: s.hash, block: s.block.toString() }))];
    const blockOf = (match: (t: any) => boolean) => txs.find(match)?.block as string | undefined;
    return {
        chain: chain.name,
        chainId: chain.chainId,
        deployer: plan.deployer,
        factory: plan.addresses.factoryProxy,
        factoryImpl: plan.addresses.factoryImpl,
        escrowV2: plan.addresses.escrowV2,
        sigDeployer: plan.addresses.sigDeployer,
        feeManager: plan.addresses.feeManager,
        owner: plan.addresses.owner,
        ...(plan.addresses.receiver ? { fxGovernanceReceiver: plan.addresses.receiver } : {}),
        ...(plan.addresses.registryV2 ? { agentRegistryV2: plan.addresses.registryV2 } : {}),
        tokens: chain.tokens.map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals })),
        sellerAcceptTime: chain.sellerAcceptTime.toString(),
        // SDK start blocks (sdk/src/v2/chains.ts): the proxy's block on a fresh chain (Ethereum too since Z19), the
        // registry's wherever one is deployed (Ethereum). fill-deployments.ts refuses a record without them.
        factoryStartBlock: chain.mode === "fresh" ? (blockOf((t) => t.kind === "proxy") ?? previous?.factoryStartBlock) : previous?.factoryStartBlock,
        ...(plan.addresses.registryV2 ? { agentRegistryV2StartBlock: blockOf((t) => t.label.startsWith("AgentRegistryV2")) ?? previous?.agentRegistryV2StartBlock } : {}),
        txs,
    };
}

async function confirm(question: string, answer: string): Promise<boolean> {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question(question)).trim() === answer;
    } finally {
        rl.close();
    }
}

function parseArgs(argv: string[]) {
    const args = [...argv];
    const take = (flag: string) => {
        const i = args.indexOf(flag);
        return i >= 0 ? args.splice(i, 2)[1] : undefined;
    };
    const flag = (f: string) => {
        const i = args.indexOf(f);
        if (i >= 0) args.splice(i, 1);
        return i >= 0;
    };
    const rpc = take("--rpc");
    const maxGwei = take("--max-gwei");
    const dryRun = flag("--dry-run");
    const [name] = args;
    if (!name || args.length > 1) throw new SendRefused(`usage: send.ts <${[...Object.keys(CHAINS), ...Object.keys(TESTNET_CHAINS)].join("|")}> [--max-gwei <n>] | --dry-run --rpc <anvil url>`);
    return { name, rpc, dryRun, maxGwei: maxGwei === undefined ? undefined : Number(maxGwei) };
}

async function main() {
    const { name, rpc: rpcFlag, dryRun, maxGwei } = parseArgs(process.argv.slice(2));
    const chain = chainByName(name);
    if (chain.profile.retired) throw new SendRefused(`${chain.name}: this profile is retired: ${chain.profile.retired}`);
    if (chain.profile.missing?.length) throw new SendRefused(`${chain.name}: fill in ${chain.profile.missing.join(", ")} in deploy/v2/mainnet-launch.json first`);
    const DEPLOYER = chain.profile.deployer;
    const DEPLOYMENTS_DIR = chain.profile.deploymentsDir ? `${DEPLOYMENTS}${chain.profile.deploymentsDir}/` : DEPLOYMENTS;
    if (maxGwei !== undefined && !(maxGwei > 0)) throw new SendRefused("--max-gwei must be a positive number");

    // Who signs: the key file (real chain) or the impersonated deployer (local fork). Checked before any network call.
    let account: Account | Address;
    let rpc: string;
    if (dryRun) {
        if (!rpcFlag) throw new SendRefused("--dry-run needs --rpc http://127.0.0.1:<port> (an anvil fork of the chain)");
        assertLocalRpc(rpcFlag);
        rpc = rpcFlag;
        account = DEPLOYER;
    } else {
        if (rpcFlag) assertLocalRpc(rpcFlag); // a real send uses the config's public RPC (or <NAME>_RPC_URL), never a stray URL
        const keyFile = process.env.DEPLOYER_KEY_FILE;
        if (!keyFile) throw new SendRefused("set DEPLOYER_KEY_FILE to the deployer's key file (outside every repo)");
        if ((statSync(keyFile).mode & 0o077) !== 0) console.log(`warning: ${keyFile} is readable by other users (chmod 600 it)`);
        account = loadDeployerAccount(keyFile, DEPLOYER);
        rpc = rpcFlag ?? chain.rpc;
    }

    const release: Release = loadRelease({ deployer: DEPLOYER });
    const publicClient = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await publicClient.getChainId();
    if (chainId !== chain.chainId) throw new SendRefused(`${rpc} is chain ${chainId}, not ${chain.name} (${chain.chainId})`);

    const balance = await publicClient.getBalance({ address: DEPLOYER });
    if (dryRun) {
        try {
            await publicClient.request({ method: "anvil_impersonateAccount" as any, params: [DEPLOYER] as any });
        } catch {
            throw new SendRefused(`${rpc} doesn't impersonate (not anvil?): --dry-run runs only on a local anvil fork`);
        }
        await publicClient.request({ method: "anvil_setBalance" as any, params: [DEPLOYER, `0x${parseEther("10").toString(16)}`] as any });
    }

    const plan = buildPlan(await readChainState(publicClient, chain, release), chain, release);
    const gasPrice = await publicClient.getGasPrice();
    console.log(`${dryRun ? "DRY RUN on " + rpc : "LIVE"}: ${chain.name}, production build (escrow v2 ${release.escrowV2})`);
    console.log(`deployer balance ${formatEther(balance)} ${chain.nativeSymbol}${dryRun ? " (on this node, before the dry run gives it 10)" : ""}, gas price ${formatGwei(gasPrice)} gwei\n`);
    console.log(formatPlan(plan) + "\n");
    if (plan.txs.length === 0) console.log("nothing to send");
    if (maxGwei !== undefined && gasPrice > BigInt(Math.round(maxGwei * 1e9))) {
        throw new SendRefused(`gas price ${formatGwei(gasPrice)} gwei is above --max-gwei ${maxGwei}: try later`);
    }

    let sent: Sent[] = [];
    if (plan.txs.length > 0) {
        if (!dryRun && !(await confirm(`Type "${chain.name}" to send these ${plan.txs.length} transactions from ${DEPLOYER}: `, chain.name))) {
            throw new SendRefused("not confirmed: nothing sent");
        }
        const walletClient = createWalletClient({
            account,
            chain: { id: chain.chainId, name: chain.name, nativeCurrency: { name: chain.nativeSymbol, symbol: chain.nativeSymbol, decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
            transport: http(rpc),
        });
        try {
            sent = await executePlan(plan, { publicClient, walletClient: walletClient as any, account }, { log: console.log, minTipWei: chain.chainId === 1 ? ETHEREUM_MIN_TIP_WEI : undefined });
        } catch (e) {
            if (e instanceof ExecutionStopped) sent = e.sent;
            throw e;
        } finally {
            // Whatever was sent before a stop is recorded, so the hashes aren't lost; re-running resumes.
            const fee = sent.reduce((a, s) => a + s.feeWei, 0n);
            console.log(`\nsent ${sent.length} of ${plan.txs.length}, fees ${formatEther(fee)} ${chain.nativeSymbol}`);
            if (!dryRun && sent.length > 0) {
                const rows = await Promise.all(
                    sent.map(async (s) => ({ nonce: s.tx.nonce, kind: s.tx.kind, label: s.tx.label, hash: s.hash, block: (await publicClient.getTransactionReceipt({ hash: s.hash })).blockNumber })),
                );
                const file = `${DEPLOYMENTS_DIR}${chain.name}-v2.json`;
                const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
                mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
                writeFileSync(file, toJson(deploymentRecord(chain, plan, rows, previous)) + "\n");
                console.log(`written: ${file.slice(CORE.length)}`);
            }
        }
    }

    const r = await runChecks(publicClient, chain, release);
    console.log("\n" + formatChecks(chain.name, r));
    if (r.failed > 0) process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
