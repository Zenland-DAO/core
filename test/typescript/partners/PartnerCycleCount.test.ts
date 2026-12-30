/**
 * @fileoverview The money rules of a cycle on hand-made facts, no network (deploy/partners/cycle-count.ts,
 * docs/partners-spec.md §4, §5.3–§5.5). Every reason has a deal that passes the rule and one that fails it; then
 * pending, releases, cumulative amounts, drops, reinstated deals, funding after a lost message, and the root decision.
 * The same rules on a real local chain: PartnerCycle.test.ts.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type Hex } from "viem";

import { parseCycleInput, checkAgainstPrevious, cutoffOf, cycleOf, holdOf, type CycleInput } from "../../../deploy/partners/cycle-input.ts";
import { countCycle, finishCycle, type Report } from "../../../deploy/partners/cycle-count.ts";
import { checkReinstate, proposalInputOf } from "../../../deploy/partners/cycle-run.ts";
import { offerFeeLog, type CodeFact, type CycleFacts, type DealFact, type PayoutsState } from "../../../deploy/partners/cycle-read.ts";
import type { PartnerCodeResult } from "../../../deploy/partners/decode.ts";

const a = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const USDC = a(0x05dc);
const USDT = a(0x05d7);
const OTHER_TOKEN = a(0x0bad);
const PAYOUTS_BASE = a(0xba5e);
const PAYOUTS_ARB = a(0xa4b);
const TREASURY = a(0x7e5);
const ALICE = a(0xa11ce);
const ALICE_PAYOUT = a(0xa11cf);
const BOB = a(0xb0b);
const BUYER = a(0xb1);
const SELLER = a(0xc1);
const usd = (n: number) => BigInt(Math.round(n * 1_000_000));
const T = (iso: string) => Date.parse(iso) / 1000;
const PROGRAM = "2027-01-05T00:00:00Z";

function input(over: Partial<CycleInput> = {}): CycleInput {
    const chain = (chainId: number, payouts: Address, tokens: Address[]) => ({
        chainId,
        factory: a(0xfac7),
        payouts,
        treasury: TREASURY,
        tokens: tokens.map((t) => ({ symbol: t === USDC ? "USDC" : "USDT", address: t, decimals: 6, minimum: "20000000" })),
        startBlock: 10,
        windowFrom: 10,
        windowTo: 1000,
        stateBlock: 2000,
    });
    return parseCycleInput({
        format: 1,
        cycle: "2027-03",
        cutoff: "2027-03-01T00:00:00Z",
        programStart: PROGRAM,
        shareBps: 5000,
        previous: null,
        codes: { chain: "base", chainId: 8453, address: a(0xc0de5), startBlock: 5, block: 2000 },
        chains: { base: chain(8453, PAYOUTS_BASE, [USDC]), arbitrum: chain(42161, PAYOUTS_ARB, [USDC, USDT]) },
        drop: [],
        reinstate: [],
        treeBaseUri: "https://example.org/cycles/2027-03/",
        governance: { network: "sepolia", timelock: a(0x71e) },
        ...over,
    });
}

let n = 0;
function deal(over: Partial<Omit<DealFact, "code">> & { code?: string | PartnerCodeResult } = {}): DealFact {
    n++;
    const { code, ...rest } = over;
    const codeResult: PartnerCodeResult =
        code === undefined ? { kind: "code", code: "alice", via: "eoa" } : typeof code === "string" ? { kind: "code", code, via: "eoa" } : code;
    const fee = rest.fee === undefined ? { amount: usd(10), block: 100, at: T("2027-01-10T00:00:00Z") } : rest.fee;
    return {
        chain: "base",
        escrow: a(0xe5c000 + n),
        txHash: `0x${n.toString(16).padStart(64, "0")}` as Hex,
        createdBlock: 100 + n,
        createdAt: T("2027-01-10T00:00:00Z"),
        role: "offer",
        buyer: BUYER,
        seller: SELLER,
        token: USDC,
        amount: usd(1000),
        termsProtocolFee: fee?.amount ?? 0n,
        fee,
        feeState: fee ? "paid" : "none",
        reinstated: false,
        ...rest,
        code: codeResult,
    };
}

const codeFacts = (): Map<string, CodeFact> =>
    new Map([
        ["alice", { code: "alice", owner: ALICE, registeredAt: T("2027-01-01T00:00:00Z"), payouts: [ALICE, ALICE_PAYOUT], payout: ALICE_PAYOUT }],
        ["bob-tg", { code: "bob-tg", owner: BOB, registeredAt: T("2027-01-01T00:00:00Z"), payouts: [BOB], payout: BOB }],
        ["late", { code: "late", owner: a(0x1a7e), registeredAt: T("2027-01-10T00:00:00Z"), payouts: [a(0x1a7e)], payout: a(0x1a7e) }],
    ]);

const facts = (deals: DealFact[]): CycleFacts => ({
    chains: { base: { deals: deals.filter((d) => d.chain === "base") }, arbitrum: { deals: deals.filter((d) => d.chain === "arbitrum") } },
    codes: codeFacts(),
});

function state(over: Partial<PayoutsState> = {}): PayoutsState {
    return { deployed: true, root: `0x${"00".repeat(32)}`, currentCycle: 0, balance: {}, treasuryBalance: { [USDC.toLowerCase()]: usd(1e6), [USDT.toLowerCase()]: usd(1e6) }, claimed: {}, ...over };
}

/** Count and finish with fake roots (one per chain with leaves) and the given states. */
function run(inp: CycleInput, deals: DealFact[], previous: Report | null = null, states: Partial<Record<"base" | "arbitrum", PayoutsState>> = {}): Report {
    const counted = countCycle(inp, facts(deals), previous);
    const roots: Record<string, Hex> = {};
    for (const [chain, leaves] of Object.entries(counted.leaves)) {
        if (leaves.length) roots[chain] = `0x${(leaves.map((l) => l.cumulative).reduce((x, y) => x + y, 0n) + BigInt(inp.cycle.replace("-", ""))).toString(16).padStart(64, "0")}` as Hex;
    }
    return finishCycle(inp, counted, roots, { base: states.base ?? state(), arbitrum: states.arbitrum ?? state() }, previous);
}

const reasonOf = (r: Report, d: DealFact) => r.deals.find((x) => x.escrow === d.escrow);

describe("partner cycle: input", function () {
    it("cycles, cut-offs and the rules that need no chain", function () {
        assert.deepEqual(cycleOf("2027-04"), { name: "2027-04", number: 202704, cutoff: T("2027-04-01T00:00:00Z") });
        assert.throws(() => cycleOf("2027-13"));
        assert.throws(() => input({ cutoff: "2027-03-02T00:00:00Z" }), /cutoff/);
        assert.throws(() => input({ shareBps: 10_001 }), /shareBps/);
        assert.throws(() => input({ programStart: "2027-03-01T00:00:00Z" }), /programStart/);
        assert.throws(() => input({ treeBaseUri: "https://example.org/no-slash" }), /treeBaseUri/);
        assert.throws(() => input({ drop: [{ code: "x", reason: " " }] }), /reason/);
        const dupe = { chain: "base" as const, escrow: a(1), droppedIn: "2027-02", reason: "r" };
        assert.throws(() => input({ drop: [{ chain: "base", escrow: a(1), reason: "r" }], reinstate: [dupe] }), /both dropped and reinstated/);
        assert.throws(() => input({ reinstate: [{ ...dupe, droppedIn: "2027-03" }] }), /earlier cycle/);
    });

    it("windows follow each other and settings stay", function () {
        const first = input();
        assert.doesNotThrow(() => checkAgainstPrevious(first, null));
        const next = (over: (x: CycleInput) => void) => {
            const x = structuredClone(first);
            x.cycle = "2027-04";
            x.cutoff = "2027-04-01T00:00:00Z";
            x.previous = "2027-03";
            for (const ch of Object.values(x.chains)) {
                ch!.windowFrom = 1001;
                ch!.windowTo = 3000;
                ch!.stateBlock = 4000;
            }
            x.codes.block = 4000;
            over(x);
            return parseCycleInput(x);
        };
        assert.doesNotThrow(() => checkAgainstPrevious(next(() => {}), first));
        assert.throws(() => checkAgainstPrevious(next((x) => (x.chains.base!.windowFrom = 1002)), first), /windowFrom must be 1001/);
        assert.throws(() => checkAgainstPrevious(next((x) => (x.programStart = "2027-01-06T00:00:00Z")), first), /programStart/);
        assert.throws(() => checkAgainstPrevious(next((x) => (x.chains.base!.payouts = a(9))), first), /must stay/);
        assert.throws(() => checkAgainstPrevious(next((x) => delete x.chains.arbitrum), first), /can't be left out/);
        assert.throws(() => checkAgainstPrevious(next((x) => (x.codes.address = a(9))), first), /codes/);
    });

    it("testnet timing: an earlier cut-off and a shorter hold, never on mainnet", function () {
        const test = { cutoff: "2027-01-15T12:00:00Z", holdSeconds: 600 };
        const t = input({ cutoff: test.cutoff, test });
        assert.equal(cutoffOf(t), T("2027-01-15T12:00:00Z"));
        assert.equal(holdOf(t), 600);
        assert.equal(cycleOf(t.cycle).number, 202703); // name and number stay the month's
        assert.equal(holdOf(input()), 30 * 86_400);
        assert.equal(cutoffOf(input()), T("2027-03-01T00:00:00Z"));
        assert.throws(() => input({ test }), /cutoff must be 2027-01-15T12:00:00Z/);
        assert.throws(() => input({ cutoff: test.cutoff, test, governance: { network: "mainnet" } }), /testnets only/);
        assert.throws(() => input({ cutoff: "2027-03-01T00:00:01Z", test: { ...test, cutoff: "2027-03-01T00:00:01Z" } }), /must not be after/);
        assert.throws(() => input({ cutoff: test.cutoff, test: { ...test, holdSeconds: 30 * 86_400 + 1 } }), /holdSeconds/);
        assert.throws(() => input({ cutoff: test.cutoff, test: { ...test, holdSeconds: -1 } }), /holdSeconds/);
        assert.throws(() => input({ cutoff: "2027-01-15T12:00:00.000Z", test: { ...test, cutoff: "2027-01-15T12:00:00.000Z" } }), /written as/);
        assert.throws(() => input({ cutoff: test.cutoff, test, programStart: "2027-01-15T12:00:00Z" }), /programStart/);

        // A later cycle's cut-off must be after this one's, whatever the names say.
        const next = (cutoff: string) => {
            const x = structuredClone(t);
            x.cycle = "2027-04";
            x.cutoff = cutoff;
            x.test = { cutoff, holdSeconds: 600 };
            x.previous = "2027-03";
            for (const ch of Object.values(x.chains)) [ch!.windowFrom, ch!.windowTo, ch!.stateBlock] = [1001, 3000, 4000];
            x.codes.block = 4000;
            return parseCycleInput(x);
        };
        assert.doesNotThrow(() => checkAgainstPrevious(next("2027-01-15T13:00:00Z"), t));
        assert.throws(() => checkAgainstPrevious(next("2027-01-15T12:00:00Z"), t), /after the previous cycle's/);
    });
});

describe("partner cycle: each rule passes one deal and fails another (spec §4)", function () {
    const inp = input();
    const ok = deal();

    it("a deal that passes every rule counts half its fee, rounded down", function () {
        const odd = deal({ fee: { amount: 1_000_001n, block: 100, at: T("2027-01-10T00:00:00Z") } });
        const r = run(inp, [ok, odd]);
        assert.deepEqual([reasonOf(r, ok)?.counted, reasonOf(r, ok)?.share], [true, usd(5).toString()]);
        assert.equal(reasonOf(r, odd)?.share, "500000");
    });

    const cases: [string, DealFact][] = [
        ["not-readable", deal({ code: { kind: "not-readable", reason: "not-from-buyer", registryBytes: true } })],
        ["not-registered", deal({ code: "ghost" })],
        ["registered-after-deal", deal({ code: "late", createdAt: T("2027-01-10T00:00:00Z") })], // same second
        ["own-deal", deal({ buyer: ALICE })],
        ["own-deal", deal({ seller: ALICE_PAYOUT })], // a payout address it had, as seller
        ["before-program", deal({ createdAt: T(PROGRAM) - 1 })],
        ["token-not-listed", deal({ token: OTHER_TOKEN })],
        ["no-fee", deal({ fee: null, feeState: "none" })],
        ["no-fee", deal({ role: "order", fee: null, feeState: "refunded" })],
        ["fee-not-paid-yet", deal({ role: "order", fee: null, feeState: "waiting" })],
    ];
    for (const [reason, d] of cases) {
        it(`${reason}: ${d.buyer === ALICE ? "buyer is the owner" : d.seller === ALICE_PAYOUT ? "seller was a payout address" : "fails"}, and the passing deal still counts`, function () {
            const r = run(inp, [ok, d]);
            assert.equal(reasonOf(r, d)?.reason, reason);
            assert.equal(reasonOf(r, d)?.counted, false);
            assert.equal(reasonOf(r, d)?.share, "0");
            assert.equal(reasonOf(r, ok)?.counted, true);
        });
    }

    it("registered one second before the deal counts; created exactly at programStart counts", function () {
        const late = deal({ code: "late", createdAt: T("2027-01-10T00:00:01Z") });
        const atStart = deal({ createdAt: T(PROGRAM) });
        const r = run(inp, [late, atStart]);
        assert.equal(reasonOf(r, late)?.counted, true);
        assert.equal(reasonOf(r, atStart)?.counted, true);
    });

    it("the first reason wins (unregistered beats own-deal and the rest)", function () {
        const d = deal({ code: "ghost", buyer: ALICE, token: OTHER_TOKEN, fee: null, feeState: "none" });
        assert.equal(reasonOf(run(inp, [d]), d)?.reason, "not-registered");
        const e = deal({ buyer: ALICE, createdAt: T(PROGRAM) - 1 });
        assert.equal(reasonOf(run(inp, [e]), e)?.reason, "own-deal");
    });

    it("deals without our code, or unreadable without our bytes, are not listed", function () {
        const none = deal({ code: { kind: "none", via: "eoa" } });
        const unreadable = deal({ code: { kind: "not-readable", reason: "no-matching-call", registryBytes: false } });
        const r = run(inp, [ok, none, unreadable]);
        assert.deepEqual(r.deals.map((x) => x.escrow), [ok.escrow]);
    });

    it("deal-dropped and code-dropped; a dropped code's pending isn't released", function () {
        const dropDeal = deal();
        const bob = deal({ code: "bob-tg", fee: { amount: usd(50), block: 100, at: T("2027-01-10T00:00:00Z") } });
        const r = run(input({ drop: [{ chain: "base", escrow: dropDeal.escrow, reason: "spam" }, { code: "bob-tg", reason: "fake reviews" }] }), [ok, dropDeal, bob]);
        assert.equal(reasonOf(r, dropDeal)?.reason, "deal-dropped");
        assert.equal(reasonOf(r, bob)?.reason, "code-dropped");
        assert.equal(r.codes.find((c) => c.code === "bob-tg")?.dropped, true);
        // bob's pending from before stays pending while his code is dropped.
        const prev = run(inp, [deal({ code: "bob-tg", fee: { amount: usd(20), block: 100, at: 0 } })]);
        assert.equal(prev.codes.find((c) => c.code === "bob-tg")?.amounts[0]?.pending, usd(10).toString());
        const later = run(nextInput({ drop: [{ code: "bob-tg", reason: "fake reviews" }] }), [deal({ code: "bob-tg", fee: { amount: usd(50), block: 100, at: 0 } })], prev);
        const amt = later.codes.find((c) => c.code === "bob-tg")?.amounts[0];
        assert.deepEqual([amt?.pendingBefore, amt?.counted, amt?.released, amt?.pending], [usd(10).toString(), "0", "0", usd(10).toString()]);
    });

    it("an offer whose ProtocolFeePaid differs from its event's fee is a warning", function () {
        const d = deal({ termsProtocolFee: usd(9) });
        assert.match(run(inp, [d]).warnings.join("\n"), /ProtocolFeePaid/);
    });
});

function nextInput(over: Partial<CycleInput> = {}): CycleInput {
    const x = structuredClone(input()) as CycleInput;
    x.cycle = "2027-04";
    x.cutoff = "2027-04-01T00:00:00Z";
    x.previous = "2027-03";
    x.treeBaseUri = "https://example.org/cycles/2027-04/";
    for (const ch of Object.values(x.chains)) {
        ch!.windowFrom = 1001;
        ch!.windowTo = 3000;
        ch!.stateBlock = 4000;
    }
    x.codes.block = 4000;
    return parseCycleInput({ ...x, ...over });
}

describe("partner cycle: pending, releases and cumulative (spec §5.3)", function () {
    it("below the minimum carries over; at the minimum all of it is released to the payout address", function () {
        // Cycle 1: alice 2 deals = $15 (pending), bob $25 (released). Per chain and token: alice's arbitrum USDT apart.
        const c1 = run(input(), [
            deal({ fee: { amount: usd(10), block: 1, at: 0 } }),
            deal({ fee: { amount: usd(20), block: 1, at: 0 } }),
            deal({ code: "bob-tg", fee: { amount: usd(50), block: 1, at: 0 } }),
            deal({ chain: "arbitrum", token: USDT, fee: { amount: usd(50), block: 1, at: 0 } }),
        ]);
        const alice = c1.codes.find((c) => c.code === "alice")!;
        assert.deepEqual(alice.amounts.map((x) => [x.chain, x.symbol, x.counted, x.released, x.pending]), [
            ["arbitrum", "USDT", usd(25).toString(), usd(25).toString(), "0"],
            ["base", "USDC", usd(15).toString(), "0", usd(15).toString()],
        ]);
        assert.deepEqual(c1.accounts.map((x) => [x.chain, x.account, x.symbol, x.cumulative]), [
            ["arbitrum", ALICE_PAYOUT, "USDT", usd(25).toString()],
            ["base", BOB, "USDC", usd(25).toString()],
        ]);
        assert.equal(c1.chains.base?.tokens[0]?.funding, usd(25).toString());
        assert.equal(c1.chains.base?.tokens[0]?.pending, usd(15).toString());

        // Cycle 2: alice +$5 = $20 → released; bob nothing new, keeps his cumulative.
        const c2 = run(nextInput(), [deal({ fee: { amount: usd(10), block: 1, at: 0 } })], c1);
        const a2 = c2.codes.find((c) => c.code === "alice")!.amounts.find((x) => x.chain === "base")!;
        assert.deepEqual([a2.pendingBefore, a2.counted, a2.released, a2.pending], [usd(15), usd(5), usd(20), 0n].map(String));
        assert.deepEqual(c2.accounts.map((x) => [x.chain, x.account, x.before, x.released, x.cumulative]), [
            ["arbitrum", ALICE_PAYOUT, usd(25), 0n, usd(25)].map(String),
            ["base", BOB, usd(25), 0n, usd(25)].map(String), // sorted by address, lower case
            ["base", ALICE_PAYOUT, 0n, usd(20), usd(20)].map(String),
        ]);
        // Nothing claimed and nothing funded on-chain: funding = everything owed.
        assert.equal(c2.chains.base?.tokens[0]?.funding, usd(45).toString());
    });

    it("two codes with the same payout address add up in one leaf", function () {
        const codes = codeFacts();
        codes.get("bob-tg")!.payout = ALICE_PAYOUT;
        const counted = countCycle(input(), { chains: { base: { deals: [deal({ fee: { amount: usd(40), block: 1, at: 0 } }), deal({ code: "bob-tg", fee: { amount: usd(40), block: 1, at: 0 } })] } }, codes }, null);
        assert.deepEqual(counted.leaves.base, [{ account: ALICE_PAYOUT, token: USDC, cumulative: usd(40) }]);
    });

    it("the payout address at codes.block receives everything released, older pending included", function () {
        const c1 = run(input(), [deal({ fee: { amount: usd(10), block: 1, at: 0 } })]);
        const moved = countCycle(nextInput(), { ...facts([deal({ fee: { amount: usd(30), block: 1, at: 0 } })]), codes: (() => {
            const m = codeFacts();
            m.get("alice")!.payouts.push(a(0x9a1));
            m.get("alice")!.payout = a(0x9a1);
            return m;
        })() }, c1);
        assert.deepEqual(moved.leaves.base, [{ account: a(0x9a1), token: USDC, cumulative: usd(20) }]);
    });
});

describe("partner cycle: funding and the root (spec §5.5)", function () {
    const owed = [deal({ fee: { amount: usd(60), block: 1, at: 0 } })]; // alice $30 → released

    it("funding = owed − claimed − balance, never below zero", function () {
        const key = `${ALICE_PAYOUT.toLowerCase()}:${USDC.toLowerCase()}`;
        const r = (s: Partial<PayoutsState>) => run(input(), owed, null, { base: state(s) }).chains.base!.tokens[0]!;
        assert.equal(r({}).funding, usd(30).toString());
        assert.equal(r({ balance: { [USDC.toLowerCase()]: usd(12) } }).funding, usd(18).toString());
        assert.equal(r({ balance: { [USDC.toLowerCase()]: usd(5) }, claimed: { [key]: usd(10) } }).funding, usd(15).toString());
        assert.equal(r({ balance: { [USDC.toLowerCase()]: usd(100) } }).funding, "0");
    });

    it("a lost funding message is made good by the next cycle", function () {
        const c1 = run(input(), owed);
        assert.equal(c1.chains.base!.tokens[0]!.funding, usd(30).toString());
        // Only setRoot arrived on Base; the transfer was lost. Next cycle: alice +$25.
        const c2 = run(nextInput(), [deal({ fee: { amount: usd(50), block: 1, at: 0 } })], c1, { base: state({ root: c1.chains.base!.root!, currentCycle: 202703 }) });
        assert.equal(c2.chains.base!.tokens[0]!.cumulative, usd(55).toString());
        assert.equal(c2.chains.base!.tokens[0]!.funding, usd(55).toString());
        // Had it arrived (balance $30, nothing claimed): only the new $25.
        const c2b = run(nextInput(), [deal({ fee: { amount: usd(50), block: 1, at: 0 } })], c1, { base: state({ root: c1.chains.base!.root!, currentCycle: 202703, balance: { [USDC.toLowerCase()]: usd(30) } }) });
        assert.equal(c2b.chains.base!.tokens[0]!.funding, usd(25).toString());
    });

    it("setRoot only when the root changes; a newer on-chain cycle is refused; a missing previous root is a warning", function () {
        const c1 = run(input(), owed);
        assert.equal(c1.chains.base!.setRoot, true);
        assert.equal(c1.chains.arbitrum!.setRoot, false); // nothing owed there
        const same = run(input(), owed, null, { base: state({ root: c1.chains.base!.root!, currentCycle: 202702 }) });
        assert.equal(same.chains.base!.setRoot, false);
        assert.throws(() => run(input(), owed, null, { base: state({ currentCycle: 202703 }) }), /already at cycle 202703/);
        const c2 = run(nextInput(), [], c1, { base: state({ currentCycle: 0 }) });
        assert.match(c2.warnings.join("\n"), /base: the previous cycle's root isn't set/);
        // Arbitrum had nothing to set in c1, so its cycle 0 is expected there; Base's root arrived: no warning.
        assert.doesNotMatch(c2.warnings.join("\n"), /arbitrum: the previous cycle's root/);
        const arrived = run(nextInput(), [], c1, { base: state({ root: c1.chains.base!.root!, currentCycle: 202703 }) });
        assert.doesNotMatch(arrived.warnings.join("\n"), /previous cycle's root/);
    });

    it("the proposal: per chain each funding transfer, then setRoot; nothing to do → no proposal", function () {
        const inp = input();
        const r = run(inp, [...owed, deal({ chain: "arbitrum", token: USDT, fee: { amount: usd(50), block: 1, at: 0 } })]);
        const p = proposalInputOf(inp, r)!;
        assert.deepEqual(p.actions.map((x) => [x.chain, x.signature, x.target]), [
            ["arbitrum", "transfer(address,uint256)", USDT],
            ["arbitrum", "setRoot(uint256,bytes32,string)", PAYOUTS_ARB],
            ["base", "transfer(address,uint256)", USDC],
            ["base", "setRoot(uint256,bytes32,string)", PAYOUTS_BASE],
        ]);
        assert.deepEqual(p.actions[2]!.args, [PAYOUTS_BASE, usd(30).toString()]);
        assert.deepEqual(p.actions[3]!.args, ["202703", r.chains.base!.root, "https://example.org/cycles/2027-03/tree-base.json"]);
        assert.equal(proposalInputOf(inp, run(inp, [])), null);
    });
});

describe("partner cycle: reinstated deals (spec §5.4)", function () {
    it("counts a deal dropped earlier once, ignoring the drop", function () {
        const d = deal();
        const c1 = run(input({ drop: [{ chain: "base", escrow: d.escrow, reason: "checking" }] }), [d]);
        assert.equal(reasonOf(c1, d)?.reason, "deal-dropped");
        const inp2 = nextInput({ reinstate: [{ chain: "base", escrow: d.escrow, droppedIn: "2027-03", reason: "checked, real" }] });
        assert.doesNotThrow(() => checkReinstate(inp2, new Map([["2027-03", c1]])));
        const c2 = run(inp2, [{ ...d, reinstated: true }], c1);
        assert.deepEqual([reasonOf(c2, d)?.counted, reasonOf(c2, d)?.reinstated], [true, true]);
        // ...but not twice, and not one that wasn't dropped.
        assert.throws(() => checkReinstate(inp2, new Map([["2027-03", c1], ["2027-04", c2]])), /already counted in 2027-04/);
        const notDropped = run(input(), [d]);
        assert.throws(() => checkReinstate(inp2, new Map([["2027-03", notDropped]])), /doesn't list it as dropped/);
        // A reinstated deal must have its fee paid.
        assert.throws(() => run(inp2, [{ ...d, reinstated: true, fee: null, feeState: "waiting" }], c1), /no fee reached/);
    });
    it("an offer's fee is the ProtocolFeePaid of its own call: never one from an earlier deal in the same transaction", function () {
        const tx: Hex = `0x${"aa".repeat(32)}`;
        const other: Hex = `0x${"bb".repeat(32)}`;
        const fee = (logIndex: number, amount: bigint, txHash = tx, payer = BUYER, token = USDC) => ({ txHash, logIndex, payer, token, amount });
        // One transaction: offer 1 pays 10 (log 1, created at 3), offer 2 pays 0 (created at 5), offer 3 pays 7 (log 6, created at 8).
        const created = [{ txHash: tx, logIndex: 3 }, { txHash: tx, logIndex: 5 }, { txHash: tx, logIndex: 8 }];
        const logs = [fee(1, usd(10)), fee(6, usd(7)), fee(4, usd(99), other)];
        const offer = (logIndex: number, protocolFee: bigint) => ({ txHash: tx, logIndex, buyer: BUYER, token: USDC, protocolFee });
        assert.equal(offerFeeLog(offer(3, usd(10)), created, logs)?.amount, usd(10));
        assert.equal(offerFeeLog(offer(5, 0n), created, logs), undefined); // the event says 0
        assert.equal(offerFeeLog(offer(5, usd(10)), created, logs), undefined); // nothing between 3 and 5
        assert.equal(offerFeeLog(offer(8, usd(7)), created, logs)?.amount, usd(7));
        // Another payer or token in the same call is not this offer's fee.
        assert.equal(offerFeeLog({ ...offer(3, usd(10)), buyer: SELLER }, created, logs), undefined);
        assert.equal(offerFeeLog(offer(3, usd(10)), created, [fee(1, usd(10), tx, BUYER, USDT)]), undefined);
    });
});
