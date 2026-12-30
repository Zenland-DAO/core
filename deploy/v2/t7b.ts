#!/usr/bin/env node
/**
 * @fileoverview v2-plan T7b (spec D22, D23): the testnet factory `0x5823…87Fb` (test DAO 3's stack, T2c) takes this
 * build's fresh-only EscrowFactoryV2 on Sepolia, Arbitrum Sepolia and Base Sepolia, by one test DAO 3 vote.
 * Rehearsed on forks by test/typescript/v2/TestnetUpgradeFork.test.ts.
 *
 *   npx hardhat build --build-profile production
 *   node deploy/v2/t7b.ts plan                                                   # read-only: each chain's state
 *   DEPLOYER_KEY_FILE=<testnet deploy key 3> node deploy/v2/t7b.ts impl <chain>  # the implementation, from deploy key 3
 *   node deploy/v2/t7b.ts proposal --zip <n>                                     # read-only → out/t7b-proposal.sepolia.{json,md}
 *   node deploy/v2/govern.ts <state|propose|vote|queue|execute> --chain sepolia --file deploy/v2/out/t7b-proposal.sepolia.json
 *   node deploy/v2/check-chain.ts sepolia arbitrumSepolia baseSepolia            # after execute (L2s: once the bridges deliver)
 *
 * Fork rehearsal: `impl <chain> --dry-run --rpc <anvil fork>` (impersonates), `proposal --zip <n> --rpc-sepolia <anvil>
 * --rpc-arbitrumSepolia <anvil> --rpc-baseSepolia <anvil>`, then govern.ts with `--dry-run --rpc <anvil>`.
 *
 * Later upgrades of the same testnet factory reuse this file with `--step <name>` after the command (v2-plan S3d:
 * spec D24, a private order's locked text): its own records `<chain>-<step>.json`, proposal file
 * `out/<step>-proposal.sepolia.json` and proposal text (STEPS below). Without `--step` it is T7b.
 *
 * Rules this file encodes:
 * - Testnet chain ids only; the implementation comes from the testnet deploy key (config.ts TESTNET_DEPLOYER), so
 *   state.ts finds it as "factory v2 implementation deployed" and the proposal reads its address from chain state.
 * - `impl` sends nothing when this build's implementation already exists at one of the key's CREATE addresses
 *   (resumable), and checks code and SIG_DEPLOYER after sending.
 * - `proposal` refuses unless all 3 implementations exist, each factory's owner is test DAO 3's timelock (Sepolia) or
 *   its L2 alias, the live implementation isn't already this build, and `upgradeToAndCall(impl, 0x)` succeeds when
 *   simulated from that owner on its chain (a failed Base deposit can't be replayed). Then it checks the governor's
 *   own `hashProposal` against the local id.
 * - Only `upgradeToAndCall(impl, 0x)`: the proxies already hold escrow version 2 and `_initialized` (D23).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    encodeDeployData,
    encodeFunctionData,
    getContractAddress,
    http,
    parseAbi,
    parseEther,
    type Account,
    type Address,
    type PublicClient,
} from "viem";
import { buildProposal, proposalToJson, type Proposal } from "../governance/crossChain.ts";
import { MAINNET_CHAIN_IDS, TESTNET, TESTNET_CHAINS, type ChainConfig, type TestnetChainName } from "./config.ts";
import { GOVERNOR_ABI, builderChain, proposalId } from "./proposal.ts";
import { loadRelease, sameRuntime, type Release } from "./release.ts";
import { SendRefused, assertLocalRpc, loadDeployerAccount } from "./send.ts";
import { readChainState } from "./state.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));
const RECORDS = `${CORE}deploy/deployments/${TESTNET.deploymentsDir}/`;
/** Each testnet upgrade this file has run: the proposal's title and what changes (markdown lines). */
export const STEPS = {
    t7b: {
        label: "T7b",
        title: "fresh-only factory on the testnets",
        intro: "Testnet only (v2-plan T7b, test tokens). Upgrades the Zenland test factory on Sepolia, Arbitrum Sepolia and Base Sepolia to the fresh-only build (spec D23) with private offers saved on-chain for short links (D22): `publishOffer` takes an offer that isn't listed on the open market, from its seller only (audit A-28).",
        changes: [
            "- A seller can save a private offer on-chain, so its link is short (`/d/<escrow>`). It is not listed on the open market.",
            "- The v1 path is gone from the factory: no `createEscrow`, no `initializeFresh` on an existing proxy, only API-2 escrow implementations can be registered.",
        ],
    },
    s3d: {
        label: "S3d",
        title: "private orders carry their locked terms on the testnets",
        intro: "Testnet only (v2-plan S3d, test tokens). Upgrades the Zenland test factory on Sepolia, Arbitrum Sepolia and Base Sepolia to the build of spec D24: a buyer's private order may carry its terms text, locked (encrypted, the key only in the buyer's link), so its link is short.",
        changes: [
            "- `createOrder` no longer refuses a text on an order that isn't listed on the open market; it emits `OrderTermsText` for it when the text isn't empty. Open-market orders emit it as before (empty text too).",
            "- Nothing else: same functions, selectors, events, storage and escrow implementation.",
        ],
    },
} as const;
export type StepName = keyof typeof STEPS;

export const proposalFile = (step: StepName) => new URL(`./out/${step}-proposal.sepolia.json`, import.meta.url);
const proposalMd = (step: StepName) => new URL(`./out/${step}-proposal.sepolia.md`, import.meta.url);

const READ_ABI = parseAbi([
    "function owner() view returns (address)",
    "function SIG_DEPLOYER() view returns (address)",
    "function getMinDelay() view returns (uint256)",
]);
const UPGRADE = "upgradeToAndCall(address,bytes)";
const CHAIN_NAMES = Object.keys(TESTNET_CHAINS) as TestnetChainName[];

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const client = (rpc: string) => createPublicClient({ transport: http(rpc) }) as PublicClient;

/** The owner who runs the upgrade on a chain: the timelock on Sepolia, its L2 alias on Arbitrum/Base Sepolia. */
export function upgraderOf(chain: ChainConfig): Address {
    return chain.mode === "upgrade" ? chain.profile.timelock : chain.profile.timelockAlias;
}

export interface ChainView {
    chain: ChainConfig;
    liveImpl: Address;
    /** This build's implementation from the deploy key, if it exists. */
    newImpl?: Address;
    owner: Address;
    upgraded: boolean;
    deployerNonce: number;
    deployerBalance: bigint;
}

/**
 * On Arbitrum/Base Sepolia state.ts stops its scan below the proxy's nonce (33), so T7b's implementation, made later
 * by the same key, is looked for here: this build's code with this release's SIG_DEPLOYER.
 */
async function implAfterProxy(pc: PublicClient, chain: ChainConfig, release: Release, nonce: number): Promise<Address | undefined> {
    if (chain.mode !== "fresh") return undefined;
    for (let n = chain.profile.proxyNonce + 1; n < nonce; n++) {
        const address = getContractAddress({ from: chain.profile.deployer, nonce: BigInt(n) });
        if (!sameRuntime(release.EscrowFactoryV2, await pc.getCode({ address }))) continue;
        const sig = await pc.readContract({ address, abi: READ_ABI, functionName: "SIG_DEPLOYER" });
        if (same(sig, release.sigDeployer)) return address;
    }
    return undefined;
}

export async function viewChain(pc: PublicClient, chain: ChainConfig, release: Release): Promise<ChainView> {
    if ((await pc.getChainId()) !== chain.chainId) throw new SendRefused(`the RPC for ${chain.name} is another chain`);
    const state = await readChainState(pc, chain, release);
    const liveImpl = state.proxy.implementation!;
    const owner = await pc.readContract({ address: chain.profile.factoryProxy, abi: READ_ABI, functionName: "owner" });
    const upgraded = sameRuntime(release.EscrowFactoryV2, await pc.getCode({ address: liveImpl }));
    return {
        chain,
        liveImpl,
        newImpl: upgraded ? liveImpl : (state.factoryImpl?.address ?? (await implAfterProxy(pc, chain, release, state.nonce))),
        owner,
        upgraded,
        deployerNonce: state.nonce,
        deployerBalance: await pc.getBalance({ address: chain.profile.deployer }),
    };
}

/** The proposal's input: one plain upgrade per chain. Pure. */
export function t7bInput(views: ChainView[], zip: number, step: StepName = "t7b") {
    const text = STEPS[step];
    for (const v of views) {
        if (!v.newImpl) throw new SendRefused(`${v.chain.name}: this build's implementation isn't deployed yet (t7b.ts impl ${v.chain.name})`);
        if (v.upgraded) throw new SendRefused(`${v.chain.name}: already runs this build (${v.liveImpl})`);
        if (!same(v.owner, upgraderOf(v.chain))) throw new SendRefused(`${v.chain.name}: factory owner is ${v.owner}, not ${upgraderOf(v.chain)}`);
    }
    const proxy = TESTNET.factoryProxy;
    const list = views.map((v) => `- ${v.chain.name}: ${v.liveImpl} → ${v.newImpl}`).join("\n");
    const summary = [
        text.intro,
        "",
        "## What changes",
        "",
        ...text.changes,
        "",
        "## What stays",
        "",
        `- The factory address ${proxy} on all three, its owner (this test DAO's timelock on Sepolia, its L2 alias ${TESTNET.timelockAlias} on the L2s), fees, tokens, seller accept times, escrow version 2 and every existing escrow.`,
        "- Storage: no initializer runs (`upgradeToAndCall(impl, 0x)`); every slot is unchanged, checked on forks of all three chains.",
        "",
        "## Implementations",
        "",
        `Deployed by the testnet deploy key ${TESTNET.deployer}.`,
        "",
        list,
    ].join("\n");
    return {
        network: "sepolia" as const,
        timelock: TESTNET.timelock,
        title: `ZIP-${String(zip).padStart(3, "0")} (test): ${text.title}`,
        summary,
        actions: views.map((v) => ({ chain: builderChain(v.chain.name), target: proxy, signature: UPGRADE, args: [v.newImpl!, "0x"] })),
    };
}

/** Simulates each chain's upgrade from its owner (eth_call). Throws on the first that would revert. */
export async function simulateUpgrades(views: ChainView[], clients: Record<string, PublicClient>): Promise<void> {
    for (const v of views) {
        const data = encodeFunctionData({ abi: parseAbi([`function ${UPGRADE}`]), args: [v.newImpl!, "0x"] });
        try {
            await clients[v.chain.name].call({ account: upgraderOf(v.chain), to: TESTNET.factoryProxy, data });
        } catch (e) {
            throw new SendRefused(`${v.chain.name}: upgradeToAndCall from ${upgraderOf(v.chain)} would revert: ${(e as Error).message.split("\n")[0]}`);
        }
    }
}

function opts(args: string[]) {
    const get = (name: string) => {
        const i = args.indexOf(name);
        return i >= 0 ? args[i + 1] : undefined;
    };
    return { get, has: (name: string) => args.includes(name) };
}

function stepArg(args: string[]): StepName {
    const name = opts(args).get("--step") ?? "t7b";
    if (!(name in STEPS)) throw new SendRefused(`--step must be one of ${Object.keys(STEPS).join(", ")}`);
    return name as StepName;
}

function chainArg(name: string | undefined): ChainConfig {
    const c = (TESTNET_CHAINS as Record<string, ChainConfig>)[name ?? ""];
    if (!c) throw new SendRefused(`chain must be one of ${CHAIN_NAMES.join(", ")}`);
    return c;
}

async function cmdPlan(release: Release) {
    for (const name of CHAIN_NAMES) {
        const v = await viewChain(client(TESTNET_CHAINS[name].rpc), TESTNET_CHAINS[name], release);
        console.log(
            `${name}: live implementation ${v.liveImpl}${v.upgraded ? " (this build: done)" : ""}; this build's ${v.newImpl ?? "not deployed"}; ` +
                `owner ${v.owner}; deploy key nonce ${v.deployerNonce}, ${Number(v.deployerBalance) / 1e18} ETH`,
        );
    }
}

async function cmdImpl(release: Release, args: string[]) {
    const o = opts(args);
    const chain = chainArg(args[0]);
    const dryRun = o.has("--dry-run");
    const rpc = o.get("--rpc") ?? chain.rpc;
    if (dryRun || o.get("--rpc")) assertLocalRpc(rpc);
    const pc = client(rpc);
    const chainId = await pc.getChainId();
    if (chainId !== chain.chainId || MAINNET_CHAIN_IDS.has(chainId)) throw new SendRefused(`${rpc} is chain ${chainId}, not ${chain.name}`);
    const v = await viewChain(pc, chain, release);
    if (v.newImpl) {
        console.log(`${chain.name}: this build's implementation exists at ${v.newImpl}${v.upgraded ? " and the factory runs it" : ""}; nothing to send`);
        return;
    }
    const from = chain.profile.deployer;
    const data = encodeDeployData({ abi: release.EscrowFactoryV2.abi, bytecode: release.EscrowFactoryV2.bytecode, args: [release.sigDeployer] });
    const nonce = await pc.getTransactionCount({ address: from, blockTag: "pending" });
    const expected = getContractAddress({ from, nonce: BigInt(nonce) });
    const gas = ((await pc.estimateGas({ account: from, data })) * 120n) / 100n;
    console.log(`${chain.name}: EscrowFactoryV2(${release.sigDeployer}) from ${from} at nonce ${nonce} → ${expected}, gas ${gas}`);

    let account: Account | Address = from;
    if (dryRun) {
        await pc.request({ method: "anvil_impersonateAccount" as any, params: [from] as any });
        await pc.request({ method: "anvil_setBalance" as any, params: [from, `0x${parseEther("1").toString(16)}`] as any });
    } else {
        const keyFile = process.env.DEPLOYER_KEY_FILE;
        if (!keyFile) throw new SendRefused(`set DEPLOYER_KEY_FILE to the key file of ${from} (outside every repo)`);
        account = loadDeployerAccount(keyFile, from);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ok = (await rl.question(`Type "${chain.name}" to send it: `)).trim() === chain.name;
        rl.close();
        if (!ok) throw new SendRefused("not confirmed: nothing sent");
    }
    const wallet = createWalletClient({
        account,
        chain: { id: chain.chainId, name: chain.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
        transport: http(rpc),
    });
    const hash = await wallet.sendTransaction({ account, chain: wallet.chain, data, gas, nonce } as any);
    const receipt = await pc.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success" || !same(receipt.contractAddress ?? undefined, expected)) throw new SendRefused(`${hash} failed or made ${receipt.contractAddress}`);
    const code = await pc.getCode({ address: expected });
    const sig = await pc.readContract({ address: expected, abi: READ_ABI, functionName: "SIG_DEPLOYER" });
    if (!sameRuntime(release.EscrowFactoryV2, code) || !same(sig, release.sigDeployer)) throw new SendRefused(`${expected}: code or SIG_DEPLOYER differ from this build`);
    console.log(`${chain.name}: ${expected} in ${hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed}`);
    if (dryRun) return;
    const step = stepArg(args);
    const file = `${RECORDS}${chain.name}-${step}.json`;
    const record = { step: STEPS[step].label, factoryProxy: TESTNET.factoryProxy, implementation: expected, deployer: from, nonce, hash, block: receipt.blockNumber.toString() };
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
    console.log(`written ${file}`);
}

async function cmdProposal(release: Release, args: string[]) {
    const o = opts(args);
    const zip = Number(o.get("--zip"));
    if (!Number.isInteger(zip) || zip < 1) throw new SendRefused("usage: t7b.ts proposal --zip <n> [--rpc-<chain> <url> ...]");
    const clients: Record<string, PublicClient> = {};
    for (const name of CHAIN_NAMES) {
        const rpc = o.get(`--rpc-${name}`);
        if (rpc) assertLocalRpc(rpc);
        clients[name] = client(rpc ?? TESTNET_CHAINS[name].rpc);
    }
    const views = await Promise.all(CHAIN_NAMES.map((n) => viewChain(clients[n], TESTNET_CHAINS[n], release)));
    const step = stepArg(args);
    const input = t7bInput(views, zip, step);
    await simulateUpgrades(views, clients);

    const sepolia = clients.sepolia;
    const { governor: GOVERNOR, timelock: TIMELOCK } = TESTNET;
    const governorTimelock = await sepolia.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: "timelock" });
    if (!same(governorTimelock, TIMELOCK)) throw new SendRefused(`governor ${GOVERNOR}'s timelock is ${governorTimelock}`);
    const proposal: Proposal = buildProposal(input, { timelock: TIMELOCK });
    const id = proposalId(proposal);
    const g = proposal.governor;
    const hashed = await sepolia.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: "hashProposal", args: [g.targets, g.values, g.calldatas, proposal.descriptionHash] });
    if (hashed !== id) throw new SendRefused(`governor's hashProposal ${hashed} ≠ local id ${id}`);
    const calls = {
        propose: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "propose", args: [g.targets, g.values, g.calldatas, g.description] }),
        voteFor: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "castVote", args: [id, 1] }),
        queue: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "queue", args: [g.targets, g.values, g.calldatas, proposal.descriptionHash] }),
        execute: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "execute", args: [g.targets, g.values, g.calldatas, proposal.descriptionHash] }),
    };
    const read = (fn: "votingDelay" | "votingPeriod" | "proposalThreshold") => sepolia.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: fn });
    const timing = {
        votingDelay: await read("votingDelay"),
        votingPeriod: await read("votingPeriod"),
        proposalThreshold: await read("proposalThreshold"),
        timelockDelay: await sepolia.readContract({ address: TIMELOCK, abi: READ_ABI, functionName: "getMinDelay" }),
    };
    mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
    writeFileSync(proposalFile(step), proposalToJson({ ...proposal, proposalId: id, calls, timing } as unknown as Proposal) + "\n");
    const md = [
        g.description,
        "---",
        "",
        `Governor ${GOVERNOR} (timelock ${TIMELOCK}). Proposal id ${id}. Execute attaches ${proposal.executeValueWei} wei (the Arbitrum ticket).`,
        `Voting delay ${timing.votingDelay} s, vote ${timing.votingPeriod} s, timelock ${timing.timelockDelay} s.`,
        `\`node deploy/v2/govern.ts <state|propose|vote|queue|execute> --chain sepolia --file deploy/v2/out/${step}-proposal.sepolia.json\``,
        "",
    ].join("\n");
    writeFileSync(proposalMd(step), md);
    console.log(g.description);
    console.log(`proposal id ${id}; ${proposal.messages.length} timelock calls; execute value ${proposal.executeValueWei} wei; written ${fileURLToPath(proposalFile(step))}`);
}

async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    const release = loadRelease({ deployer: TESTNET.deployer });
    if (cmd === "plan") return cmdPlan(release);
    if (cmd === "impl") return cmdImpl(release, rest);
    if (cmd === "proposal") return cmdProposal(release, rest);
    throw new SendRefused("usage: t7b.ts <plan | impl <chain> [--dry-run --rpc <anvil>] | proposal --zip <n> [--rpc-<chain> <anvil>]> [--step t7b|s3d]");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
