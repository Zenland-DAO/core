/**
 * @fileoverview The money rules of one cycle (docs/partners-spec.md §4, §5.3–§5.5), pure: facts in, report out.
 * No network, so every rule is tested on hand-made facts (test/typescript/partners/PartnerCycleCount.test.ts) and on
 * a local chain (PartnerCycle.test.ts).
 *
 * Per deal the script lists (fee in the window, or created in it), the first reason that applies, in this order:
 *   not-readable       the paying call couldn't be tied to the buyer, and our registry's bytes are in the transaction
 *   not-registered     the code isn't in PartnerCodes at codes.block
 *   registered-after-deal  registeredAt ≥ the creation block's time
 *   own-deal           the buyer or the seller is the code's owner or any payout address it ever had (to codes.block)
 *   before-program     created before programStart
 *   token-not-listed   the token isn't in the chain's list
 *   no-fee             nothing reached the treasury (zero fee, or an order refunded before its seller committed)
 *   fee-not-paid-yet   an order still waiting for its seller at windowTo (it may count in a later cycle)
 *   deal-dropped       the input's drop list names the deal
 *   code-dropped       the input's drop list names the code
 * A deal with no code of ours (or unreadable without our bytes) is not listed. A counted deal's share is
 * floor(fee × shareBps / 10000). A reinstated deal ignores the drops and must have its fee paid by windowTo.
 *
 * Then per (code, chain, token): pending = previous pending + counted shares; released when pending ≥ the token's
 * minimum and the code isn't dropped (all of it, to the payout address at codes.block), else carried over. Per
 * (account, chain, token): cumulative = previous + released, never lower. Funding (after the state reads) =
 * max(0, Σ cumulative − Σ claimed − balance) per chain and token.
 */

import { getAddress, isAddressEqual, type Address, type Hex } from "viem";
import type { ChainKey, CycleInput } from "./cycle-input.ts";
import { cycleOf, unixOf } from "./cycle-input.ts";
import type { CodeFact, CycleFacts, DealFact, PayoutsState } from "./cycle-read.ts";

export type Reason =
    | "not-readable"
    | "not-registered"
    | "registered-after-deal"
    | "own-deal"
    | "before-program"
    | "token-not-listed"
    | "no-fee"
    | "fee-not-paid-yet"
    | "deal-dropped"
    | "code-dropped";

export const REASONS: readonly Reason[] = [
    "not-readable",
    "not-registered",
    "registered-after-deal",
    "own-deal",
    "before-program",
    "token-not-listed",
    "no-fee",
    "fee-not-paid-yet",
    "deal-dropped",
    "code-dropped",
];

/** A deal as the report lists it. Amounts are strings of token units. No buyer or seller: the escrow says it. */
export interface ReportDeal {
    chain: ChainKey;
    escrow: Address;
    txHash: Hex;
    role: "offer" | "order";
    code: string | null;
    via: string | null;
    token: Address;
    amount: string;
    fee: string;
    share: string;
    createdAt: number;
    feeAt: number | null;
    counted: boolean;
    reason: Reason | null;
    reinstated: boolean;
}

export interface ReportCodeAmount {
    chain: ChainKey;
    token: Address;
    symbol: string;
    /** Released only at or above this (token units). */
    minimum: string;
    deals: number;
    volume: string;
    fees: string;
    counted: string;
    pendingBefore: string;
    released: string;
    /** Carried to the next cycle (below the minimum, or the code is dropped). zen.land shows it. */
    pending: string;
}

export interface ReportCode {
    code: string;
    owner: Address;
    /** Releases go here (the payout address at codes.block). */
    payout: Address;
    registeredAt: number;
    dropped: boolean;
    amounts: ReportCodeAmount[];
}

export interface ReportAccount {
    chain: ChainKey;
    account: Address;
    token: Address;
    symbol: string;
    before: string;
    released: string;
    /** Everything released to this account on this chain in this token since the program began (the tree's leaf). */
    cumulative: string;
}

export interface ReportChainToken {
    token: Address;
    symbol: string;
    decimals: number;
    deals: number;
    volume: string;
    fees: string;
    counted: string;
    released: string;
    pending: string;
    cumulative: string;
    claimed: string;
    balance: string;
    funding: string;
    treasuryBalance: string;
}

export interface ReportChain {
    chainId: number;
    payouts: Address;
    tokens: ReportChainToken[];
    /** The new tree's root (null = nothing released on this chain yet). */
    root: Hex | null;
    treeFile: string | null;
    treeUri: string | null;
    onChainRoot: Hex;
    onChainCycle: number;
    /** Whether the proposal sets the root on this chain. */
    setRoot: boolean;
}

export interface Report {
    format: 1;
    cycle: string;
    number: number;
    shareBps: number;
    chains: Partial<Record<ChainKey, ReportChain>>;
    codes: ReportCode[];
    accounts: ReportAccount[];
    deals: ReportDeal[];
    drops: CycleInput["drop"];
    reinstated: CycleInput["reinstate"];
    warnings: string[];
}

/** What the previous report hands to this cycle. */
export interface Carry {
    /** `${code}|${chain}|${token}` (token lower case) → pending */
    pending: Map<string, bigint>;
    /** `${chain}|${account}|${token}` (lower case) → cumulative */
    cumulative: Map<string, bigint>;
}

export function carryOf(previous: Report | null): Carry {
    const pending = new Map<string, bigint>();
    const cumulative = new Map<string, bigint>();
    for (const c of previous?.codes ?? []) {
        for (const a of c.amounts) if (BigInt(a.pending) > 0n) pending.set(`${c.code}|${a.chain}|${a.token.toLowerCase()}`, BigInt(a.pending));
    }
    for (const a of previous?.accounts ?? []) cumulative.set(`${a.chain}|${a.account.toLowerCase()}|${a.token.toLowerCase()}`, BigInt(a.cumulative));
    return { pending, cumulative };
}

// ─────────────────────────────── per deal ───────────────────────────────

export function judgeDeal(d: DealFact, input: CycleInput, codes: ReadonlyMap<string, CodeFact>): { code: string | null; reason: Reason | null } | null {
    if (d.code.kind === "none") return null;
    if (d.code.kind === "not-readable") return d.code.registryBytes ? { code: null, reason: "not-readable" } : null;
    const code = d.code.code;
    const c = codes.get(code);
    if (!c) return { code, reason: "not-registered" };
    if (c.registeredAt >= d.createdAt) return { code, reason: "registered-after-deal" };
    const own = [c.owner, ...c.payouts];
    if (own.some((a) => isAddressEqual(a, d.buyer) || isAddressEqual(a, d.seller))) return { code, reason: "own-deal" };
    if (d.createdAt < unixOf(input.programStart)) return { code, reason: "before-program" };
    if (!input.chains[d.chain]!.tokens.some((t) => isAddressEqual(t.address, d.token))) return { code, reason: "token-not-listed" };
    if (d.feeState === "none" || d.feeState === "refunded") return { code, reason: "no-fee" };
    if (d.feeState === "waiting") return { code, reason: "fee-not-paid-yet" };
    if (!d.reinstated) {
        if (input.drop.some((x) => "escrow" in x && x.chain === d.chain && isAddressEqual(x.escrow, d.escrow))) return { code, reason: "deal-dropped" };
        if (input.drop.some((x) => "code" in x && x.code === code)) return { code, reason: "code-dropped" };
    }
    return { code, reason: null };
}

// ─────────────────────────────── the cycle ───────────────────────────────

export interface Counted {
    report: Report;
    /** Leaves per chain, for the state reads and the trees. */
    leaves: Partial<Record<ChainKey, { account: Address; token: Address; cumulative: bigint }[]>>;
}

const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);

/** Steps 1–5 of spec §5.3: deals, pending, releases, cumulative amounts. The chain parts of the report are filled by `finishCycle`. */
export function countCycle(input: CycleInput, facts: CycleFacts, previous: Report | null): Counted {
    const warnings: string[] = [];
    const carry = carryOf(previous);
    const deals: ReportDeal[] = [];
    const tokenOf = (chain: ChainKey, token: string) => input.chains[chain]!.tokens.find((t) => isAddressEqual(t.address, token as Address));

    // 1. Deals.
    const counted = new Map<string, { deals: number; volume: bigint; fees: bigint; share: bigint }>(); // code|chain|token
    for (const [chain, cf] of Object.entries(facts.chains) as [ChainKey, NonNullable<CycleFacts["chains"][ChainKey]>][]) {
        const ordered = [...cf.deals].sort((a, b) => a.createdBlock - b.createdBlock || a.escrow.localeCompare(b.escrow));
        for (const d of ordered) {
            if (d.role === "offer" && d.fee && d.fee.amount !== d.termsProtocolFee) {
                warnings.push(`${chain} ${d.escrow}: ProtocolFeePaid ${d.fee.amount} ≠ the event's protocolFee ${d.termsProtocolFee}`);
            }
            if (d.reinstated && d.feeState !== "paid") throw new Error(`${chain} ${d.escrow}: reinstated, but no fee reached the treasury by windowTo`);
            const j = judgeDeal(d, input, facts.codes);
            if (!j) {
                if (d.reinstated) throw new Error(`${chain} ${d.escrow}: reinstated, but it carries no readable code`);
                continue;
            }
            const share = j.reason === null ? (d.fee!.amount * BigInt(input.shareBps)) / 10_000n : 0n;
            deals.push({
                chain,
                escrow: getAddress(d.escrow),
                txHash: d.txHash,
                role: d.role,
                code: j.code,
                via: d.code.kind === "code" ? d.code.via : null,
                token: getAddress(d.token),
                amount: d.amount.toString(),
                fee: (d.fee?.amount ?? 0n).toString(),
                share: share.toString(),
                createdAt: d.createdAt,
                feeAt: d.fee?.at ?? null,
                counted: j.reason === null,
                reason: j.reason,
                reinstated: d.reinstated,
            });
            if (j.reason === null) {
                const k = `${j.code}|${chain}|${d.token.toLowerCase()}`;
                const c = counted.get(k) ?? { deals: 0, volume: 0n, fees: 0n, share: 0n };
                counted.set(k, { deals: c.deals + 1, volume: c.volume + d.amount, fees: c.fees + d.fee!.amount, share: c.share + share });
            }
        }
    }

    // 2–3. Pending and releases per (code, chain, token).
    const keys = new Set([...carry.pending.keys(), ...counted.keys()]);
    const droppedCodes = new Set(input.drop.filter((x) => "code" in x).map((x) => (x as { code: string }).code));
    const codes = new Map<string, ReportCode>();
    const released = new Map<string, bigint>(); // chain|account|token
    for (const k of [...keys].sort()) {
        const [code, chain, token] = k.split("|") as [string, ChainKey, string];
        const c = facts.codes.get(code);
        if (!c) throw new Error(`pending for "${code}", which isn't registered`);
        if (!input.chains[chain]) throw new Error(`pending for "${code}" on ${chain}, which is no longer in the input`);
        const t = tokenOf(chain, token);
        const before = carry.pending.get(k) ?? 0n;
        const n = counted.get(k) ?? { deals: 0, volume: 0n, fees: 0n, share: 0n };
        const total = before + n.share;
        const dropped = droppedCodes.has(code);
        let out = 0n;
        if (!t) warnings.push(`"${code}" has ${total} pending on ${chain} in ${token}, a token no longer listed: carried over`);
        else if (!dropped && total >= BigInt(t.minimum)) out = total;
        if (out > 0n) add(released, `${chain}|${c.payout.toLowerCase()}|${token}`, out);
        const entry = codes.get(code) ?? { code, owner: getAddress(c.owner), payout: getAddress(c.payout), registeredAt: c.registeredAt, dropped, amounts: [] };
        entry.amounts.push({
            chain,
            token: getAddress(token),
            symbol: t?.symbol ?? "?",
            minimum: t?.minimum ?? "0",
            deals: n.deals,
            volume: n.volume.toString(),
            fees: n.fees.toString(),
            counted: n.share.toString(),
            pendingBefore: before.toString(),
            released: out.toString(),
            pending: (total - out).toString(),
        });
        codes.set(code, entry);
    }
    // Codes with only uncounted deals are listed too (their deals are in `deals`), without amounts.
    for (const d of deals) {
        if (d.code && !codes.has(d.code) && facts.codes.has(d.code)) {
            const c = facts.codes.get(d.code)!;
            codes.set(d.code, { code: d.code, owner: getAddress(c.owner), payout: getAddress(c.payout), registeredAt: c.registeredAt, dropped: droppedCodes.has(d.code), amounts: [] });
        }
    }

    // 4. Cumulative per (chain, account, token).
    const accountKeys = new Set([...carry.cumulative.keys(), ...released.keys()]);
    const accounts: ReportAccount[] = [];
    const leaves: Counted["leaves"] = {};
    for (const k of [...accountKeys].sort()) {
        const [chain, account, token] = k.split("|") as [ChainKey, string, string];
        if (!input.chains[chain]) throw new Error(`cumulative for ${account} on ${chain}, which is no longer in the input`);
        const before = carry.cumulative.get(k) ?? 0n;
        const r = released.get(k) ?? 0n;
        const cumulative = before + r;
        accounts.push({
            chain,
            account: getAddress(account),
            token: getAddress(token),
            symbol: tokenOf(chain, token)?.symbol ?? "?",
            before: before.toString(),
            released: r.toString(),
            cumulative: cumulative.toString(),
        });
        if (cumulative > 0n) (leaves[chain] ??= []).push({ account: getAddress(account), token: getAddress(token), cumulative });
    }

    const report: Report = {
        format: 1,
        cycle: input.cycle,
        number: cycleOf(input.cycle).number,
        shareBps: input.shareBps,
        chains: {},
        codes: [...codes.values()].sort((a, b) => a.code.localeCompare(b.code)),
        accounts,
        deals,
        drops: input.drop,
        reinstated: input.reinstate,
        warnings,
    };
    return { report, leaves };
}

/**
 * Steps 5–6 and the proposal decision: per chain the root (from `roots`), the state at stateBlock and the funding.
 * `previous` (the previous cycle's report) only decides a warning: its root is missing on a chain where it set one.
 */
export function finishCycle(
    input: CycleInput,
    counted: Counted,
    roots: Partial<Record<ChainKey, Hex>>,
    states: Partial<Record<ChainKey, PayoutsState>>,
    previous: Report | null = null,
): Report {
    const report = counted.report;
    const number = cycleOf(input.cycle).number;
    for (const [chain, ch] of Object.entries(input.chains) as [ChainKey, NonNullable<CycleInput["chains"][ChainKey]>][]) {
        const s = states[chain];
        if (!s) throw new Error(`no PartnerPayouts state for ${chain}`);
        const leaves = counted.leaves[chain] ?? [];
        const root = roots[chain] ?? null;
        if ((root === null) !== (leaves.length === 0)) throw new Error(`${chain}: a root needs leaves and leaves a root`);
        if (!s.deployed) report.warnings.push(`${chain}: PartnerPayouts ${ch.payouts} has no code at block ${ch.stateBlock}`);
        // Only where the previous proposal set a root: a chain it left alone keeps an older cycle.
        if (s.deployed && previous?.chains[chain]?.setRoot && s.currentCycle < previous.number) {
            report.warnings.push(`${chain}: the previous cycle's root isn't set at the state block (cycle ${s.currentCycle}): ` +
                "if its proposal is still in flight, wait for it; otherwise this cycle's funding and root make up for it");
        }
        const setRoot = root !== null && root.toLowerCase() !== s.root.toLowerCase();
        if (setRoot && s.currentCycle >= number) throw new Error(`${chain}: PartnerPayouts is already at cycle ${s.currentCycle}, not before ${number}`);
        const tokens: ReportChainToken[] = ch.tokens.map((t) => {
            const tk = t.address.toLowerCase();
            const mine = <X extends { chain: ChainKey; token: Address }>(xs: X[]) => xs.filter((x) => x.chain === chain && x.token.toLowerCase() === tk);
            const sum = (xs: string[]) => xs.reduce((a, b) => a + BigInt(b), 0n);
            const amounts = report.codes.flatMap((c) => mine(c.amounts));
            const tokenLeaves = leaves.filter((l) => l.token.toLowerCase() === tk);
            const cumulative = tokenLeaves.reduce((a, l) => a + l.cumulative, 0n);
            const claimed = tokenLeaves.reduce((a, l) => a + (s.claimed[`${l.account.toLowerCase()}:${tk}`] ?? 0n), 0n);
            const balance = s.balance[tk] ?? 0n;
            const funding = cumulative > claimed + balance ? cumulative - claimed - balance : 0n;
            const treasuryBalance = s.treasuryBalance[tk] ?? 0n;
            if (funding > treasuryBalance) report.warnings.push(`${chain} ${t.symbol}: the treasury holds ${treasuryBalance} at the state block, the funding is ${funding}`);
            return {
                token: t.address,
                symbol: t.symbol,
                decimals: t.decimals,
                deals: amounts.reduce((a, x) => a + x.deals, 0),
                volume: sum(amounts.map((x) => x.volume)).toString(),
                fees: sum(amounts.map((x) => x.fees)).toString(),
                counted: sum(amounts.map((x) => x.counted)).toString(),
                released: sum(amounts.map((x) => x.released)).toString(),
                pending: sum(amounts.map((x) => x.pending)).toString(),
                cumulative: cumulative.toString(),
                claimed: claimed.toString(),
                balance: balance.toString(),
                funding: funding.toString(),
                treasuryBalance: treasuryBalance.toString(),
            };
        });
        const treeFile = root ? `tree-${chain}.json` : null;
        report.chains[chain] = {
            chainId: ch.chainId,
            payouts: ch.payouts,
            tokens,
            root,
            treeFile,
            treeUri: treeFile ? `${input.treeBaseUri}${treeFile}` : null,
            onChainRoot: s.root,
            onChainCycle: s.currentCycle,
            setRoot,
        };
    }
    return report;
}
