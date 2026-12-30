#!/usr/bin/env node
/**
 * @fileoverview The cross-chain governance rehearsal on testnets (see docs/v2-spec.md): one proposal,
 * built by deploy/governance/crossChain.ts, executed by a timelock on Sepolia, reaching Arbitrum Sepolia through the
 * retryable-ticket Inbox and Base Sepolia through the OptimismPortal, and run there from the timelock's L2 alias, which
 * owns the factory and FeeManager as the Zenland DAO's alias will on Arbitrum and Base.
 *
 *   npx hardhat build --build-profile production
 *   TESTNET_KEY_FILE=<key json> node deploy/v2/rehearsal.ts dry-run --sepolia <anvil url> --arbitrum <anvil url> --base <anvil url>
 *   TESTNET_KEY_FILE=<key json> node deploy/v2/rehearsal.ts timelock     Sepolia: the rehearsal timelock (3 txs)
 *   TESTNET_KEY_FILE=<key json> node deploy/v2/testnet.ts send arbitrumSepolia; … send baseSepolia
 *   TESTNET_KEY_FILE=<key json> node deploy/v2/rehearsal.ts propose      Sepolia: scheduleBatch, wait, executeBatch
 *   node deploy/v2/rehearsal.ts watch                                    read-only: waits for both L2s, records it
 *
 * Rules this file encodes:
 * - The timelock is the DAO's own `DAOTimelock` code behind an ERC1967Proxy, minimum delay 60 s, executor = anyone,
 *   proposer and admin = the test key (on mainnet: the governor). Its address goes to deploy/deployments/
 *   sepolia-rehearsal.json; the L2 stacks (testnet.ts) are owned by its alias, so the timelock comes first.
 * - Before `propose` sends anything, every L2 call is simulated from the alias on its L2 (and must stay within its
 *   gas limit), and refused from the test key and from the unaliased timelock: a Base deposit that fails is not
 *   replayable.
 * - The proposal: on each L2, `FeeManager.addWhitelistedToken(tUSDC, …)` and `factory.setImplementationSemver(2,
 *   "2.0.0")`, the kind of calls the DAO will make. Mainnet's default gas and fee assumptions (crossChain.ts DEFAULTS).
 * - Only testnet chain ids; the test key never signs on a mainnet chain.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    decodeEventLog,
    encodeDeployData,
    encodeFunctionData,
    formatEther,
    getAddress,
    http,
    keccak256,
    parseAbi,
    toBytes,
    zeroHash,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { SEPOLIA_BRIDGE, buildProposal, l1ToL2Alias, type Proposal, type ProposalInput } from "../governance/crossChain.ts";
import { executePlan } from "./execute.ts";
import { toJson } from "./plan.ts";
import { createAddress, loadRelease, type Release } from "./release.ts";
import {
    REHEARSAL_FILE,
    TESTNETS,
    TEST_DEPLOYER,
    afterRehearsal,
    buildTestnetPlan,
    checkTestnet,
    readTestKey,
    testUsdcConfig,
    type TestnetStack,
} from "./testnet.ts";
import { V2_VERSION } from "./config.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));
const MAINNET_CHAIN_IDS = new Set([1, 42161, 8453, 137]);
export const MIN_DELAY = 60n;
const L2S = ["arbitrumSepolia", "baseSepolia"] as const;
type L2 = (typeof L2S)[number];
const BRIDGE_CHAIN: Record<L2, "arbitrum" | "base"> = { arbitrumSepolia: "arbitrum", baseSepolia: "base" };

const TIMELOCK_ABI = parseAbi([
    "function initialize(uint256 minDelay, address admin)",
    "function grantRole(bytes32 role, address account)",
    "function hasRole(bytes32 role, address account) view returns (bool)",
    "function getMinDelay() view returns (uint256)",
    "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
    "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
    "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
    "function isOperationReady(bytes32 id) view returns (bool)",
    "function isOperationDone(bytes32 id) view returns (bool)",
]);
const L2_ABI = parseAbi([
    "function implementationSemver(uint256) view returns (string)",
    "function getTokenConfig(address) view returns ((bool isWhitelisted, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee))",
    "function owner() view returns (address)",
    "event TokenWhitelisted(address indexed token, uint256 minimum)",
    "event ImplementationSemverSet(uint256 indexed version, string semver)",
]);
/** The L1 events that show a message left for each L2 (Arbitrum: the Bridge; Base: the portal). */
const L1_EVENTS = parseAbi([
    "event MessageDelivered(uint256 indexed messageIndex, bytes32 indexed beforeInboxAcc, address inbox, uint8 kind, address sender, bytes32 messageDataHash, uint256 baseFeeL1, uint64 timestamp)",
    "event TransactionDeposited(address indexed from, address indexed to, uint256 indexed version, bytes opaqueData)",
]);

type Clients = { pub: PublicClient; wallet: ReturnType<typeof createWalletClient>; account: PrivateKeyAccount };

function chainOf(id: number, name: string, rpc: string) {
    return { id, name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
}

async function connect(name: keyof typeof TESTNETS, rpc: string, account?: PrivateKeyAccount) {
    const net = TESTNETS[name];
    const pub = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const id = await pub.getChainId();
    if (MAINNET_CHAIN_IDS.has(id) || id !== net.chainId) throw new Error(`RPC is on chain ${id}, not ${name} (${net.chainId}): refused`);
    const wallet = createWalletClient({ account, chain: chainOf(id, name, rpc), transport: http(rpc) });
    return { pub, wallet, account: account! } as Clients;
}

function testAccount(): PrivateKeyAccount {
    const keyFile = process.env.TESTNET_KEY_FILE;
    if (!keyFile || !existsSync(keyFile)) throw new Error("set TESTNET_KEY_FILE to the test key's JSON file (outside every repo)");
    const account = privateKeyToAccount(readTestKey(keyFile));
    if (getAddress(account.address) !== getAddress(TEST_DEPLOYER)) throw new Error(`key file is for ${account.address}, not the test key`);
    return account;
}

/** Simulate, estimate (+25 %), send, wait; refuses to send what would revert. Counts the nonce itself (lagging RPCs). */
async function send(c: Clients, nonce: number, label: string, tx: { to?: Address; data: Hex; value?: bigint }, log = console.log) {
    const value = tx.value ?? 0n;
    try {
        await c.pub.call({ account: c.account.address, to: tx.to, data: tx.data, value });
    } catch (e) {
        throw new Error(`${label} would revert, not sent: ${(e as Error).message.split("\n")[0]}`);
    }
    const gas = ((await c.pub.estimateGas({ account: c.account.address, to: tx.to, data: tx.data, value })) * 125n) / 100n;
    const hash = await c.wallet.sendTransaction({ account: c.account, chain: c.wallet.chain, to: tx.to, data: tx.data, value, nonce, gas } as any);
    const receipt = await c.pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
    log(`  sent nonce ${nonce}: ${label} (gas ${receipt.gasUsed}) ${hash}`);
    return receipt;
}

// ─────────────────────────────── the timelock ───────────────────────────────

function timelockArtifact(): { abi: Abi; bytecode: Hex } {
    return JSON.parse(readFileSync(`${CORE}artifacts/contracts/dao/DAOTimelock.sol/DAOTimelock.json`, "utf8"));
}

export interface Rehearsal {
    timelock: Address;
    implementation: Address;
    alias: Address;
    minDelay: string;
    deployTxs?: Hex[];
    proposal?: {
        operationId: Hex;
        descriptionHash: Hex;
        executeValueWei: string;
        scheduleTx: Hex;
        executeTx: Hex;
        executeBlock: string;
        executedAt: number;
        l2StartBlocks: Record<L2, string>;
        l1Messages: string[];
    };
    l2?: Partial<Record<L2, { tx: Hex; from: Address; type: string; block: string; secondsAfterExecute: number; calls: string[] }>>;
}

/** DAOTimelock implementation, ERC1967Proxy(impl, initialize(60 s, test key)), grantRole(PROPOSER, test key). */
export async function deployTimelock(c: Clients, release: Release, log = console.log): Promise<Rehearsal> {
    let nonce = await c.pub.getTransactionCount({ address: c.account.address, blockTag: "pending" });
    const art = timelockArtifact();
    const implementation = createAddress(nonce, c.account.address);
    const timelock = createAddress(nonce + 1, c.account.address);
    const hashes: Hex[] = [];
    hashes.push((await send(c, nonce++, "DAOTimelock implementation", { data: art.bytecode }, log)).transactionHash);
    const init = encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "initialize", args: [MIN_DELAY, c.account.address] });
    const proxyData = encodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, args: [implementation, init] });
    hashes.push((await send(c, nonce++, `ERC1967Proxy(DAOTimelock, initialize(${MIN_DELAY} s, test key)) → ${timelock}`, { data: proxyData }, log)).transactionHash);
    const proposer = keccak256(toBytes("PROPOSER_ROLE")); // a constant; not read back (public RPCs lag a block)
    const grant = encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "grantRole", args: [proposer, c.account.address] });
    hashes.push((await send(c, nonce++, "timelock.grantRole(PROPOSER_ROLE, test key)", { to: timelock, data: grant }, log)).transactionHash);
    return { timelock, implementation, alias: l1ToL2Alias(timelock), minDelay: MIN_DELAY.toString(), deployTxs: hashes };
}

// ─────────────────────────────── the proposal ───────────────────────────────

/**
 * The rehearsal's proposal. The one that ran is recorded in deploy/deployments/sepolia-rehearsal.json; its summary was
 * worded differently, so its hash differs from what this builds.
 */
export function rehearsalInput(timelock: Address, stacks: Record<L2, TestnetStack>): ProposalInput {
    const actions: ProposalInput["actions"] = [];
    for (const l2 of L2S) {
        const s = stacks[l2];
        const t = testUsdcConfig(s.testUsdc);
        actions.push({
            chain: BRIDGE_CHAIN[l2],
            target: s.feeManager,
            signature: "addWhitelistedToken(address,uint256,uint256,uint256,uint256)",
            args: [t.address, t.minimum.toString(), t.feeBps.toString(), t.minFee.toString(), t.maxFee.toString()],
        });
        actions.push({ chain: BRIDGE_CHAIN[l2], target: s.factory, signature: "setImplementationSemver(uint256,string)", args: [V2_VERSION.toString(), "2.0.0"] });
    }
    return {
        network: "sepolia",
        timelock,
        title: "Rehearsal (testnet): whitelist tUSDC and label escrow v2 on Arbitrum Sepolia and Base Sepolia",
        summary: "One proposal from a Sepolia timelock reaches both L2s through their own bridges.",
        actions,
    };
}

/**
 * Every L2 call, simulated on its L2: it must pass from the alias within its gas limit, and revert from the test key
 * and from the timelock's own (unaliased) address. Throws on the first surprise.
 */
export async function preflight(proposal: Proposal, timelock: Address, l2Clients: Record<L2, PublicClient>, log = console.log) {
    for (const m of proposal.messages) {
        const l2 = L2S.find((n) => BRIDGE_CHAIN[n] === m.chain);
        if (!l2) throw new Error(`unexpected chain ${m.chain} in the rehearsal`);
        const pub = l2Clients[l2];
        for (const call of m.l2.calls) {
            const gas = await pub.estimateGas({ account: m.l2.sender, to: call.target, data: call.data });
            if (gas * 10n > m.l2.gasLimit! * 8n) throw new Error(`${l2}: ${call.text} needs ${gas} gas, too close to the limit ${m.l2.gasLimit}`);
            for (const stranger of [TEST_DEPLOYER, timelock]) {
                const ok = await pub.call({ account: stranger, to: call.target, data: call.data }).then(() => true, () => false);
                if (ok) throw new Error(`${l2}: ${call.text} would also pass from ${stranger}: the alias isn't the only owner`);
            }
            log(`  preflight ${l2}: ${call.text}: ok from the alias (${gas} gas of ${m.l2.gasLimit}), refused from the test key and the unaliased timelock`);
        }
    }
}

/** scheduleBatch → wait the delay → executeBatch with the tickets' ETH. Returns what happened on L1. */
export async function runProposal(c: Clients, timelock: Address, proposal: Proposal, wait: (ms: number) => Promise<void>, log = console.log) {
    const { targets, values, calldatas } = proposal.governor;
    const salt = proposal.descriptionHash;
    const id = (await c.pub.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hashOperationBatch", args: [targets, values, calldatas, zeroHash, salt] })) as Hex;
    let nonce = await c.pub.getTransactionCount({ address: c.account.address, blockTag: "pending" });
    const schedule = encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "scheduleBatch", args: [targets, values, calldatas, zeroHash, salt, MIN_DELAY] });
    const scheduled = await send(c, nonce++, `timelock.scheduleBatch(${targets.length} calls, delay ${MIN_DELAY} s) id ${id}`, { to: timelock, data: schedule }, log);
    for (let i = 0; i < 40; i++) {
        await wait(15_000);
        if (await c.pub.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "isOperationReady", args: [id] })) break;
    }
    const execute = encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "executeBatch", args: [targets, values, calldatas, zeroHash, salt] });
    const executed = await send(c, nonce++, `timelock.executeBatch(…) with ${formatEther(proposal.executeValueWei)} ETH`, { to: timelock, data: execute, value: proposal.executeValueWei }, log);

    // What left for the L2s: Arbitrum's Bridge.MessageDelivered and Base's TransactionDeposited, both from the alias.
    const alias = l1ToL2Alias(timelock);
    const l1Messages: string[] = [];
    for (const lg of executed.logs) {
        try {
            const ev = decodeEventLog({ abi: L1_EVENTS, data: lg.data, topics: lg.topics });
            if (ev.eventName === "MessageDelivered" && getAddress(lg.address) === getAddress(SEPOLIA_BRIDGE.arbitrumBridge)) {
                if (getAddress(ev.args.sender) !== alias) throw new Error(`Arbitrum message sender ${ev.args.sender}, want the alias ${alias}`);
                l1Messages.push(`Arbitrum Sepolia: message #${ev.args.messageIndex}, kind ${ev.args.kind}, sender ${ev.args.sender}`);
            }
            if (ev.eventName === "TransactionDeposited" && getAddress(lg.address) === getAddress(SEPOLIA_BRIDGE.baseOptimismPortal)) {
                if (getAddress(ev.args.from) !== alias) throw new Error(`Base deposit from ${ev.args.from}, want the alias ${alias}`);
                l1Messages.push(`Base Sepolia: deposit from ${ev.args.from} to ${ev.args.to}`);
            }
        } catch (e) {
            if ((e as Error).message.includes("want the alias")) throw e;
        }
    }
    const want = proposal.messages.length;
    if (l1Messages.length !== want) throw new Error(`executeBatch emitted ${l1Messages.length} bridge messages, want ${want}`);
    const block = await c.pub.getBlock({ blockNumber: executed.blockNumber });
    return { operationId: id, scheduleTx: scheduled.transactionHash, executeTx: executed.transactionHash, executeBlock: executed.blockNumber, executedAt: Number(block.timestamp), l1Messages };
}

// ─────────────────────────────── the L2 side ───────────────────────────────

/** Has the proposal's effect arrived on this L2? */
async function arrived(pub: PublicClient, s: TestnetStack): Promise<boolean> {
    const semver = await pub.readContract({ address: s.factory, abi: L2_ABI, functionName: "implementationSemver", args: [V2_VERSION] });
    const cfg = await pub.readContract({ address: s.feeManager, abi: L2_ABI, functionName: "getTokenConfig", args: [s.testUsdc] });
    return semver === "2.0.0" && cfg.isWhitelisted;
}

/** Finds the L2 transactions that ran the calls (by their events) and who sent them. */
async function findL2Txs(pub: PublicClient, s: TestnetStack, fromBlock: bigint) {
    const latest = await pub.getBlockNumber();
    const found: { tx: Hex; block: bigint; what: string }[] = [];
    for (let from = fromBlock; from <= latest && found.length < 2; from += 5000n) {
        const to = from + 4999n > latest ? latest : from + 4999n;
        const logs = await pub.getLogs({ address: [s.feeManager, s.factory], events: [L2_ABI[3], L2_ABI[4]] as any, fromBlock: from, toBlock: to });
        for (const lg of logs as any[]) found.push({ tx: lg.transactionHash, block: lg.blockNumber, what: `${lg.eventName} at ${lg.address}` });
    }
    const out = [];
    for (const f of found) {
        // Raw request: viem doesn't know Arbitrum's retry tx type (0x68) or OP's deposit type (0x7e).
        const raw = (await pub.request({ method: "eth_getTransactionByHash" as any, params: [f.tx] as any })) as { from: Address; type: string };
        out.push({ ...f, from: getAddress(raw.from), type: raw.type });
    }
    return out;
}

// ─────────────────────────────── CLI ───────────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function readRehearsal(): Rehearsal {
    if (!existsSync(REHEARSAL_FILE)) throw new Error("no rehearsal timelock yet: node deploy/v2/rehearsal.ts timelock");
    return JSON.parse(readFileSync(REHEARSAL_FILE, "utf8"));
}
const writeRehearsal = (r: Rehearsal) => writeFileSync(REHEARSAL_FILE, toJson(r) + "\n");

function l2Stacks(release: Release, alias: Address): Record<L2, TestnetStack> {
    return Object.fromEntries(L2S.map((n) => [n, buildTestnetPlan(TESTNETS[n], release, TEST_DEPLOYER, alias).stack])) as Record<L2, TestnetStack>;
}

async function main() {
    const args = process.argv.slice(2);
    const flag = (name: string) => {
        const i = args.indexOf(name);
        return i >= 0 ? args.splice(i, 2)[1] : undefined;
    };
    const rpcs = { sepolia: flag("--sepolia"), arbitrumSepolia: flag("--arbitrum"), baseSepolia: flag("--base") };
    const [cmd] = args;
    const release = loadRelease();

    if (cmd === "dry-run") {
        // Everything on anvil forks: timelock, both L2 stacks, the proposal on L1 (bridge events checked), then each L2
        // call replayed from the impersonated alias, as the bridges would deliver it.
        if (!rpcs.sepolia || !rpcs.arbitrumSepolia || !rpcs.baseSepolia) throw new Error("dry-run needs --sepolia, --arbitrum and --base anvil URLs");
        const account = testAccount();
        for (const [name, rpc] of Object.entries(rpcs)) {
            const pub = createPublicClient({ transport: http(rpc!) });
            await pub.request({ method: "anvil_setBalance" as any, params: [TEST_DEPLOYER, "0x8ac7230489e80000"] as any });
            console.log(`${name}: fork at ${rpc}`);
        }
        const l1 = await connect("sepolia", rpcs.sepolia, account);
        const r = await deployTimelock(l1, release);
        console.log(`timelock ${r.timelock}, alias ${r.alias}`);
        const l2c = {} as Record<L2, PublicClient>;
        const stacks = {} as Record<L2, TestnetStack>;
        for (const n of L2S) {
            const c = await connect(n, rpcs[n]!, account);
            const plan = buildTestnetPlan(TESTNETS[n], release, TEST_DEPLOYER, r.alias);
            await executePlan(plan, { publicClient: c.pub, walletClient: c.wallet as any, account }, { log: console.log });
            const chk = await checkTestnet(c.pub, plan.stack, release);
            for (const l of chk.lines.filter((l) => !l.ok)) console.log(`  FAIL ${n}: ${l.what}: ${l.detail}`);
            console.log(`${n}: stack ${chk.allOk ? "ok" : "FAILED"} (${chk.lines.length - chk.failed}/${chk.lines.length})`);
            if (!chk.allOk) process.exit(1);
            l2c[n] = c.pub;
            stacks[n] = plan.stack;
        }
        const proposal = buildProposal(rehearsalInput(r.timelock, stacks));
        await preflight(proposal, r.timelock, l2c);
        const res = await runProposal(l1, r.timelock, proposal, async () => {
            await l1.pub.request({ method: "evm_increaseTime" as any, params: [Number(MIN_DELAY) + 1] as any });
            await l1.pub.request({ method: "evm_mine" as any, params: [] as any });
        });
        for (const m of res.l1Messages) console.log(`  L1 → ${m}`);
        for (const m of proposal.messages) {
            const n = L2S.find((x) => BRIDGE_CHAIN[x] === m.chain)!;
            const pub = l2c[n];
            await pub.request({ method: "anvil_impersonateAccount" as any, params: [m.l2.sender] as any });
            await pub.request({ method: "anvil_setBalance" as any, params: [m.l2.sender, "0x16345785d8a0000"] as any });
            for (const call of m.l2.calls) {
                const hash = await pub.request({ method: "eth_sendTransaction" as any, params: [{ from: m.l2.sender, to: call.target, data: call.data, gas: `0x${m.l2.gasLimit!.toString(16)}` }] as any });
                const rc = await pub.waitForTransactionReceipt({ hash: hash as Hex });
                if (rc.status !== "success") throw new Error(`${n}: ${call.text} reverted`);
            }
        }
        for (const n of L2S) {
            const chk = await checkTestnet(l2c[n], afterRehearsal(stacks[n]), release);
            for (const l of chk.lines.filter((l) => !l.ok)) console.log(`  FAIL ${n}: ${l.what}: ${l.detail}`);
            console.log(`${n} after the proposal: ${chk.allOk ? "ok" : "FAILED"} (${chk.lines.length - chk.failed}/${chk.lines.length})`);
            if (!chk.allOk) process.exit(1);
        }
        console.log(`dry run ok; the executor attached ${formatEther(proposal.executeValueWei)} ETH`);
        return;
    }

    if (cmd === "timelock") {
        if (existsSync(REHEARSAL_FILE)) throw new Error(`${REHEARSAL_FILE} exists: the timelock is deployed already`);
        const l1 = await connect("sepolia", TESTNETS.sepolia.rpc, testAccount());
        const r = await deployTimelock(l1, release);
        writeRehearsal(r);
        console.log(`timelock ${r.timelock}, alias ${r.alias} → deploy/deployments/sepolia-rehearsal.json`);
        return;
    }

    if (cmd === "propose") {
        const r = readRehearsal();
        if (r.proposal) throw new Error(`proposal already executed in ${r.proposal.executeTx}`);
        const account = testAccount();
        const l1 = await connect("sepolia", TESTNETS.sepolia.rpc, account);
        const stacks = l2Stacks(release, r.alias);
        const l2c = {} as Record<L2, PublicClient>;
        const l2StartBlocks = {} as Record<L2, string>;
        for (const n of L2S) {
            const c = await connect(n, TESTNETS[n].rpc);
            const chk = await checkTestnet(c.pub, stacks[n], release);
            if (!chk.allOk) throw new Error(`${n}: the stack doesn't check out (node deploy/v2/testnet.ts check ${n})`);
            l2c[n] = c.pub;
            l2StartBlocks[n] = (await c.pub.getBlockNumber()).toString();
        }
        const proposal = buildProposal(rehearsalInput(r.timelock, stacks));
        await preflight(proposal, r.timelock, l2c);
        const res = await runProposal(l1, r.timelock, proposal, sleep);
        r.proposal = {
            operationId: res.operationId,
            descriptionHash: proposal.descriptionHash,
            executeValueWei: proposal.executeValueWei.toString(),
            scheduleTx: res.scheduleTx,
            executeTx: res.executeTx,
            executeBlock: res.executeBlock.toString(),
            executedAt: res.executedAt,
            l2StartBlocks,
            l1Messages: res.l1Messages,
        };
        writeRehearsal(r);
        for (const m of res.l1Messages) console.log(`  L1 → ${m}`);
        console.log("executed; now: node deploy/v2/rehearsal.ts watch");
        return;
    }

    if (cmd === "watch") {
        const r = readRehearsal();
        if (!r.proposal) throw new Error("no proposal executed yet: node deploy/v2/rehearsal.ts propose");
        const stacks = l2Stacks(release, r.alias);
        r.l2 ??= {};
        const minutes = Number(flag("--minutes") ?? 45);
        const deadline = Date.now() + minutes * 60_000;
        const todo = new Set(L2S.filter((n) => !r.l2![n]));
        while (todo.size > 0 && Date.now() < deadline) {
            for (const n of [...todo]) {
                const { pub } = await connect(n, TESTNETS[n].rpc);
                if (!(await arrived(pub, stacks[n]))) continue;
                const txs = await findL2Txs(pub, stacks[n], BigInt(r.proposal.l2StartBlocks[n]));
                const wrong = txs.filter((t) => t.from !== r.alias);
                if (txs.length < 2 || wrong.length > 0) throw new Error(`${n}: arrived, but the transactions are ${JSON.stringify(txs, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
                const block = await pub.getBlock({ blockNumber: txs[txs.length - 1].block });
                r.l2[n] = {
                    tx: txs[txs.length - 1].tx,
                    from: txs[0].from,
                    type: [...new Set(txs.map((t) => t.type))].join(","),
                    block: txs[txs.length - 1].block.toString(),
                    secondsAfterExecute: Number(block.timestamp) - r.proposal.executedAt,
                    calls: txs.map((t) => `${t.what} in ${t.tx}`),
                };
                const chk = await checkTestnet(pub, afterRehearsal(stacks[n]), release);
                for (const l of chk.lines) console.log(`  ${l.ok ? "ok  " : "FAIL"}  ${l.what}${l.detail ? `: ${l.detail}` : ""}`);
                if (!chk.allOk) throw new Error(`${n}: arrived but the stack doesn't check out`);
                writeFileSync(`${CORE}deploy/deployments/${n}-v2.json`, toJson({ ...afterRehearsal(stacks[n]), startBlock: JSON.parse(readFileSync(`${CORE}deploy/deployments/${n}-v2.json`, "utf8")).startBlock }) + "\n");
                writeRehearsal(r);
                console.log(`${n}: arrived ${r.l2[n]!.secondsAfterExecute} s after execute, from ${r.l2[n]!.from} (tx type ${r.l2[n]!.type})`);
                todo.delete(n);
            }
            if (todo.size > 0) await sleep(30_000);
        }
        if (todo.size > 0) {
            console.log(`not arrived after ${minutes} min: ${[...todo].join(", ")} (run watch again; an Arbitrum ticket that did not redeem itself must be redeemed by hand at once or cancelled by the DAO: anyone can keep it alive)`);
            process.exit(1);
        }
        console.log("both L2s ran the proposal from the alias");
        return;
    }

    console.error("usage: node deploy/v2/rehearsal.ts dry-run --sepolia <url> --arbitrum <url> --base <url> | timelock | propose | watch [--minutes N]");
    process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
