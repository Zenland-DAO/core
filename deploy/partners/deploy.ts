/**
 * @fileoverview The partner contracts on one chain (spec §8): plan and check read the chain only; send deploys what is
 * missing, one chain at a time.
 *
 *   npx hardhat build --build-profile production
 *   node deploy/partners/deploy.ts plan  <chain> [--rpc <url>]     # chain: ethereum, arbitrum, base, polygon,
 *   node deploy/partners/deploy.ts check <chain> [--rpc <url>]     #        sepolia, arbitrumSepolia, baseSepolia
 *   DEPLOYER_KEY_FILE=<launch key's file> node deploy/partners/deploy.ts send <ethereum|arbitrum|base> [--rpc <url>]
 *   TESTNET_KEY_FILE=<test key's file>    node deploy/partners/deploy.ts send <testnet> [--rpc <url>]
 *   npx hardhat build                                              # back to the test build
 *
 * Who may send (config.ts): on Ethereum, Arbitrum and Base only the v2 launch key, and only after typing the chain's
 * name; on Polygon nobody (that key's nonces there still place the factory); on the testnets any key but the launch key
 * and the v1 deployer. plan and check refuse where the v2 factory doesn't exist (config.ts resolvePayoutsOwner).
 * A send on a real chain writes <chain>-partners.json, next to that chain's v2 record under deploy/deployments/; a
 * local node (127.0.0.1) never writes one. A send cut half-way is resumed by the same command: the plan holds only what
 * is missing.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ChainConfig } from "../v2/config.ts";
import { readTestKey } from "../v2/testnet.ts";
import { assertMainnetSend, assertSenderAllowed, isMainnet, MAINNET_SEND_CHAIN_IDS, partnersChain, resolvePayoutsOwner } from "./config.ts";
import { formatPartnersChecks, runPartnersChecks } from "./check.ts";
import { executePartnersPlan, type PartnersSent } from "./execute.ts";
import { formatPartnersPlan, loadPartnersRelease, planPartners, type PartnersPlan } from "./plan.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));

/** The key file a chain's `send` reads. Checked before any network call, so a wrong key never gets near a chain. */
export function sendAccount(chain: ChainConfig, env: Record<string, string | undefined> = process.env) {
    if (isMainnet(chain) && !MAINNET_SEND_CHAIN_IDS.has(chain.chainId)) throw new Error(`${chain.name}: partner contracts are not sent there: refused`);
    const variable = isMainnet(chain) ? "DEPLOYER_KEY_FILE" : "TESTNET_KEY_FILE";
    const keyFile = env[variable];
    if (!keyFile || !existsSync(keyFile)) throw new Error(`set ${variable} to the key's JSON file (outside every repo)`);
    const account = privateKeyToAccount(readTestKey(keyFile));
    if (isMainnet(chain)) assertMainnetSend(account.address, chain.chainId);
    assertSenderAllowed(account.address, chain.chainId);
    return account;
}

/** What goes to deploy/deployments/: addresses, transactions and the blocks the SDK and the monthly script start from. */
export function partnersRecord(chain: ChainConfig, plan: PartnersPlan, sent: (Pick<PartnersSent, "tx" | "hash" | "block"> & { time: string })[], previous?: any) {
    const txs = [...(previous?.sent ?? []), ...sent.map((s) => ({ label: s.tx.label, creates: s.tx.creates, hash: s.hash, block: s.block.toString(), time: s.time }))];
    const of = (address?: string) => txs.find((t) => t.creates === address);
    return {
        chainId: chain.chainId,
        owner: plan.owner,
        partnerCodes: plan.codes ?? null,
        ...(plan.codes ? { partnerCodesStartBlock: of(plan.codes)?.block, partnerCodesDeployedAt: of(plan.codes)?.time } : {}),
        partnerPayouts: plan.payouts,
        partnerPayoutsStartBlock: of(plan.payouts)?.block,
        sent: txs,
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

async function main() {
    const args = process.argv.slice(2);
    const rpcFlag = args.indexOf("--rpc");
    const rpcOverride = rpcFlag >= 0 ? args.splice(rpcFlag, 2)[1] : undefined;
    const [cmd, name] = args;
    if (!["plan", "check", "send"].includes(cmd ?? "") || !name) throw new Error("usage: deploy.ts plan|check|send <chain> [--rpc <url>]");
    const chain = partnersChain(name);
    const account = cmd === "send" ? sendAccount(chain) : undefined;
    const rpc = rpcOverride ?? chain.rpc;
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(rpc).hostname);
    const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await client.getChainId();
    if (chainId !== chain.chainId) throw new Error(`RPC is on chain ${chainId}, not ${chain.name} (${chain.chainId}): refused`);
    const release = loadPartnersRelease();

    if (cmd === "check") {
        const r = await runPartnersChecks(client, chain, release);
        console.log(formatPartnersChecks(chain.name, r));
        process.exit(r.allOk ? 0 : 1);
    }

    const owner = await resolvePayoutsOwner(client, chain);
    const plan = await planPartners(client, chain, owner, release);
    console.log(formatPartnersPlan(plan));
    if (!account) return;

    const balance = await client.getBalance({ address: account.address });
    console.log(`  from ${account.address}, balance ${formatEther(balance)} ${chain.nativeSymbol}, nonce ${await client.getTransactionCount({ address: account.address })}`);
    if (plan.txs.length > 0 && isMainnet(chain) && !(await confirm(`Type "${chain.name}" to send these ${plan.txs.length} transactions: `, chain.name))) {
        throw new Error("not confirmed: nothing sent");
    }
    const viemChain = { id: chain.chainId, name: chain.name, nativeCurrency: { name: chain.nativeSymbol, symbol: chain.nativeSymbol, decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
    const walletClient = createWalletClient({ account, chain: viemChain, transport: http(rpc) });
    const sent: PartnersSent[] = [];
    try {
        await executePartnersPlan(plan, { publicClient: client, walletClient: walletClient as any, sender: account.address }, console.log, sent);
    } finally {
        // Whatever was sent before a stop is recorded, so its hash and block aren't lost; the same command resumes.
        console.log(`  sent ${sent.length} of ${plan.txs.length}, fees ${formatEther(sent.reduce((a, s) => a + s.feeWei, 0n))} ${chain.nativeSymbol} (Base: plus the L1 data fee)`);
        if (!local && sent.length > 0) await writeRecord(client, chain, plan, sent);
    }

    const r = await runPartnersChecks(client, chain, release);
    console.log(formatPartnersChecks(chain.name, r));
    process.exit(r.allOk ? 0 : 1);
}

async function writeRecord(client: PublicClient, chain: ChainConfig, plan: PartnersPlan, sent: PartnersSent[]) {
    const dir = `deploy/deployments/${chain.profile.deploymentsDir ? `${chain.profile.deploymentsDir}/` : ""}`;
    const file = `${dir}${chain.name}-partners.json`;
    const rows = await Promise.all(
        sent.map(async (s) => ({ ...s, time: new Date(Number((await client.getBlock({ blockNumber: s.block })).timestamp) * 1000).toISOString().replace(".000", "") })),
    );
    const previous = existsSync(`${CORE}${file}`) ? JSON.parse(readFileSync(`${CORE}${file}`, "utf8")) : undefined;
    mkdirSync(`${CORE}${dir}`, { recursive: true });
    writeFileSync(`${CORE}${file}`, JSON.stringify(partnersRecord(chain, plan, rows, previous), null, 2) + "\n");
    console.log(`addresses → ${file}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
