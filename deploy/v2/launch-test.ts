#!/usr/bin/env node
/**
 * @fileoverview The launch test: mainnet's whole launch (a DAO made with DAOLand, the fresh stack, the DAO's first proposal)
 * done on Sepolia, Arbitrum Sepolia and Base Sepolia. Testnets only, test keys only. It has been run; the records are in
 * deploy/deployments/testnet-launch-test/.
 *
 *   node deploy/v2/launch-test.ts dao plan                                # read-only: DAOLand's factory, the DAO to be
 *   LAUNCH_TEST_CREATOR_KEY_FILE=<creator key> node deploy/v2/launch-test.ts dao send   # createDAO on DAOLand's toolkit factory
 *   node deploy/v2/launch-test.ts dao check                               # reads the DAO back (roles, delay, quorum, supply)
 *   node deploy/v2/launch-test.ts dao fill                                # writes timelock/governor/daoToken into testnet-launch-test.json
 *   DEPLOYER_KEY_FILE=<deploy key> node deploy/v2/send.ts <sepoliaLaunchTest|arbitrumSepoliaLaunchTest|baseSepoliaLaunchTest>
 *   node deploy/v2/launch-test.ts proposal --zip <n>                      # → out/launch-test-proposal.sepolia.{json,md}
 *   node deploy/v2/govern.ts <state|propose|vote|queue|execute> --chain sepoliaLaunchTest --file deploy/v2/out/launch-test-proposal.sepolia.json
 *   node deploy/v2/check-chain.ts sepoliaLaunchTest arbitrumSepoliaLaunchTest baseSepoliaLaunchTest   # 0 pending once the bridges delivered
 *
 * Fork rehearsal: `dao send --dry-run --rpc <anvil fork of Sepolia>` (impersonates the creator), `send.ts <chain>
 * --dry-run --rpc <anvil>`, `proposal --zip <n> --rpc-<chain> <anvil> …`, then govern.ts with `--dry-run --rpc <anvil>`.
 *
 * Rules this file encodes:
 * - Sepolia only for the DAO, and only DAOLand's toolkit factory whose implementations are the ones below (read from
 *   the factory before anything is sent); only from LAUNCH_TEST_CREATOR (config.ts); one DAO per creator (a second `send`
 *   refuses: the launch file points at the first).
 * - The DAO's settings are LAUNCH_TEST_DAO: DAOLand's defaults for a solo founder (1 % creator share = threshold =
 *   quorum, by design) with fast test timings (60 s delay, 300 s vote, 60 s timelock) and a 100 M supply.
 * - `dao fill` writes the launch file only when every check of `dao check` passes and never overwrites a different value.
 * - `proposal` takes the DAO actions from each chain's own plan (plan.ts: semver label on the 3 factories, the
 *   registry's $10 minimum on Sepolia), refuses unless every stack is deployed and owned by the test DAO's timelock or
 *   its alias, simulates each call from that owner on its chain (a failed Base deposit can't be replayed), and checks the
 *   governor's own `hashProposal`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    encodeFunctionData,
    getAddress,
    http,
    keccak256,
    parseAbi,
    parseEther,
    toHex,
    zeroAddress,
    zeroHash,
    type Account,
    type Address,
    type PublicClient,
} from "viem";
import { buildProposal, proposalToJson, type Proposal } from "../governance/crossChain.ts";
import { LAUNCH_TEST, LAUNCH_TEST_CHAINS, LAUNCH_TEST_CREATOR, LAUNCH_TEST_FILE, MAINNET_CHAIN_IDS, type ChainConfig, type LaunchTestChainName } from "./config.ts";
import { buildPlan, type DaoAction } from "./plan.ts";
import { GOVERNOR_ABI, builderChain, proposalId } from "./proposal.ts";
import { loadRelease, type Release } from "./release.ts";
import { SendRefused, assertLocalRpc, loadDeployerAccount } from "./send.ts";
import { readChainState } from "./state.ts";

/** DAOLand's toolkit on Sepolia (deployed 2026-12-21, block 12384350). */
export const DAOLAND_SEPOLIA = {
    factory: "0xb07D4592B9D3fC54cbbb92F43018F5968C186786",
    tokenImplementation: "0x715bb16880c5BC9cB9AE24F8762F7147Ab442712",
    timelockImplementation: "0xc79d48CBc279012C423AF62f3310F07aFb61C268",
    governorImplementation: "0xe6B0599b5818Dd089dee97F4d4feF2BbcaE1A143",
} as const satisfies Record<string, Address>;

const E18 = 10n ** 18n;

/**
 * The test DAO's settings (DAOFactory.CreateDAOParams). The names are the ones on chain: the DAO exists, so `dao check`
 * compares with exactly these.
 */
export const LAUNCH_TEST_DAO = {
    daoName: "Zenland DAO (F3 test)",
    tokenName: "Zenland F3 Test",
    tokenSymbol: "tZENF3",
    totalSupply: 100_000_000n * E18,
    maxSupply: 0n,
    creatorShareBps: 100,
    quorumPercent: 1,
    proposalThreshold: 1_000_000n * E18,
    votingDelay: 60,
    votingPeriod: 300,
    timelockDelay: 60n,
} as const;

export const DAOLAND_ABI = parseAbi([
    "struct CreateDAOParams { string daoName; string tokenName; string tokenSymbol; uint256 totalSupply; uint256 maxSupply; uint16 creatorShareBps; uint8 quorumPercent; uint256 proposalThreshold; uint48 votingDelay; uint32 votingPeriod; uint256 timelockDelay; }",
    "struct DAOInfo { address token; address timelock; address governor; address creator; uint64 createdAt; }",
    "function createDAO(CreateDAOParams p) returns (address token, address timelock, address governor)",
    "function predictDAO(address creator) view returns (address token, address timelock, address governor)",
    "function getDAOIdsByCreator(address creator) view returns (uint256[])",
    "function getDAO(uint256 id) view returns (DAOInfo)",
    "function tokenImplementation() view returns (address)",
    "function timelockImplementation() view returns (address)",
    "function governorImplementation() view returns (address)",
]);

const READ_ABI = parseAbi([
    "function hasRole(bytes32 role, address account) view returns (bool)",
    "function getMinDelay() view returns (uint256)",
    "function name() view returns (string)",
    "function symbol() view returns (string)",
    "function token() view returns (address)",
    "function timelock() view returns (address)",
    "function votingDelay() view returns (uint256)",
    "function votingPeriod() view returns (uint256)",
    "function proposalThreshold() view returns (uint256)",
    "function quorumNumerator() view returns (uint256)",
    "function CLOCK_MODE() view returns (string)",
    "function manager() view returns (address)",
    "function totalSupply() view returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function getVotes(address) view returns (uint256)",
    "function delegates(address) view returns (address)",
    "function owner() view returns (address)",
]);

const ROLE = {
    admin: zeroHash,
    proposer: keccak256(toHex("PROPOSER_ROLE")),
    canceller: keccak256(toHex("CANCELLER_ROLE")),
    executor: keccak256(toHex("EXECUTOR_ROLE")),
};

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const client = (rpc: string) => createPublicClient({ transport: http(rpc) }) as PublicClient;
const SEPOLIA = LAUNCH_TEST_CHAINS.sepoliaLaunchTest;
const CHAIN_NAMES = Object.keys(LAUNCH_TEST_CHAINS) as LaunchTestChainName[];
export const LAUNCH_TEST_PROPOSAL = new URL("./out/launch-test-proposal.sepolia.json", import.meta.url);
const LAUNCH_TEST_MD = new URL("./out/launch-test-proposal.sepolia.md", import.meta.url);

export interface DaoAddresses {
    token: Address;
    timelock: Address;
    governor: Address;
}

/** One line of `dao check`. */
export interface Check {
    ok: boolean;
    what: string;
    value: string;
}

/** What `dao check` reads, as plain values (so the rules below are tested without a chain). */
export interface DaoReads {
    dao: DaoAddresses;
    creator: Address;
    timelock: { minDelay: bigint; governorProposer: boolean; governorCanceller: boolean; anyoneExecutes: boolean; selfAdmin: boolean; factoryAdmin: boolean; creatorAdmin: boolean; creatorProposer: boolean };
    governor: { name: string; token: Address; timelock: Address; votingDelay: bigint; votingPeriod: bigint; proposalThreshold: bigint; quorumNumerator: bigint; clockMode: string; manager: Address };
    token: { name: string; symbol: string; totalSupply: bigint; creatorBalance: bigint; treasuryBalance: bigint; creatorVotes: bigint; creatorDelegate: Address };
}

/** The DAO as read back, compared with LAUNCH_TEST_DAO. Pure. */
export function daoChecks(r: DaoReads, factory: Address = DAOLAND_SEPOLIA.factory): Check[] {
    const c: Check[] = [];
    const add = (ok: boolean, what: string, value: unknown) => c.push({ ok, what, value: String(value) });
    const creatorShare = (LAUNCH_TEST_DAO.totalSupply * BigInt(LAUNCH_TEST_DAO.creatorShareBps)) / 10_000n;
    add(r.timelock.governorProposer, "timelock: the governor has PROPOSER_ROLE", r.timelock.governorProposer);
    add(r.timelock.governorCanceller, "timelock: the governor has CANCELLER_ROLE", r.timelock.governorCanceller);
    add(r.timelock.anyoneExecutes, "timelock: anyone executes (EXECUTOR_ROLE of address 0)", r.timelock.anyoneExecutes);
    add(r.timelock.selfAdmin, "timelock: its own admin", r.timelock.selfAdmin);
    add(!r.timelock.factoryAdmin, "timelock: DAOLand's factory is not admin", r.timelock.factoryAdmin);
    add(!r.timelock.creatorAdmin, "timelock: the creator is not admin", r.timelock.creatorAdmin);
    add(!r.timelock.creatorProposer, "timelock: the creator is not a proposer", r.timelock.creatorProposer);
    add(r.timelock.minDelay === LAUNCH_TEST_DAO.timelockDelay, `timelock: delay ${LAUNCH_TEST_DAO.timelockDelay} s`, r.timelock.minDelay);
    add(r.governor.name === LAUNCH_TEST_DAO.daoName, "governor: name", r.governor.name);
    add(same(r.governor.token, r.dao.token), "governor: token", r.governor.token);
    add(same(r.governor.timelock, r.dao.timelock), "governor: timelock", r.governor.timelock);
    add(r.governor.votingDelay === BigInt(LAUNCH_TEST_DAO.votingDelay), `governor: voting delay ${LAUNCH_TEST_DAO.votingDelay} s`, r.governor.votingDelay);
    add(r.governor.votingPeriod === BigInt(LAUNCH_TEST_DAO.votingPeriod), `governor: voting period ${LAUNCH_TEST_DAO.votingPeriod} s`, r.governor.votingPeriod);
    add(r.governor.proposalThreshold === LAUNCH_TEST_DAO.proposalThreshold, "governor: proposal threshold 1,000,000", r.governor.proposalThreshold);
    add(r.governor.quorumNumerator === BigInt(LAUNCH_TEST_DAO.quorumPercent), `governor: quorum ${LAUNCH_TEST_DAO.quorumPercent} % of the supply`, r.governor.quorumNumerator);
    add(r.governor.clockMode === "mode=timestamp", "governor: timestamp clock", r.governor.clockMode);
    add(same(r.governor.manager, r.creator), "governor: manager = the creator", r.governor.manager);
    add(r.token.symbol === LAUNCH_TEST_DAO.tokenSymbol && r.token.name === LAUNCH_TEST_DAO.tokenName, "token: name and symbol", `${r.token.name} (${r.token.symbol})`);
    add(r.token.totalSupply === LAUNCH_TEST_DAO.totalSupply, "token: total supply 100,000,000", r.token.totalSupply);
    add(r.token.creatorBalance === creatorShare, "token: the creator holds 1 %", r.token.creatorBalance);
    add(r.token.treasuryBalance === LAUNCH_TEST_DAO.totalSupply - creatorShare, "token: the treasury (timelock) holds the rest", r.token.treasuryBalance);
    add(same(r.token.creatorDelegate, r.creator) && r.token.creatorVotes === creatorShare, "token: the creator's votes are delegated to itself", r.token.creatorVotes);
    add(r.token.creatorVotes >= r.governor.proposalThreshold, "the creator alone may propose", r.token.creatorVotes);
    add(r.token.creatorVotes * 100n >= r.token.totalSupply * r.governor.quorumNumerator, "the creator alone reaches the quorum", r.token.creatorVotes);
    add(!same(factory, r.dao.timelock), "the DAO is not the factory", r.dao.timelock);
    return c;
}

export function formatChecks(title: string, checks: Check[]): string {
    const failed = checks.filter((c) => !c.ok).length;
    return [`${title}: ${checks.length - failed} ok, ${failed} failed`, ...checks.map((c) => `  ${c.ok ? "ok  " : "FAIL"} ${c.what}: ${c.value}`)].join("\n");
}

/** Refuses a factory whose implementations aren't DAOLand's toolkit (a wrong address would make someone else's DAO). */
async function assertDaoland(pc: PublicClient): Promise<void> {
    const id = await pc.getChainId();
    if (id !== SEPOLIA.chainId || MAINNET_CHAIN_IDS.has(id)) throw new SendRefused(`the RPC is chain ${id}, not Sepolia`);
    for (const fn of ["tokenImplementation", "timelockImplementation", "governorImplementation"] as const) {
        const v = await pc.readContract({ address: DAOLAND_SEPOLIA.factory, abi: DAOLAND_ABI, functionName: fn });
        if (!same(v, DAOLAND_SEPOLIA[fn])) throw new SendRefused(`DAOLand's factory ${fn} is ${v}, not ${DAOLAND_SEPOLIA[fn]}`);
    }
}

/** The creator's DAO, if it made one. */
export async function findDao(pc: PublicClient, creator: Address = LAUNCH_TEST_CREATOR): Promise<DaoAddresses | undefined> {
    const ids = await pc.readContract({ address: DAOLAND_SEPOLIA.factory, abi: DAOLAND_ABI, functionName: "getDAOIdsByCreator", args: [creator] });
    if (ids.length === 0) return undefined;
    const d = await pc.readContract({ address: DAOLAND_SEPOLIA.factory, abi: DAOLAND_ABI, functionName: "getDAO", args: [ids[0]] });
    return { token: d.token, timelock: d.timelock, governor: d.governor };
}

export async function readDao(pc: PublicClient, dao: DaoAddresses, creator: Address = LAUNCH_TEST_CREATOR): Promise<DaoReads> {
    const r = <T>(address: Address, functionName: string, args: unknown[] = []) => pc.readContract({ address, abi: READ_ABI, functionName: functionName as any, args: args as any }) as Promise<T>;
    const role = (role: `0x${string}`, who: Address) => r<boolean>(dao.timelock, "hasRole", [role, who]);
    return {
        dao,
        creator,
        timelock: {
            minDelay: await r<bigint>(dao.timelock, "getMinDelay"),
            governorProposer: await role(ROLE.proposer, dao.governor),
            governorCanceller: await role(ROLE.canceller, dao.governor),
            anyoneExecutes: await role(ROLE.executor, zeroAddress),
            selfAdmin: await role(ROLE.admin, dao.timelock),
            factoryAdmin: await role(ROLE.admin, DAOLAND_SEPOLIA.factory),
            creatorAdmin: await role(ROLE.admin, creator),
            creatorProposer: await role(ROLE.proposer, creator),
        },
        governor: {
            name: await r<string>(dao.governor, "name"),
            token: await r<Address>(dao.governor, "token"),
            timelock: await r<Address>(dao.governor, "timelock"),
            votingDelay: await r<bigint>(dao.governor, "votingDelay"),
            votingPeriod: await r<bigint>(dao.governor, "votingPeriod"),
            proposalThreshold: await r<bigint>(dao.governor, "proposalThreshold"),
            quorumNumerator: await r<bigint>(dao.governor, "quorumNumerator"),
            clockMode: await r<string>(dao.governor, "CLOCK_MODE"),
            manager: await r<Address>(dao.governor, "manager"),
        },
        token: {
            name: await r<string>(dao.token, "name"),
            symbol: await r<string>(dao.token, "symbol"),
            totalSupply: await r<bigint>(dao.token, "totalSupply"),
            creatorBalance: await r<bigint>(dao.token, "balanceOf", [creator]),
            treasuryBalance: await r<bigint>(dao.token, "balanceOf", [dao.timelock]),
            creatorVotes: await r<bigint>(dao.token, "getVotes", [creator]),
            creatorDelegate: await r<Address>(dao.token, "delegates", [creator]),
        },
    };
}

/** The launch file with the DAO filled in; refuses to change a value already there. Pure. */
export function filledLaunch(file: Record<string, unknown>, dao: DaoAddresses): Record<string, unknown> {
    const next = { ...file };
    for (const [key, value] of [["timelock", dao.timelock], ["governor", dao.governor], ["daoToken", dao.token]] as const) {
        const old = file[key];
        if (old !== null && old !== undefined && !same(old as string, value)) throw new SendRefused(`${key} in the launch file is ${old}, not ${value}: a second DAO? Nothing written`);
        next[key] = getAddress(value);
    }
    return next;
}

function opts(args: string[]) {
    const get = (name: string) => {
        const i = args.indexOf(name);
        return i >= 0 ? args[i + 1] : undefined;
    };
    return { get, has: (name: string) => args.includes(name) };
}

async function cmdDao(args: string[]) {
    const [sub, ...rest] = args;
    const o = opts(rest);
    const rpcFlag = o.get("--rpc");
    if (rpcFlag) assertLocalRpc(rpcFlag);
    const rpc = rpcFlag ?? SEPOLIA.rpc;
    const pc = client(rpc);
    await assertDaoland(pc);
    const existing = await findDao(pc);

    if (sub === "plan") {
        const [token, timelock, governor] = await pc.readContract({ address: DAOLAND_SEPOLIA.factory, abi: DAOLAND_ABI, functionName: "predictDAO", args: [LAUNCH_TEST_CREATOR] });
        console.log(`DAOLand factory ${DAOLAND_SEPOLIA.factory} (Sepolia), creator ${LAUNCH_TEST_CREATOR}, ${Number(await pc.getBalance({ address: LAUNCH_TEST_CREATOR })) / 1e18} ETH`);
        console.log(existing ? `already made: ${JSON.stringify(existing)}` : `will make: token ${token}, timelock ${timelock}, governor ${governor}`);
        console.log(`settings: ${JSON.stringify(LAUNCH_TEST_DAO, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
        return;
    }
    if (sub === "check" || sub === "fill") {
        if (!existing) throw new SendRefused(`${LAUNCH_TEST_CREATOR} has made no DAO on DAOLand's factory yet (launch-test.ts dao send)`);
        const checks = daoChecks(await readDao(pc, existing));
        console.log(`DAO: token ${existing.token}, timelock ${existing.timelock}, governor ${existing.governor}`);
        console.log(formatChecks("launch test DAO", checks));
        if (checks.some((c) => !c.ok)) process.exit(1);
        if (sub === "fill") {
            if (rpcFlag) throw new SendRefused("fill writes the launch file from the real Sepolia only (no --rpc)");
            const file = JSON.parse(readFileSync(LAUNCH_TEST_FILE, "utf8"));
            writeFileSync(LAUNCH_TEST_FILE, JSON.stringify(filledLaunch(file, existing), null, 2) + "\n");
            console.log(`written ${LAUNCH_TEST_FILE}`);
        }
        return;
    }
    if (sub !== "send") throw new SendRefused("usage: launch-test.ts dao <plan|send|check|fill> [--dry-run --rpc <anvil fork of Sepolia>]");

    if (existing) {
        console.log(`${LAUNCH_TEST_CREATOR} already made its DAO: ${JSON.stringify(existing)}; nothing to send (launch-test.ts dao check)`);
        return;
    }
    const dryRun = o.has("--dry-run");
    if (dryRun && !rpcFlag) throw new SendRefused("--dry-run needs --rpc http://127.0.0.1:<port>");
    const data = encodeFunctionData({ abi: DAOLAND_ABI, functionName: "createDAO", args: [LAUNCH_TEST_DAO] });
    let account: Account | Address = LAUNCH_TEST_CREATOR;
    if (dryRun) {
        await pc.request({ method: "anvil_impersonateAccount" as any, params: [LAUNCH_TEST_CREATOR] as any });
        await pc.request({ method: "anvil_setBalance" as any, params: [LAUNCH_TEST_CREATOR, `0x${parseEther("1").toString(16)}`] as any });
    } else {
        const keyFile = process.env.LAUNCH_TEST_CREATOR_KEY_FILE;
        if (!keyFile) throw new SendRefused(`set LAUNCH_TEST_CREATOR_KEY_FILE to the key file of ${LAUNCH_TEST_CREATOR} (outside every repo)`);
        account = loadDeployerAccount(keyFile, LAUNCH_TEST_CREATOR);
    }
    const gas = ((await pc.estimateGas({ account: LAUNCH_TEST_CREATOR, to: DAOLAND_SEPOLIA.factory, data })) * 120n) / 100n;
    console.log(`createDAO(${LAUNCH_TEST_DAO.daoName}) from ${LAUNCH_TEST_CREATOR} on ${dryRun ? rpc : "Sepolia"}, gas ${gas}`);
    if (!dryRun) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ok = (await rl.question('Type "sepolia" to send it: ')).trim() === "sepolia";
        rl.close();
        if (!ok) throw new SendRefused("not confirmed: nothing sent");
    }
    const wallet = createWalletClient({
        account,
        chain: { id: SEPOLIA.chainId, name: "sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
        transport: http(rpc),
    });
    const hash = await wallet.sendTransaction({ account, chain: wallet.chain, to: DAOLAND_SEPOLIA.factory, data, gas } as any);
    const receipt = await pc.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new SendRefused(`createDAO reverted in ${hash}`);
    const dao = (await findDao(pc))!;
    console.log(`made in ${hash}, block ${receipt.blockNumber}, gas ${receipt.gasUsed}: token ${dao.token}, timelock ${dao.timelock}, governor ${dao.governor}`);
    const checks = daoChecks(await readDao(pc, dao));
    console.log(formatChecks("launch test DAO", checks));
    if (dryRun) return;
    const dir = fileURLToPath(new URL(`../deployments/${LAUNCH_TEST.deploymentsDir}/`, import.meta.url));
    mkdirSync(dir, { recursive: true });
    const record = { step: "launch test: the test DAO", daolandFactory: DAOLAND_SEPOLIA.factory, creator: LAUNCH_TEST_CREATOR, ...dao, settings: LAUNCH_TEST_DAO, hash, block: receipt.blockNumber.toString() };
    writeFileSync(`${dir}sepoliaLaunchTest-dao.json`, JSON.stringify(record, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
    console.log(`written ${dir}sepoliaLaunchTest-dao.json`);
}

/** Who carries out a chain's DAO actions: the timelock on Sepolia, its alias on the L2s. */
export function ownerOf(chain: ChainConfig): Address {
    return chain.agentRegistry ? chain.profile.timelock : chain.profile.timelockAlias;
}

/**
 * The proposal's input from each chain's plan (its DAO actions). Pure.
 */
export function launchTestInput(actions: { chain: ChainConfig; daoActions: DaoAction[] }[], zip: number) {
    const count = actions.reduce((n, a) => n + a.daoActions.length, 0);
    if (count === 0) throw new SendRefused("no DAO actions: every chain is already set");
    const summary = [
        "Testnet only (test tokens): the first proposal of the new Zenland DAO, rehearsed on a test DAO made with DAOLand.",
        "",
        "## What changes",
        "",
        "- The new agent registry asks agents for at least $10 in stablecoins (the constructor's $1 until now), as the v1 registry does today.",
        "- The factories on Sepolia, Arbitrum Sepolia and Base Sepolia label escrow version 2 as \"2.0.0\".",
    ].join("\n");
    return {
        network: "sepolia" as const,
        timelock: LAUNCH_TEST.timelock,
        title: `ZIP-${String(zip).padStart(3, "0")} (test): registry minimum and version labels`,
        summary,
        actions: actions.flatMap(({ chain, daoActions }) =>
            daoActions.map((a) => ({ chain: builderChain(chain.name), target: a.target, signature: a.signature, args: a.args.map((x) => (typeof x === "bigint" ? x.toString() : x)) })),
        ),
    };
}

async function cmdProposal(release: Release, args: string[]) {
    const o = opts(args);
    const zip = Number(o.get("--zip"));
    if (!Number.isInteger(zip) || zip < 1) throw new SendRefused("usage: launch-test.ts proposal --zip <n> [--rpc-<chain> <anvil url> ...]");
    if (LAUNCH_TEST.missing?.length) throw new SendRefused(`fill in ${LAUNCH_TEST.missing.join(", ")} in deploy/v2/testnet-launch-test.json first (launch-test.ts dao fill)`);
    const clients: Record<string, PublicClient> = {};
    for (const name of CHAIN_NAMES) {
        const rpc = o.get(`--rpc-${name}`);
        if (rpc) assertLocalRpc(rpc);
        clients[name] = client(rpc ?? LAUNCH_TEST_CHAINS[name].rpc);
    }
    const perChain = [];
    for (const name of CHAIN_NAMES) {
        const chain = LAUNCH_TEST_CHAINS[name];
        const pc = clients[name];
        const plan = buildPlan(await readChainState(pc, chain, release), chain, release);
        if (plan.txs.length > 0) throw new SendRefused(`${name}: the stack isn't deployed yet (${plan.txs.length} transactions left: send.ts ${name})`);
        const owner = await pc.readContract({ address: chain.profile.factoryProxy, abi: READ_ABI, functionName: "owner" });
        if (!same(owner, ownerOf(chain))) throw new SendRefused(`${name}: factory owner is ${owner}, not ${ownerOf(chain)}`);
        const live: DaoAction[] = [];
        for (const a of plan.daoActions) {
            const data = encodeFunctionData({ abi: parseAbi([`function ${a.signature}`] as string[]), args: a.args as any });
            try {
                await pc.call({ account: ownerOf(chain), to: a.target, data });
            } catch (e) {
                throw new SendRefused(`${name}: ${a.signature} from ${ownerOf(chain)} would revert: ${(e as Error).message.split("\n")[0]}`);
            }
            live.push(a);
        }
        perChain.push({ chain, daoActions: live });
    }
    const input = launchTestInput(perChain, zip);

    const sepolia = clients.sepoliaLaunchTest;
    const { governor: GOVERNOR, timelock: TIMELOCK } = LAUNCH_TEST;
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
    mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
    writeFileSync(LAUNCH_TEST_PROPOSAL, proposalToJson({ ...proposal, proposalId: id, calls } as unknown as Proposal) + "\n");
    const md = [
        g.description,
        "---",
        "",
        `Governor ${GOVERNOR} (timelock ${TIMELOCK}). Proposal id ${id}. Execute attaches ${proposal.executeValueWei} wei (the Arbitrum ticket).`,
        "`node deploy/v2/govern.ts <state|propose|vote|queue|execute> --chain sepoliaLaunchTest --file deploy/v2/out/launch-test-proposal.sepolia.json`",
        "",
    ].join("\n");
    writeFileSync(LAUNCH_TEST_MD, md);
    console.log(g.description);
    console.log(`proposal id ${id}; ${proposal.messages.length} timelock calls; execute value ${proposal.executeValueWei} wei; written ${fileURLToPath(LAUNCH_TEST_PROPOSAL)}`);
}

async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    if (cmd === "dao") return cmdDao(rest);
    if (cmd === "proposal") return cmdProposal(loadRelease({ deployer: LAUNCH_TEST.deployer }), rest);
    throw new SendRefused("usage: launch-test.ts <dao <plan|send|check|fill> | proposal --zip <n>> (see the file's header)");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
