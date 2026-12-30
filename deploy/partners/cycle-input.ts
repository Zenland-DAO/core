/**
 * @fileoverview One monthly cycle's input (docs/partners-spec.md §5.2): what `cycle.ts pin` writes and every other
 * command reads. Committed before the proposal and never edited afterwards: with it, the previous cycle's report and
 * public RPCs anyone gets the same numbers, trees and roots.
 *
 * Rules this file encodes:
 * - Cycle "2027-04" has its cut-off at 2027-04-01T00:00:00Z and the number 202704 (what `setRoot` takes).
 * - The window is in blocks per chain: fees paid in [windowFrom, windowTo]. windowTo = the last block with time ≤ the
 *   cut-off − 30 days (the hold); windowFrom = the previous cycle's windowTo + 1 (the first cycle: the factory's
 *   first block). stateBlock = the last block with time ≤ the cut-off: PartnerPayouts' balance, claims and root are
 *   read there. PartnerCodes is read on its chain at `codes.block` (its last block ≤ the cut-off).
 * - Chain keys are the proposal builder's ("ethereum", "arbitrum", "base", "polygon"); with governance network
 *   "sepolia" they mean Sepolia, Arbitrum Sepolia and Base Sepolia (no Polygon testnet).
 * - Amounts are strings of token units (JSON has no bigint).
 * - Testnets only (governance network "sepolia"; refused on mainnet): `test` moves the cut-off earlier than the
 *   month's start and shortens the hold, so a rehearsal counts today's deals without waiting a
 *   month. The cycle keeps its name and number; `cutoff` is then `test.cutoff`. Code paths are the same.
 */

import { readFileSync } from "node:fs";
import { getAddress, isAddress, type Address } from "viem";

export type ChainKey = "ethereum" | "arbitrum" | "base" | "polygon";
export const CHAIN_KEYS: readonly ChainKey[] = ["ethereum", "arbitrum", "base", "polygon"];

export const HOLD_SECONDS = 30 * 86_400;
export const DEFAULT_SHARE_BPS = 5000;

export interface TokenInput {
    symbol: string;
    address: Address;
    decimals: number;
    /** Smallest release per code, chain and token, in token units (20 whole tokens = "20000000" for 6 decimals). */
    minimum: string;
}

export interface ChainInput {
    chainId: number;
    /** The v2 factory (EscrowCreatedV2, ProtocolFeePaid). */
    factory: Address;
    /** This chain's PartnerPayouts. */
    payouts: Address;
    /** The fee treasury = the factory's owner (timelock / alias / Fx receiver): the proposal pays from here. */
    treasury: Address;
    tokens: TokenInput[];
    /** First block with the factory: deals are read from here. */
    startBlock: number;
    windowFrom: number;
    windowTo: number;
    stateBlock: number;
}

export type DropEntry = { code: string; reason: string } | { chain: ChainKey; escrow: Address; reason: string };

export interface ReinstateEntry {
    chain: ChainKey;
    escrow: Address;
    /** The cycle whose report lists the deal as dropped. */
    droppedIn: string;
    reason: string;
}

export interface CycleInput {
    format: 1;
    cycle: string;
    cutoff: string;
    /** When PartnerCodes was deployed (its block's time): deals created before it never count. */
    programStart: string;
    shareBps: number;
    previous: string | null;
    codes: { chain: ChainKey; chainId: number; address: Address; startBlock: number; block: number };
    chains: Partial<Record<ChainKey, ChainInput>>;
    /** The full current drop list (a code stays dropped while it is listed). */
    drop: DropEntry[];
    reinstate: ReinstateEntry[];
    /** Folder URL the tree files are published under; `tree-<chain>.json` is appended. */
    treeBaseUri: string;
    governance: { network: "mainnet" | "sepolia"; timelock?: Address; polygonReceiver?: Address };
    /** Testnets only: an earlier cut-off (≤ the month's start) and a shorter hold, in seconds (0…30 days). */
    test?: TestTiming;
}

export interface TestTiming {
    cutoff: string;
    holdSeconds: number;
}

/** The cut-off this input counts to (unix seconds): `test.cutoff` on a testnet rehearsal, else the month's start. */
export function cutoffOf(input: Pick<CycleInput, "cycle" | "test">): number {
    return input.test ? unixOf(input.test.cutoff) : cycleOf(input.cycle).cutoff;
}

/** The hold in seconds: 30 days, or `test.holdSeconds` on a testnet rehearsal. */
export function holdOf(input: Pick<CycleInput, "test">): number {
    return input.test ? input.test.holdSeconds : HOLD_SECONDS;
}

/** Checks a testnet timing against its cycle and network (the rules in the header). */
export function checkTestTiming(test: TestTiming, cycle: string, network: string): TestTiming {
    if (network !== "sepolia") fail("test timing is for the testnets only (governance.network sepolia)");
    const t = unixOf(test.cutoff);
    if (isoOf(t) !== test.cutoff) fail(`test.cutoff must be written as ${isoOf(t)}`);
    if (t > cycleOf(cycle).cutoff) fail(`test.cutoff must not be after ${isoOf(cycleOf(cycle).cutoff)}`);
    if (!Number.isSafeInteger(test.holdSeconds) || test.holdSeconds < 0 || test.holdSeconds > HOLD_SECONDS) fail("test.holdSeconds must be 0…30 days");
    return { cutoff: test.cutoff, holdSeconds: test.holdSeconds };
}

// ─────────────────────────────── cycles ───────────────────────────────

export interface Cycle {
    name: string;
    number: number;
    /** Unix seconds. */
    cutoff: number;
}

export function cycleOf(name: string): Cycle {
    const m = /^(\d{4})-(\d{2})$/.exec(name);
    const month = m ? Number(m[2]) : 0;
    if (!m || month < 1 || month > 12) throw new Error(`not a cycle: "${name}" (YYYY-MM)`);
    return { name, number: Number(m[1]) * 100 + month, cutoff: Date.UTC(Number(m[1]), month - 1, 1) / 1000 };
}

export function isoOf(unix: number): string {
    return new Date(unix * 1000).toISOString().replace(".000Z", "Z");
}

export function unixOf(iso: string): number {
    const t = Date.parse(iso);
    if (!Number.isFinite(t) || !/Z$/.test(iso)) throw new Error(`not a UTC time: "${iso}"`);
    return Math.floor(t / 1000);
}

// ─────────────────────────────── validation ───────────────────────────────

function fail(msg: string): never {
    throw new Error(`input: ${msg}`);
}

function addr(v: unknown, what: string): Address {
    if (typeof v !== "string" || !isAddress(v, { strict: false }) || /^0x0{40}$/i.test(v)) fail(`${what} is not an address`);
    return getAddress(v);
}

function block(v: unknown, what: string): number {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) fail(`${what} is not a block number`);
    return v;
}

/** Checks the shape and the rules that need no chain; returns the input with checksummed addresses. */
export function parseCycleInput(raw: unknown): CycleInput {
    const x = raw as CycleInput;
    if (x?.format !== 1) fail("format must be 1");
    const c = cycleOf(x.cycle);
    const test = x.test === undefined ? undefined : checkTestTiming(x.test, x.cycle, x.governance?.network);
    const cutoff = test ? unixOf(test.cutoff) : c.cutoff;
    if (x.cutoff !== isoOf(cutoff)) fail(`cutoff must be ${isoOf(cutoff)} for cycle ${x.cycle}`);
    const start = unixOf(x.programStart);
    if (start >= cutoff) fail("programStart is after the cut-off");
    if (!Number.isInteger(x.shareBps) || x.shareBps < 0 || x.shareBps > 10_000) fail("shareBps must be 0…10000");
    if (x.previous !== null) {
        if (cycleOf(x.previous).number >= c.number) fail("previous must be an earlier cycle");
    }
    if (!CHAIN_KEYS.includes(x.codes?.chain)) fail("codes.chain is not a chain key");
    const codes = {
        chain: x.codes.chain,
        chainId: x.codes.chainId,
        address: addr(x.codes.address, "codes.address"),
        startBlock: block(x.codes.startBlock, "codes.startBlock"),
        block: block(x.codes.block, "codes.block"),
    };
    if (!Number.isSafeInteger(codes.chainId) || codes.chainId <= 0) fail("codes.chainId");
    if (codes.startBlock > codes.block) fail("codes.startBlock is after codes.block");

    const chains: Partial<Record<ChainKey, ChainInput>> = {};
    const keys = Object.keys(x.chains ?? {});
    if (keys.length === 0) fail("no chains");
    for (const key of keys) {
        if (!CHAIN_KEYS.includes(key as ChainKey)) fail(`unknown chain key "${key}"`);
        const ch = x.chains[key as ChainKey]!;
        const where = `chains.${key}`;
        if (!Number.isSafeInteger(ch.chainId) || ch.chainId <= 0) fail(`${where}.chainId`);
        const tokens = (ch.tokens ?? []).map((t, i) => {
            if (!t.symbol || !Number.isInteger(t.decimals)) fail(`${where}.tokens[${i}]`);
            if (!/^[1-9]\d*$/.test(t.minimum)) fail(`${where}.tokens[${i}].minimum must be a positive integer string`);
            return { symbol: t.symbol, address: addr(t.address, `${where}.tokens[${i}].address`), decimals: t.decimals, minimum: t.minimum };
        });
        if (tokens.length === 0) fail(`${where} has no tokens`);
        if (new Set(tokens.map((t) => t.address)).size !== tokens.length) fail(`${where} lists a token twice`);
        const out: ChainInput = {
            chainId: ch.chainId,
            factory: addr(ch.factory, `${where}.factory`),
            payouts: addr(ch.payouts, `${where}.payouts`),
            treasury: addr(ch.treasury, `${where}.treasury`),
            tokens,
            startBlock: block(ch.startBlock, `${where}.startBlock`),
            windowFrom: block(ch.windowFrom, `${where}.windowFrom`),
            windowTo: block(ch.windowTo, `${where}.windowTo`),
            stateBlock: block(ch.stateBlock, `${where}.stateBlock`),
        };
        if (out.windowFrom < out.startBlock) fail(`${where}.windowFrom is before startBlock`);
        if (out.windowTo + 1 < out.windowFrom) fail(`${where}.windowTo is before windowFrom`);
        if (out.stateBlock < out.windowTo) fail(`${where}.stateBlock is before windowTo`);
        chains[key as ChainKey] = out;
    }
    if (x.codes.chain in chains && chains[x.codes.chain]!.chainId !== codes.chainId) fail("codes.chainId differs from its chain's");

    const drop: DropEntry[] = (x.drop ?? []).map((d, i) => {
        if (!d.reason?.trim()) fail(`drop[${i}] has no reason`);
        if ("code" in d) return { code: d.code, reason: d.reason };
        if (!(d.chain in chains)) fail(`drop[${i}].chain is not in chains`);
        return { chain: d.chain, escrow: addr(d.escrow, `drop[${i}].escrow`), reason: d.reason };
    });
    const reinstate: ReinstateEntry[] = (x.reinstate ?? []).map((r, i) => {
        if (!r.reason?.trim()) fail(`reinstate[${i}] has no reason`);
        if (!(r.chain in chains)) fail(`reinstate[${i}].chain is not in chains`);
        if (cycleOf(r.droppedIn).number >= c.number) fail(`reinstate[${i}].droppedIn must be an earlier cycle`);
        return { chain: r.chain, escrow: addr(r.escrow, `reinstate[${i}].escrow`), droppedIn: r.droppedIn, reason: r.reason };
    });
    const key = (e: { chain: string; escrow: string }) => `${e.chain}:${e.escrow.toLowerCase()}`;
    const dropped = new Set(drop.filter((d) => "escrow" in d).map((d) => key(d as { chain: string; escrow: string })));
    for (const r of reinstate) if (dropped.has(key(r))) fail(`${r.escrow} is both dropped and reinstated`);
    if (new Set(reinstate.map(key)).size !== reinstate.length) fail("a deal is reinstated twice");

    if (!/^https?:\/\/.+\/$/.test(x.treeBaseUri ?? "")) fail("treeBaseUri must be an http(s) URL ending in /");
    const g = x.governance;
    if (g?.network !== "mainnet" && g?.network !== "sepolia") fail("governance.network must be mainnet or sepolia");
    const governance: CycleInput["governance"] = { network: g.network };
    if (g.timelock !== undefined) governance.timelock = addr(g.timelock, "governance.timelock");
    if (g.polygonReceiver !== undefined) governance.polygonReceiver = addr(g.polygonReceiver, "governance.polygonReceiver");

    return {
        format: 1,
        cycle: x.cycle,
        cutoff: x.cutoff,
        programStart: x.programStart,
        shareBps: x.shareBps,
        previous: x.previous,
        codes,
        chains,
        drop,
        reinstate,
        treeBaseUri: x.treeBaseUri,
        governance,
        ...(test ? { test } : {}),
    };
}

/** The rules between this input and the previous one: same settings where they must match, windows back to back. */
export function checkAgainstPrevious(input: CycleInput, previous: CycleInput | null): void {
    if (input.previous === null) {
        if (previous) fail("previous is null but an earlier input was given");
        for (const [k, ch] of Object.entries(input.chains)) {
            if (ch.windowFrom !== ch.startBlock) fail(`chains.${k}: the first cycle's window starts at the factory's first block`);
        }
        return;
    }
    if (!previous || previous.cycle !== input.previous) fail(`previous cycle ${input.previous} not loaded`);
    if (previous.programStart !== input.programStart) fail("programStart differs from the previous cycle's");
    if (cutoffOf(input) <= cutoffOf(previous)) fail("the cut-off must be after the previous cycle's");
    const sameCodes = JSON.stringify({ ...previous.codes, block: 0 }) === JSON.stringify({ ...input.codes, block: 0 });
    if (!sameCodes) fail("codes (chain, address, startBlock) differ from the previous cycle's");
    if (input.codes.block < previous.codes.block) fail("codes.block goes back");
    for (const [k, prev] of Object.entries(previous.chains)) {
        const ch = input.chains[k as ChainKey];
        if (!ch) fail(`chains.${k} was in the previous cycle: a chain can't be left out (its pending would be lost)`);
        if (ch.chainId !== prev.chainId || ch.factory !== prev.factory || ch.payouts !== prev.payouts || ch.startBlock !== prev.startBlock) {
            fail(`chains.${k}: chainId, factory, payouts and startBlock must stay as in the previous cycle`);
        }
        if (ch.windowFrom !== prev.windowTo + 1) fail(`chains.${k}.windowFrom must be ${prev.windowTo + 1} (the previous windowTo + 1)`);
    }
    for (const [k, ch] of Object.entries(input.chains)) {
        if (!previous.chains[k as ChainKey] && ch.windowFrom !== ch.startBlock) fail(`chains.${k}: a new chain's window starts at its factory's first block`);
    }
}

export function readCycleInput(path: string): CycleInput {
    return parseCycleInput(JSON.parse(readFileSync(path, "utf8")));
}
