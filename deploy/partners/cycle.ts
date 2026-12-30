#!/usr/bin/env node
/**
 * @fileoverview The partner program's monthly cycle (docs/partners-spec.md §5, §7). Read-only: never sends a
 * transaction, holds no key. The DAO proposal it writes is submitted by hand.
 *
 *   node deploy/partners/cycle.ts pin   <YYYY-MM> [--from <settings.json>]   writes <dir>/<YYYY-MM>/input.json
 *        testnets only: [--test-cutoff <ISO time, Z> --test-hold <seconds>] (an earlier cut-off, a shorter hold)
 *   node deploy/partners/cycle.ts run   <YYYY-MM> [--clicks <file>]          writes report, trees, proposal
 *   node deploy/partners/cycle.ts check <YYYY-MM> [--only]                   recounts and compares with the files
 *   node deploy/partners/cycle.ts reject <YYYY-MM> --reason <text> --governor <address> [--not-submitted]
 *
 * Options: --dir <cycles folder> (default deploy/partners/cycles), --rpc <chain>=<url> (repeatable; otherwise the
 * public RPCs of deploy/v2/config.ts, env <NAME>_RPC_URL). Chains are "ethereum", "arbitrum", "base", "polygon"; with
 * governance network "sepolia" they are read on Sepolia, Arbitrum Sepolia and Base Sepolia.
 *
 * pin: the first cycle takes its settings from --from (an input without blocks: see deploy/partners/README.md); later
 *      cycles copy the previous input's settings and drop list (reinstate starts empty: add it by hand before `run`).
 *      Blocks: windowTo = last block ≤ cut-off − 30 days, stateBlock and codes.block = last block ≤ cut-off,
 *      windowFrom = previous windowTo + 1. Refuses when the input exists (a committed input is never changed).
 * run: needs the previous cycle's committed report. --clicks: `{ "<code>": clicks }` from analytics/ (GA4); only
 *      report.md shows it.
 * check: recomputes every cycle from the first (or only this one from the committed previous report with --only),
 *      checks the pinned blocks, and compares the JSON files byte for byte. Exit code 1 on any difference.
 * reject: for a cycle whose proposal the DAO voted down (spec §5.4). Renames its folder `<YYYY-MM>-rejected`, kept for
 *      the record and out of the history, so the next `pin` (the same month again, or a later one) builds on the last
 *      executed cycle and that month's deals are counted again under the new input's drop list. Refuses unless the
 *      Governor (--governor, read on the governance chain: Ethereum or Sepolia) has every proposal carrying the cycle's
 *      calls as Defeated, Canceled or Expired, so none can ever execute (--not-submitted: none may exist). Refuses too when a later cycle exists (it was built on this one: reject that first) or when any
 *      chain's PartnerPayouts already has this cycle or a later one.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, getAddress, http, isAddress, isAddressEqual, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { Proposal } from "../governance/crossChain.ts";
import { proposalId } from "../v2/proposal.ts";
import { CHAINS, TESTNET_CHAINS } from "../v2/config.ts";
import { CHAIN_KEYS, checkTestTiming, cutoffOf, cycleOf, HOLD_SECONDS, isoOf, parseCycleInput, readCycleInput, type ChainKey, type CycleInput, type TestTiming } from "./cycle-input.ts";
import { cyclesOnChain, firstBlockWithCode, getLogsChunked, lastBlockAtOrBefore, type Clients } from "./cycle-read.ts";
import { checkCycles, checkPinnedBlocks, cycleNames, readReport, runCycle, writeOutputs } from "./cycle-run.ts";
import type { Report } from "./cycle-count.ts";

export const DEFAULT_DIR = fileURLToPath(new URL("./cycles/", import.meta.url));

const TESTNET_OF: Record<ChainKey, keyof typeof TESTNET_CHAINS | null> = {
    ethereum: "sepolia",
    arbitrum: "arbitrumSepolia",
    base: "baseSepolia",
    polygon: null,
};

export function rpcUrlOf(network: "mainnet" | "sepolia", chain: ChainKey, overrides: Partial<Record<ChainKey, string>>): string {
    if (overrides[chain]) return overrides[chain]!;
    if (network === "mainnet") return CHAINS[chain].rpc;
    const t = TESTNET_OF[chain];
    if (!t) throw new Error(`no ${chain} testnet`);
    return TESTNET_CHAINS[t].rpc;
}

function clientsFor(input: CycleInput, overrides: Partial<Record<ChainKey, string>>): Clients {
    const keys = new Set<ChainKey>([...(Object.keys(input.chains) as ChainKey[]), input.codes.chain]);
    const out: Clients = {};
    for (const k of keys) out[k] = createPublicClient({ transport: http(rpcUrlOf(input.governance.network, k, overrides), { retryCount: 5 }) }) as PublicClient;
    return out;
}

// ─────────────────────────────── pin ───────────────────────────────

/** An input without blocks: what the first cycle's --from file holds (startBlocks optional, found on-chain). */
export type CycleSettings = Omit<CycleInput, "cycle" | "cutoff" | "previous" | "codes" | "chains" | "reinstate" | "format" | "treeBaseUri" | "test"> & {
    /** URL of the cycles folder; `<YYYY-MM>/` is appended. */
    cyclesBaseUri: string;
    codes: { chain: ChainKey; chainId: number; address: CycleInput["codes"]["address"]; startBlock?: number };
    chains: Partial<Record<ChainKey, Omit<CycleInput["chains"][ChainKey] & object, "windowFrom" | "windowTo" | "stateBlock" | "startBlock"> & { startBlock?: number }>>;
};

export async function pinCycle(args: {
    dir: string;
    cycle: string;
    settings?: CycleSettings;
    clients: (network: "mainnet" | "sepolia", keys: ChainKey[]) => Clients;
    /** Testnets only (cycle-input.ts): an earlier cut-off and a shorter hold for this one cycle. */
    test?: TestTiming;
}): Promise<CycleInput> {
    const path = join(args.dir, args.cycle, "input.json");
    if (existsSync(path)) throw new Error(`${path} exists: a committed input is never changed`);
    const later = cycleNames(args.dir).filter((n) => n > args.cycle);
    if (later.length) throw new Error(`${later.join(", ")} already exist: a cycle is pinned after the latest one`);
    const earlier = cycleNames(args.dir).filter((n) => n < args.cycle);
    const previousName = earlier.at(-1) ?? null;
    const prev = previousName ? readCycleInput(join(args.dir, previousName, "input.json")) : null;
    if (prev && args.settings) throw new Error("--from is only for the first cycle; later ones copy the previous input");
    if (!prev && !args.settings) throw new Error("the first cycle needs --from <settings.json>");

    const s = args.settings;
    const network = prev ? prev.governance.network : s!.governance.network;
    const test = args.test ? checkTestTiming(args.test, args.cycle, network) : undefined;
    const cutoff = cutoffOf({ cycle: args.cycle, test });
    const hold = test ? test.holdSeconds : HOLD_SECONDS;
    const codesSrc = prev ? prev.codes : s!.codes;
    const chainSrc = (prev ? prev.chains : s!.chains) as Partial<Record<ChainKey, Record<string, unknown> & { startBlock?: number }>>;
    const keys = CHAIN_KEYS.filter((k) => chainSrc[k]);
    const clients = args.clients(network, [...new Set<ChainKey>([...keys, codesSrc.chain])]);

    const chains: CycleInput["chains"] = {};
    for (const k of keys) {
        const src = chainSrc[k]! as unknown as NonNullable<CycleInput["chains"][ChainKey]>;
        const client = clients[k]!;
        const startBlock = src.startBlock ?? (await firstBlockWithCode(client, src.factory));
        chains[k] = {
            chainId: src.chainId,
            factory: src.factory,
            payouts: src.payouts,
            treasury: src.treasury,
            tokens: src.tokens,
            startBlock,
            windowFrom: prev?.chains[k] ? prev.chains[k]!.windowTo + 1 : startBlock,
            windowTo: await lastBlockAtOrBefore(client, cutoff - hold, undefined, BigInt(startBlock)),
            stateBlock: await lastBlockAtOrBefore(client, cutoff, undefined, BigInt(startBlock)),
        };
    }
    const codesClient = clients[codesSrc.chain]!;
    const codesStart = codesSrc.startBlock ?? (await firstBlockWithCode(codesClient, codesSrc.address));
    const input = parseCycleInput({
        format: 1,
        cycle: args.cycle,
        cutoff: isoOf(cutoff),
        programStart: prev ? prev.programStart : s!.programStart,
        shareBps: prev ? prev.shareBps : s!.shareBps,
        previous: previousName,
        codes: {
            chain: codesSrc.chain,
            chainId: codesSrc.chainId,
            address: codesSrc.address,
            startBlock: codesStart,
            block: await lastBlockAtOrBefore(codesClient, cutoff, undefined, BigInt(codesStart)),
        },
        chains,
        drop: prev ? prev.drop : s!.drop ?? [],
        reinstate: [],
        treeBaseUri: prev ? prev.treeBaseUri.replace(new RegExp(`${previousName}/$`), `${args.cycle}/`) : `${s!.cyclesBaseUri.replace(/\/?$/, "/")}${args.cycle}/`,
        governance: prev ? prev.governance : s!.governance,
        ...(test ? { test } : {}),
    });
    mkdirSync(join(args.dir, args.cycle), { recursive: true });
    writeFileSync(path, `${JSON.stringify(input, null, 2)}\n`);
    return input;
}

// ─────────────────────────────── reject ───────────────────────────────

const GOVERNOR_ABI = parseAbi([
    "function state(uint256 proposalId) view returns (uint8)",
    "function timelock() view returns (address)",
    "event ProposalCreated(uint256 proposalId, address proposer, address[] targets, uint256[] values, string[] signatures, bytes[] calldatas, uint256 voteStart, uint256 voteEnd, string description)",
]);
const OWNER_ABI = parseAbi(["function owner() view returns (address)"]);
/** OpenZeppelin Governor's ProposalState, in order. */
export const PROPOSAL_STATES = ["Pending", "Active", "Canceled", "Defeated", "Succeeded", "Queued", "Expired", "Executed"] as const;
/** The states from which a proposal can never execute. */
const NEVER_EXECUTES = new Set(["Canceled", "Defeated", "Expired"]);

/** The Governor's id of a written proposal.json (deploy/v2/proposal.ts `proposalId`, the same number as its `hashProposal`). */
export function proposalIdOfFile(path: string): bigint {
    const p = JSON.parse(readFileSync(path, "utf8")) as Proposal & { governor: { values: (string | bigint)[] } };
    return proposalId({ ...p, governor: { ...p.governor, values: p.governor.values.map((v) => BigInt(v)) } });
}

/**
 * Moves a voted-down cycle out of the history (see the header). Returns the new folder name.
 * `governor`: the DAO's Governor on the governance chain. Every proposal there carrying the cycle's calls must be
 * Defeated, Canceled or Expired (in any other state it may still execute). `notSubmitted`: the proposal was never
 * submitted; refused if any proposal carries its calls.
 */
export async function rejectCycle(args: {
    dir: string;
    cycle: string;
    reason: string;
    clients: Clients;
    governor: { client: PublicClient; address: Address };
    notSubmitted?: boolean;
    now?: Date;
}): Promise<string> {
    const c = cycleOf(args.cycle);
    if (!args.reason.trim()) throw new Error("a rejection needs a reason (--reason)");
    const names = cycleNames(args.dir);
    if (!names.includes(args.cycle)) throw new Error(`no cycle ${args.cycle} in ${args.dir}`);
    const later = names.filter((n) => n > args.cycle);
    if (later.length) throw new Error(`${later.join(", ")} came after ${args.cycle}: reject the latest first`);
    const input = readCycleInput(join(args.dir, args.cycle, "input.json"));
    const vote = await voteOutcome({ ...args, input });
    for (const [chain, n] of Object.entries(await cyclesOnChain(input, args.clients))) {
        if (n! >= c.number) throw new Error(`${chain}: PartnerPayouts is at cycle ${n}, so ${args.cycle} was executed, not rejected`);
    }
    let name = `${args.cycle}-rejected`;
    for (let i = 2; existsSync(join(args.dir, name)); i++) name = `${args.cycle}-rejected-${i}`;
    renameSync(join(args.dir, args.cycle), join(args.dir, name));
    const day = (args.now ?? new Date()).toISOString().slice(0, 10);
    writeFileSync(join(args.dir, name, "REJECTED.md"), [
        `# ${args.cycle}: not executed`, "",
        `Recorded ${day}. ${vote} Nothing in this folder was paid or set on-chain.`,
        `The next cycle builds on ${input.previous ?? "nothing (this was the first cycle)"}; this month's deals are counted again there.`, "",
        `Reason: ${args.reason.trim()}`, "",
    ].join("\n"));
    return name;
}

/**
 * What the Governor says about the cycle's proposal, as a sentence for REJECTED.md; throws if it may still execute.
 * Every proposal made since the cut-off that carries any of the cycle's calls is checked, whatever its description
 * (a resubmitted or reposted copy has another id). The Governor must be a contract whose timelock is the DAO's: the
 * input's `governance.timelock`, or else the owner of PartnerPayouts on Ethereum (Sepolia for the testnets).
 */
async function voteOutcome(args: { dir: string; cycle: string; input: CycleInput; clients: Clients; governor: { client: PublicClient; address: Address }; notSubmitted?: boolean }): Promise<string> {
    const { client, address } = args.governor;
    const code = await client.getCode({ address });
    if (!code || code === "0x") throw new Error(`no contract at governor ${address} on the governance chain`);
    const eth = args.input.chains.ethereum;
    const expected = args.input.governance.timelock ?? (eth && args.clients.ethereum
        ? await args.clients.ethereum.readContract({ address: eth.payouts, abi: OWNER_ABI, functionName: "owner" })
        : null);
    if (!expected) throw new Error("can't tell the DAO's timelock: the input has no governance.timelock and no ethereum chain");
    const timelock = await client.readContract({ address, abi: GOVERNOR_ABI, functionName: "timelock" });
    if (!isAddressEqual(timelock, expected)) throw new Error(`governor ${address}'s timelock is ${timelock}, the DAO's is ${expected}`);

    const path = join(args.dir, args.cycle, "proposal.json");
    if (!existsSync(path)) {
        if (!args.notSubmitted) throw new Error(`${args.cycle} has no proposal.json: if it was never run or submitted, pass --not-submitted`);
        return "Its proposal was never built.";
    }
    const g = (JSON.parse(readFileSync(path, "utf8")) as Proposal).governor;
    const ours = new Set(g.targets.map((t, i) => `${t.toLowerCase()}:${g.calldatas[i]!.toLowerCase()}`));
    const logs = await getLogsChunked(client, {
        address,
        events: GOVERNOR_ABI.filter((x) => x.type === "event"),
        fromBlock: await lastBlockAtOrBefore(client, cutoffOf(args.input)),
        toBlock: Number(await client.getBlockNumber()),
    }) as unknown as { args: { proposalId: bigint; targets: Address[]; calldatas: Hex[] } }[];
    const ids = [...new Set(logs
        .filter((l) => l.args.targets.some((t, i) => ours.has(`${t.toLowerCase()}:${l.args.calldatas[i]!.toLowerCase()}`)))
        .map((l) => l.args.proposalId))];
    if (args.notSubmitted) {
        if (ids.length) throw new Error(`proposal ${ids.join(", ")} carries this cycle's calls: drop --not-submitted`);
        return `No proposal of governor ${address} carries its calls.`;
    }
    if (!ids.length) throw new Error(`no proposal of governor ${address} since the cut-off carries this cycle's calls: if it was never submitted, pass --not-submitted`);
    const states: string[] = [];
    for (const id of ids) {
        const n = await client.readContract({ address, abi: GOVERNOR_ABI, functionName: "state", args: [id] });
        const state = PROPOSAL_STATES[n] ?? `state ${n}`;
        if (!NEVER_EXECUTES.has(state)) throw new Error(`proposal ${id} is ${state}: only Defeated, Canceled or Expired proposals can be rejected`);
        states.push(`${id} ${state}`);
    }
    return `Governor ${address} has every proposal with its calls as failed (${states.join("; ")}).`;
}

/** Chains where `cycle`'s report sets a root that hasn't arrived yet (its proposal not executed, or still on its way). */
export async function rootsNotArrived(dir: string, cycle: string, clients: Clients): Promise<ChainKey[]> {
    if (!existsSync(join(dir, cycle, "report.json"))) return [];
    const report = readReport(dir, cycle);
    const input = readCycleInput(join(dir, cycle, "input.json"));
    const onChain = await cyclesOnChain(input, clients);
    return (Object.keys(input.chains) as ChainKey[]).filter((k) => report.chains[k]?.setRoot && onChain[k]! < cycleOf(cycle).number);
}

// ─────────────────────────────── command ───────────────────────────────

function parseArgs(argv: string[]) {
    const [cmd, cycle, ...rest] = argv;
    const opts = { dir: DEFAULT_DIR, rpc: {} as Partial<Record<ChainKey, string>>, from: undefined as string | undefined, clicks: undefined as string | undefined, only: false, reason: "", governor: undefined as string | undefined, notSubmitted: false, testCutoff: undefined as string | undefined, testHold: undefined as string | undefined };
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--dir") opts.dir = rest[++i]!;
        else if (a === "--from") opts.from = rest[++i];
        else if (a === "--clicks") opts.clicks = rest[++i];
        else if (a === "--only") opts.only = true;
        else if (a === "--reason") opts.reason = rest[++i] ?? "";
        else if (a === "--governor") opts.governor = rest[++i];
        else if (a === "--not-submitted") opts.notSubmitted = true;
        else if (a === "--test-cutoff") opts.testCutoff = rest[++i];
        else if (a === "--test-hold") opts.testHold = rest[++i];
        else if (a === "--rpc") {
            const [k, url] = (rest[++i] ?? "").split(/=(.*)/s);
            if (!CHAIN_KEYS.includes(k as ChainKey) || !url) throw new Error("--rpc <ethereum|arbitrum|base|polygon>=<url>");
            opts.rpc[k as ChainKey] = url;
        } else throw new Error(`unknown option ${a}`);
    }
    if (!["pin", "run", "check", "reject"].includes(cmd ?? "") || !cycle) throw new Error("usage: node deploy/partners/cycle.ts <pin|run|check|reject> <YYYY-MM> [options]");
    cycleOf(cycle);
    return { cmd: cmd as "pin" | "run" | "check" | "reject", cycle, ...opts };
}

async function main(): Promise<number> {
    const o = parseArgs(process.argv.slice(2));
    if (o.cmd === "pin") {
        const settings = o.from ? (JSON.parse(readFileSync(o.from, "utf8")) as CycleSettings) : undefined;
        if ((o.testCutoff === undefined) !== (o.testHold === undefined)) throw new Error("--test-cutoff and --test-hold go together");
        const input = await pinCycle({
            dir: o.dir,
            cycle: o.cycle,
            settings,
            test: o.testCutoff === undefined ? undefined : { cutoff: o.testCutoff, holdSeconds: Number(o.testHold) },
            clients: (network, keys) => clientsFor({ governance: { network }, chains: Object.fromEntries(keys.map((k) => [k, {}])), codes: { chain: keys[0]! } } as never, o.rpc),
        });
        console.log(`wrote ${join(o.dir, o.cycle, "input.json")}`);
        for (const [k, ch] of Object.entries(input.chains)) console.log(`- ${k}: window ${ch.windowFrom}…${ch.windowTo}, state ${ch.stateBlock}`);
        console.log(`- codes on ${input.codes.chain}: ${input.codes.startBlock}…${input.codes.block}`);
        if (input.previous) {
            const missing = await rootsNotArrived(o.dir, input.previous, clientsFor(input, o.rpc));
            if (missing.length) {
                console.log(`warning: ${input.previous}'s root is not on ${missing.join(", ")} yet. If its proposal fails, delete ${o.cycle}/`);
                console.log(`         (nothing of it is committed yet), run \`reject ${input.previous}\`, then pin again.`);
            }
        }
        return 0;
    }
    const input = readCycleInput(join(o.dir, o.cycle, "input.json"));
    const clients = clientsFor(input, o.rpc);
    if (o.cmd === "reject") {
        if (!o.governor || !isAddress(o.governor)) throw new Error("reject needs --governor <the DAO's Governor address on the governance chain>");
        const governor = { client: createPublicClient({ transport: http(rpcUrlOf(input.governance.network, "ethereum", o.rpc), { retryCount: 5 }) }) as PublicClient, address: getAddress(o.governor) };
        const name = await rejectCycle({ dir: o.dir, cycle: o.cycle, reason: o.reason, clients, governor, notSubmitted: o.notSubmitted });
        console.log(`moved ${o.cycle} to ${join(o.dir, name)}: commit it; the next pin builds on ${input.previous ?? "nothing"}`);
        return 0;
    }
    if (o.cmd === "run") {
        await checkPinnedBlocks(input, clients);
        const reports = new Map<string, Report>();
        for (const n of cycleNames(o.dir)) if (n < o.cycle) reports.set(n, readReport(o.dir, n));
        const previousInput = input.previous ? readCycleInput(join(o.dir, input.previous, "input.json")) : null;
        const clicks = o.clicks ? (JSON.parse(readFileSync(o.clicks, "utf8")) as Record<string, number>) : undefined;
        const out = await runCycle({ input, clients, previousInput, reports, clicks });
        writeOutputs(join(o.dir, o.cycle), out);
        console.log(`wrote ${[...out.files.keys()].join(", ")} in ${join(o.dir, o.cycle)}`);
        for (const w of out.report.warnings) console.log(`warning: ${w}`);
        return 0;
    }
    const results = await checkCycles({ dir: o.dir, upTo: o.cycle, clients, only: o.only, checkPins: (i) => checkPinnedBlocks(i, clients) });
    let ok = true;
    for (const r of results) {
        console.log(`${r.cycle}: ${r.diffs.length ? r.diffs.join("; ") : "same"}`);
        ok &&= r.diffs.length === 0;
    }
    return ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().then(
        (code) => process.exit(code),
        (e) => {
            console.error(`refused: ${(e as Error).message}`);
            process.exit(1);
        },
    );
}
