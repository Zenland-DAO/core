/**
 * @fileoverview One cycle end to end (docs/partners-spec.md §5.3–§5.6, §7): read → count → trees → state → funding →
 * report and proposal, then write or compare the files. `cycle.ts` is the command around it; the tests call it on a
 * local chain. Never sends a transaction and holds no key.
 *
 * Files in `<cycles dir>/<YYYY-MM>/` (committed with the proposal):
 *   input.json           written by `pin`, never edited afterwards
 *   report.json          the numbers (what `check` compares; zen.land reads `codes[].amounts[].pending`)
 *   report.md            the same for people (+ GA4 clicks when given; not compared)
 *   tree-<chain>.json    OpenZeppelin StandardMerkleTree dump, its URL goes into setRoot
 *   proposal-input.json  the cross-chain builder's input (deploy/governance), absent when nothing changes on-chain
 *   proposal.json        the builder's output
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatUnits, isAddressEqual, type Hex, type PublicClient } from "viem";
import { buildProposal, proposalToJson, type Action, type ProposalInput } from "../governance/crossChain.ts";
import { CHAIN_KEYS, checkAgainstPrevious, cutoffOf, cycleOf, holdOf, isoOf, readCycleInput, type ChainKey, type CycleInput } from "./cycle-input.ts";
import { countCycle, finishCycle, REASONS, type Report } from "./cycle-count.ts";
import { readCycleFacts, readPayoutsState, type Clients, type PayoutsState } from "./cycle-read.ts";
import { buildPayoutTree } from "./tree.ts";

export interface CycleOutputs {
    report: Report;
    /** file name → content */
    files: Map<string, string>;
}

/** Files `check` compares byte for byte (report.md carries the optional clicks, so it isn't). */
export function comparedFiles(files: ReadonlyMap<string, string>): string[] {
    return [...files.keys()].filter((f) => f.endsWith(".json")).sort();
}

const json = (x: unknown) => `${JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;

// ─────────────────────────────── history ───────────────────────────────

/**
 * The cycle history: folders named exactly <YYYY-MM> that hold an input. A cycle the DAO voted down is renamed
 * `<YYYY-MM>-rejected` by `cycle.ts reject` (spec §5.4), so it leaves the history: nothing of it was paid.
 */
export function cycleNames(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((n) => /^\d{4}-\d{2}$/.test(n) && existsSync(join(dir, n, "input.json"))).sort();
}

export function readReport(dir: string, cycle: string): Report {
    const path = join(dir, cycle, "report.json");
    if (!existsSync(path)) throw new Error(`no report for ${cycle} (${path})`);
    return JSON.parse(readFileSync(path, "utf8")) as Report;
}

/**
 * A reinstated deal must be listed as dropped in the report of `droppedIn` and not counted in any report since
 * (spec §5.4), so it is paid at most once.
 */
export function checkReinstate(input: CycleInput, reports: ReadonlyMap<string, Report>): void {
    for (const r of input.reinstate) {
        const was = reports.get(r.droppedIn)?.deals.find((d) => d.chain === r.chain && isAddressEqual(d.escrow, r.escrow));
        if (!was || (was.reason !== "deal-dropped" && was.reason !== "code-dropped")) {
            throw new Error(`reinstate ${r.chain} ${r.escrow}: the ${r.droppedIn} report doesn't list it as dropped`);
        }
        for (const [name, rep] of reports) {
            if (cycleOf(name).number <= cycleOf(r.droppedIn).number) continue;
            if (rep.deals.some((d) => d.chain === r.chain && isAddressEqual(d.escrow, r.escrow) && d.counted)) {
                throw new Error(`reinstate ${r.chain} ${r.escrow}: already counted in ${name}`);
            }
        }
    }
}

// ─────────────────────────────── the cycle ───────────────────────────────

export async function runCycle(args: {
    input: CycleInput;
    clients: Clients;
    previousInput: CycleInput | null;
    /** Reports of earlier cycles by name (the previous one and every one a reinstated deal names). */
    reports: ReadonlyMap<string, Report>;
    clicks?: Record<string, number>;
    /** The builder's launch values (tests pass a stand-in); default: deploy/v2/mainnet-launch.json. */
    launch?: { timelock: string | null };
}): Promise<CycleOutputs> {
    const { input, clients } = args;
    checkAgainstPrevious(input, args.previousInput);
    const previous = input.previous ? args.reports.get(input.previous) ?? null : null;
    if (input.previous && !previous) throw new Error(`no report for the previous cycle ${input.previous}`);
    checkReinstate(input, args.reports);

    const facts = await readCycleFacts(input, clients);
    const counted = countCycle(input, facts, previous);

    const files = new Map<string, string>();
    const roots: Partial<Record<ChainKey, Hex>> = {};
    const states: Partial<Record<ChainKey, PayoutsState>> = {};
    for (const [chain, ch] of Object.entries(input.chains) as [ChainKey, NonNullable<CycleInput["chains"][ChainKey]>][]) {
        const leaves = counted.leaves[chain] ?? [];
        if (leaves.length > 0) {
            const tree = buildPayoutTree(ch.chainId, ch.payouts, leaves.map((l) => ({ account: l.account, token: l.token, cumulative: l.cumulative })));
            roots[chain] = tree.root as Hex;
            files.set(`tree-${chain}.json`, json(tree.dump()));
        }
        states[chain] = await readPayoutsState(clients[chain]!, ch, leaves);
    }
    const report = finishCycle(input, counted, roots, states, previous);
    files.set("report.json", json(report));

    const proposalInput = proposalInputOf(input, report);
    if (proposalInput) {
        files.set("proposal-input.json", json(proposalInput));
        const proposal = args.launch ? buildProposal(proposalInput, args.launch as never) : buildProposal(proposalInput);
        files.set("proposal.json", `${proposalToJson(proposal)}\n`);
    }
    files.set("report.md", reportMarkdown(input, report, args.clicks));
    return { report, files };
}

// ─────────────────────────────── proposal ───────────────────────────────

/** Per chain: each token's funding transfer from the treasury, then setRoot (spec §5.5). null = nothing to do on-chain. */
export function proposalInputOf(input: CycleInput, report: Report): ProposalInput | null {
    const actions: Action[] = [];
    for (const chain of CHAIN_KEYS) {
        const rc = report.chains[chain];
        if (!rc) continue;
        for (const t of rc.tokens) {
            if (BigInt(t.funding) > 0n) actions.push({ chain, target: t.token, signature: "transfer(address,uint256)", args: [rc.payouts, t.funding] });
        }
        if (rc.setRoot) actions.push({ chain, target: rc.payouts, signature: "setRoot(uint256,bytes32,string)", args: [String(report.number), rc.root, rc.treeUri] });
    }
    if (actions.length === 0) return null;
    const lines = [`Partner program, cycle ${input.cycle}: pays partners their share of the protocol fees counted up to ${isoOf(cutoffOf(input) - holdOf(input))}.`];
    for (const chain of CHAIN_KEYS) {
        const rc = report.chains[chain];
        if (!rc) continue;
        const funded = rc.tokens.filter((t) => BigInt(t.funding) > 0n).map((t) => `${formatUnits(BigInt(t.funding), t.decimals)} ${t.symbol}`);
        if (funded.length === 0 && !rc.setRoot) continue;
        lines.push(`- ${chain}: ${funded.length ? `fund PartnerPayouts ${rc.payouts} with ${funded.join(", ")}` : "no funding"}` +
            `${rc.setRoot ? `; root ${rc.root} (tree ${rc.treeUri})` : ""}.`);
    }
    lines.push(`Report: ${input.treeBaseUri}report.md. Anyone reproduces it with \`node deploy/partners/cycle.ts check ${input.cycle}\` in Zenland-DAO/core.`);
    if (report.drops.length) lines.push(`Dropped: ${report.drops.map((d) => ("code" in d ? `code ${d.code}` : `deal ${d.chain} ${d.escrow}`) + ` (${d.reason})`).join("; ")}.`);
    if (report.reinstated.length) lines.push(`Reinstated: ${report.reinstated.map((r) => `${r.chain} ${r.escrow} (${r.reason})`).join("; ")}.`);
    const p: ProposalInput = { network: input.governance.network, title: `Partner payouts ${input.cycle}`, summary: lines.join("\n"), actions };
    if (input.governance.timelock) p.timelock = input.governance.timelock;
    if (input.governance.polygonReceiver) p.polygonReceiver = input.governance.polygonReceiver;
    return p;
}

// ─────────────────────────────── report.md ───────────────────────────────

export function reportMarkdown(input: CycleInput, r: Report, clicks?: Record<string, number>): string {
    const tokenOf = (chain: ChainKey, token: string) => input.chains[chain]?.tokens.find((t) => isAddressEqual(t.address, token as never));
    const fmt = (chain: ChainKey, token: string, v: string) => {
        const t = tokenOf(chain, token);
        return t ? `${formatUnits(BigInt(v), t.decimals)} ${t.symbol}` : v;
    };
    const out: string[] = [];
    out.push(`# Partner program: cycle ${r.cycle}`, "");
    out.push(`Cut-off ${input.cutoff}. Counts the protocol fees paid up to ${isoOf(cutoffOf(input) - holdOf(input))} (${input.test ? `testnet rehearsal: ${input.test.holdSeconds} s hold` : "30-day hold"}), ` +
        `share ${r.shareBps / 100} %, program start ${input.programStart}. Previous cycle: ${input.previous ?? "none (first cycle)"}.`, "");
    out.push("## Per chain and token", "");
    out.push("| Chain | Token | Deals | Volume | Fees | Counted | Released | Pending | Owed in total | Claimed | Balance | Funding |");
    out.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const chain of CHAIN_KEYS) {
        const rc = r.chains[chain];
        if (!rc) continue;
        for (const t of rc.tokens) {
            const f = (v: string) => formatUnits(BigInt(v), t.decimals);
            out.push(`| ${chain} | ${t.symbol} | ${t.deals} | ${f(t.volume)} | ${f(t.fees)} | ${f(t.counted)} | ${f(t.released)} | ${f(t.pending)} | ${f(t.cumulative)} | ${f(t.claimed)} | ${f(t.balance)} | ${f(t.funding)} |`);
        }
    }
    out.push("", "## Per code", "");
    const withClicks = clicks !== undefined;
    out.push(`| Code | Payout address | Chain | Deals | Volume | Fees | Share counted | Pending before | Released | Pending now |${withClicks ? " Clicks |" : ""}`);
    out.push(`|---|---|---|---|---|---|---|---|---|---|${withClicks ? "---|" : ""}`);
    for (const c of r.codes) {
        const name = c.dropped ? `${c.code} (dropped)` : c.code;
        const click = withClicks ? ` ${clicks![c.code] ?? 0} |` : "";
        if (c.amounts.length === 0) out.push(`| ${name} | ${c.payout} | — | 0 | | | | | | |${click}`);
        for (const a of c.amounts) {
            const f = (v: string) => fmt(a.chain, a.token, v);
            out.push(`| ${name} | ${c.payout} | ${a.chain} | ${a.deals} | ${f(a.volume)} | ${f(a.fees)} | ${f(a.counted)} | ${f(a.pendingBefore)} | ${f(a.released)} | ${f(a.pending)} |${click}`);
        }
    }
    if (withClicks) {
        const extra = Object.keys(clicks!).filter((k) => !r.codes.some((c) => c.code === k)).sort();
        if (extra.length) out.push("", `Clicks on codes with no deal yet: ${extra.map((k) => `${k} ${clicks![k]}`).join(", ")}.`);
    }
    out.push("", "## Deals that carried a code and didn't count", "");
    const notCounted = r.deals.filter((d) => !d.counted);
    if (notCounted.length === 0) out.push("None.");
    for (const reason of REASONS) {
        const ds = notCounted.filter((d) => d.reason === reason);
        if (ds.length === 0) continue;
        out.push(`- **${reason}** (${ds.length}): ${ds.map((d) => `${d.chain} ${d.escrow}${d.code ? ` (${d.code})` : ""}`).join(", ")}`);
    }
    out.push("", "## Dropped and reinstated", "");
    if (r.drops.length === 0 && r.reinstated.length === 0) out.push("None.");
    for (const d of r.drops) out.push(`- Dropped ${"code" in d ? `code ${d.code}` : `deal ${d.chain} ${d.escrow}`}: ${d.reason}`);
    for (const x of r.reinstated) out.push(`- Reinstated ${x.chain} ${x.escrow} (dropped in ${x.droppedIn}): ${x.reason}`);
    out.push("", "## Roots", "");
    for (const chain of CHAIN_KEYS) {
        const rc = r.chains[chain];
        if (!rc) continue;
        out.push(`- ${chain} (PartnerPayouts ${rc.payouts}): ${rc.root ? `root ${rc.root}, ${rc.setRoot ? "set by this proposal" : "already on-chain"}, tree ${rc.treeUri}` : "no tree yet"}`);
    }
    if (r.warnings.length) {
        out.push("", "## Warnings", "");
        for (const w of r.warnings) out.push(`- ${w}`);
    }
    out.push("", "## Reproduce", "", "```", `node deploy/partners/cycle.ts check ${r.cycle}`, "```", "");
    out.push("Public RPCs are enough: the input pins one block per chain. `check` recomputes every cycle from the first and " +
        "compares report.json, the trees and the proposal byte for byte.", "");
    return out.join("\n");
}

// ─────────────────────────────── files ───────────────────────────────

export function writeOutputs(dir: string, outputs: CycleOutputs): void {
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of outputs.files) writeFileSync(join(dir, name), content);
}

/** The files that differ from the committed ones (missing or extra JSON files count). */
export function compareOutputs(dir: string, outputs: CycleOutputs): string[] {
    const diffs: string[] = [];
    const want = comparedFiles(outputs.files);
    for (const name of want) {
        const path = join(dir, name);
        if (!existsSync(path)) diffs.push(`${name}: missing`);
        else if (readFileSync(path, "utf8") !== outputs.files.get(name)) diffs.push(`${name}: differs`);
    }
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        if (name.endsWith(".json") && name !== "input.json" && !want.includes(name)) diffs.push(`${name}: not produced by the recount`);
    }
    return diffs;
}

/**
 * Recomputes cycles in order and compares each with its committed files. `only`: just that cycle, from the committed
 * previous report; otherwise every cycle from the first up to `upTo`, each from the recomputed previous.
 */
export async function checkCycles(args: {
    dir: string;
    upTo: string;
    clients: Clients;
    only?: boolean;
    launch?: { timelock: string | null };
    checkPins?: (input: CycleInput) => Promise<void>;
}): Promise<{ cycle: string; diffs: string[] }[]> {
    const names = cycleNames(args.dir).filter((n) => n <= args.upTo);
    if (!names.includes(args.upTo)) throw new Error(`no input for ${args.upTo} in ${args.dir}`);
    const todo = args.only ? [args.upTo] : names;
    const reports = new Map<string, Report>();
    if (args.only) for (const n of names) if (n < args.upTo) reports.set(n, readReport(args.dir, n));
    const results: { cycle: string; diffs: string[] }[] = [];
    for (const name of todo) {
        const input = readCycleInput(join(args.dir, name, "input.json"));
        if (input.cycle !== name) throw new Error(`${name}/input.json says cycle ${input.cycle}`);
        const before = names[names.indexOf(name) - 1] ?? null;
        if (input.previous !== before) throw new Error(`${name} builds on ${input.previous ?? "nothing"}, but the cycle before it is ${before ?? "none"}`);
        if (args.checkPins) await args.checkPins(input);
        const previousInput = input.previous ? readCycleInput(join(args.dir, input.previous, "input.json")) : null;
        const out = await runCycle({ input, clients: args.clients, previousInput, reports, launch: args.launch });
        const diffs = compareOutputs(join(args.dir, name), out);
        results.push({ cycle: name, diffs });
        reports.set(name, out.report);
        if (diffs.length) break;
    }
    return results;
}

/** The pinned blocks follow the rule: windowTo and stateBlock are the last blocks at or before their times. */
export async function checkPinnedBlocks(input: CycleInput, clients: Clients): Promise<void> {
    const cut = cutoffOf(input);
    const lastAtOrBefore = async (client: PublicClient, n: number, t: number, what: string) => {
        const at = Number((await client.getBlock({ blockNumber: BigInt(n) })).timestamp);
        const next = await client.getBlock({ blockNumber: BigInt(n + 1) }).catch(() => null);
        if (at > t || !next || Number(next.timestamp) <= t) throw new Error(`${what} = ${n} is not the last block at or before ${isoOf(t)}`);
    };
    for (const [chain, ch] of Object.entries(input.chains) as [ChainKey, NonNullable<CycleInput["chains"][ChainKey]>][]) {
        const c = clients[chain]!;
        await lastAtOrBefore(c, ch.windowTo, cut - holdOf(input), `${chain}.windowTo`);
        await lastAtOrBefore(c, ch.stateBlock, cut, `${chain}.stateBlock`);
    }
    await lastAtOrBefore(clients[input.codes.chain]!, input.codes.block, cut, "codes.block");
}
