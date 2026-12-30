/**
 * @fileoverview The monthly script end to end on two local chains (docs/partners-spec.md §5, §7): the real v2 factory,
 * PartnerCodes on "base", a PartnerPayouts on each chain, deals paid through partner links by EOAs and a smart wallet.
 *
 * Cycle 2027-03 (fees paid up to 2027-01-30): every §4.3 reason that a chain can produce, a release at exactly the
 * minimum, amounts carried below it, a dropped deal. Its proposal is "executed" with the Base funding lost (only the
 * root arrives). Cycle 2027-04: an order counted once its seller commits, the dropped deal reinstated, a dropped code
 * whose pending stays, a release after carry-over, and funding that makes up the lost transfer. Then the proposal is
 * executed, partners claim with proofs from the tree files, and `check` reproduces both cycles and fails after an
 * edit to an input or to a previous report.
 *
 * PARTNERS_REPORT_FIXTURE=<path> copies 2027-04's report.json there (the SDK's reader tests on it).
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import hre from "hardhat";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import { encodeFunctionData, getAddress, keccak256, parseEventLogs, parseUnits, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";

import { OFFER_TYPES } from "../v2/offerTypes.ts";
import { PROPOSAL_STATES, pinCycle, proposalIdOfFile, rejectCycle, rootsNotArrived, type CycleSettings } from "../../../deploy/partners/cycle.ts";
import { readCycleInput, type ChainKey, type CycleInput } from "../../../deploy/partners/cycle-input.ts";
import { checkCycles, checkPinnedBlocks, readReport, runCycle, writeOutputs } from "../../../deploy/partners/cycle-run.ts";
import type { Report } from "../../../deploy/partners/cycle-count.ts";
import { partnerSuffix, type PartnerRegistry } from "../../../deploy/partners/suffix.ts";
import { findClaim, type PayoutLeaf } from "../../../deploy/partners/tree.ts";

const usd = (n: string) => parseUnits(n, 6);
const T = (iso: string) => Date.parse(iso) / 1000;
const DAY = 86_400;

async function stack(chainId: number) {
    const conn = await hre.network.connect({ override: { chainId } } as never);
    const { viem, networkHelpers } = conn;
    const w = await viem.getWalletClients();
    const [dao, seller, buyer, aliceOwner, alicePayout, bob, carol, lateOwner, walletOwner, buyer2] = w;
    const publicClient = (await viem.getPublicClient()) as unknown as PublicClient;
    const usdc = await viem.deployContract("MockERC20", ["USD Coin", "USDC", 6]);
    const usdt = await viem.deployContract("MockERC20", ["Tether", "USDT", 6]);
    const feeManager = await viem.deployContract("FeeManager", [dao!.account.address, dao!.account.address]);
    for (const t of [usdc, usdt]) await feeManager.write.addWhitelistedToken([t.address, usd("1"), 100n, usd("0.5"), usd("50")]);
    const sigDeployer = await viem.deployContract("Erc6492Deployer");
    const escrowV2 = await viem.deployContract("EscrowImplementationV2");
    const impl = await viem.deployContract("EscrowFactoryV2", [sigDeployer.address]);
    const init = encodeFunctionData({ abi: impl.abi, functionName: "initializeFresh", args: [feeManager.address, dao!.account.address, escrowV2.address, 30n * BigInt(DAY)] });
    const proxy = await viem.deployContract("ERC1967Proxy", [impl.address, init]);
    const factory = await viem.getContractAt("EscrowFactoryV2", proxy.address);
    const codes = await viem.deployContract("PartnerCodes");
    const payouts = await viem.deployContract("PartnerPayouts", [dao!.account.address]);
    const wallet = await viem.deployContract("MockSmartWallet", [walletOwner!.account.address]);
    return { conn, viem, networkHelpers, publicClient, chainId, dao: dao!, seller: seller!, buyer: buyer!, aliceOwner: aliceOwner!, alicePayout: alicePayout!, bob: bob!, carol: carol!, lateOwner: lateOwner!, walletOwner: walletOwner!, buyer2: buyer2!, usdc, usdt, factory, codes, payouts, wallet };
}
type Stack = Awaited<ReturnType<typeof stack>>;

let base: Stack;
let arb: Stack;
let registry: PartnerRegistry;
let dir: string;
const escrows: Record<string, Address> = {};

type Wallet = Stack["buyer"];

async function at(s: Stack, iso: string) {
    await s.networkHelpers.time.increaseTo(T(iso));
}

async function created(s: Stack, hash: Hex): Promise<Address> {
    const receipt = await s.publicClient.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");
    return parseEventLogs({ abi: s.factory.abi, eventName: "EscrowCreatedV2", logs: receipt.logs })[0]!.args.escrow;
}

let saltN = 0;
const salt = () => keccak256(toHex(`salt ${++saltN}`));

async function fund(s: Stack, who: Address, token: Stack["usdc"]) {
    await token.write.mint([who, usd("100000")]);
}

async function payOffer(s: Stack, buyer: Wallet, code: string | null, amount: string, token = s.usdc): Promise<Address> {
    const now = BigInt((await s.publicClient.getBlock()).timestamp);
    const offer = {
        seller: s.seller.account.address,
        buyer: zeroAddress,
        token: token.address,
        amount: usd(amount),
        agent: zeroAddress,
        agentAssignmentFeeBps: 0n,
        agentDisputeFeeBps: 0n,
        buyerProtectionTime: BigInt(DAY),
        termsHash: keccak256(toHex("terms")),
        title: "Logo",
        salt: salt(),
        validUntil: now + 30n * BigInt(DAY),
        version: 2n,
        openMarket: false,
    };
    const signature = await s.seller.signTypedData({
        domain: { name: "Zenland", version: "2", chainId: s.chainId, verifyingContract: s.factory.address },
        types: OFFER_TYPES,
        primaryType: "Offer",
        message: offer,
    });
    await token.write.approve([s.factory.address, usd("100000")], { account: buyer.account });
    const hash = await buyer.writeContract({
        address: s.factory.address,
        abi: s.factory.abi,
        functionName: "acceptOffer",
        args: [offer, signature],
        account: buyer.account,
        chain: buyer.chain,
        ...(code ? { dataSuffix: partnerSuffix(code, registry) } : {}),
    } as never);
    return created(s, hash);
}

function orderParams(s: Stack, amount: string, token = s.usdc) {
    return {
        salt: salt(),
        seller: s.seller.account.address,
        token: token.address,
        amount: usd(amount),
        agent: zeroAddress,
        agentAssignmentFeeBps: 0n,
        agentDisputeFeeBps: 0n,
        buyerProtectionTime: BigInt(DAY),
        termsHash: keccak256(toHex("order terms")),
        title: "Translation",
        version: 2n,
        expectedEscrow: zeroAddress,
        openMarket: false,
    };
}

async function payOrder(s: Stack, buyer: Wallet, code: string | null, amount: string): Promise<Address> {
    await s.usdc.write.approve([s.factory.address, usd("100000")], { account: buyer.account });
    const hash = await buyer.writeContract({
        address: s.factory.address,
        abi: s.factory.abi,
        functionName: "createOrder",
        args: [orderParams(s, amount), ""],
        account: buyer.account,
        chain: buyer.chain,
        ...(code ? { dataSuffix: partnerSuffix(code, registry) } : {}),
    } as never);
    return created(s, hash);
}

async function sellerDoes(s: Stack, escrow: Address, fn: "accept" | "decline") {
    const e = await s.viem.getContractAt("EscrowImplementationV2", escrow);
    await e.write[fn]({ account: s.seller.account });
}

function settings(): CycleSettings {
    const chain = (s: Stack) => ({
        chainId: s.chainId,
        factory: s.factory.address,
        payouts: s.payouts.address,
        treasury: s.dao.account.address,
        tokens: [{ symbol: "USDC", address: s.usdc.address, decimals: 6, minimum: "20000000" }],
    });
    return {
        programStart: "2027-01-05T00:00:00Z",
        shareBps: 5000,
        codes: { chain: "base", chainId: base.chainId, address: base.codes.address },
        chains: { base: chain(base), arbitrum: chain(arb) },
        drop: [],
        cyclesBaseUri: "https://raw.githubusercontent.com/Zenland-DAO/core/main/deploy/partners/cycles-test/",
        governance: { network: "sepolia", timelock: base.dao.account.address },
    } as CycleSettings;
}

const clients = () => ({ base: base.publicClient, arbitrum: arb.publicClient }) as Record<ChainKey, PublicClient>;

async function runAndWrite(cycle: string): Promise<Report> {
    const input = readCycleInput(join(dir, cycle, "input.json"));
    await checkPinnedBlocks(input, clients());
    const reports = new Map<string, Report>();
    if (input.previous) reports.set(input.previous, readReport(dir, input.previous));
    for (const r of input.reinstate) reports.set(r.droppedIn, readReport(dir, r.droppedIn));
    const previousInput = input.previous ? readCycleInput(join(dir, input.previous, "input.json")) : null;
    const out = await runCycle({ input, clients: clients(), previousInput, reports, clicks: { alice: 12, nobody: 3 } });
    writeOutputs(join(dir, cycle), out);
    return out.report;
}

function editInput(cycle: string, edit: (x: CycleInput) => void) {
    const path = join(dir, cycle, "input.json");
    const x = JSON.parse(readFileSync(path, "utf8")) as CycleInput;
    edit(x);
    writeFileSync(path, `${JSON.stringify(x, null, 2)}\n`);
}

const deal = (r: Report, name: string) => r.deals.find((d) => d.escrow.toLowerCase() === escrows[name]!.toLowerCase());
const amountOf = (r: Report, code: string, chain: ChainKey) => r.codes.find((c) => c.code === code)?.amounts.find((x) => x.chain === chain);

describe("partner monthly cycle on two local chains (spec §7)", function () {
    before(async function () {
        base = await stack(31337);
        arb = await stack(31338);
        registry = { address: base.codes.address, chainId: base.chainId };
        dir = mkdtempSync(join(tmpdir(), "partner-cycles-"));

        for (const s of [base, arb]) {
            for (const who of [s.buyer, s.alicePayout, s.buyer2]) await fund(s, who.account.address, s.usdc);
            await fund(s, s.buyer.account.address, s.usdt);
            await fund(s, s.wallet.address, s.usdc);
        }

        // Codes (on base): alice moves her payout; bob, carol; "late" is registered only after a deal used it.
        await at(base, "2027-01-01T00:00:00Z");
        await base.codes.write.register(["alice"], { account: base.aliceOwner.account });
        await base.codes.write.setPayout(["alice", base.alicePayout.account.address], { account: base.aliceOwner.account });
        await base.codes.write.register(["bob-tg"], { account: base.bob.account });
        await base.codes.write.register(["carol"], { account: base.carol.account });

        // Window of 2027-03 on base: fees paid up to 2027-01-30.
        await at(base, "2027-01-03T00:00:00Z");
        escrows.beforeProgram = await payOffer(base, base.buyer, "alice", "100");
        await at(base, "2027-01-10T00:00:00Z");
        escrows.a = await payOffer(base, base.buyer, "alice", "1000"); // fee 10 → 5
        escrows.b = await payOrder(base, base.buyer, "alice", "3000"); // fee 30 → 15 once accepted
        await sellerDoes(base, escrows.b, "accept");
        escrows.c = await payOrder(base, base.buyer, "bob-tg", "500"); // fee 5 → 2.5
        await sellerDoes(base, escrows.c, "accept");
        escrows.own = await payOffer(base, base.alicePayout, "alice", "700");
        escrows.lateCode = await payOffer(base, base.buyer, "late", "100");
        await base.codes.write.register(["late"], { account: base.lateOwner.account });
        escrows.ghost = await payOffer(base, base.buyer, "ghost", "100");
        escrows.usdt = await payOffer(base, base.buyer, "alice", "100", base.usdt);
        escrows.declined = await payOrder(base, base.buyer, "alice", "400");
        await sellerDoes(base, escrows.declined, "decline");
        escrows.j = await payOffer(base, base.buyer, "alice", "2000"); // fee 20 → 10, dropped then reinstated
        escrows.noCode = await payOffer(base, base.buyer, null, "900");
        // A smart wallet (called by its owner) pays an order through carol's link.
        const call = `${encodeFunctionData({ abi: base.factory.abi, functionName: "createOrder", args: [orderParams(base, "600"), ""] })}${partnerSuffix("carol", registry).slice(2)}` as Hex;
        await base.wallet.write.execute([base.usdc.address, encodeFunctionData({ abi: base.usdc.abi, functionName: "approve", args: [base.factory.address, usd("100000")] })], { account: base.walletOwner.account });
        escrows.wallet = await created(base, await base.wallet.write.execute([base.factory.address, call], { account: base.walletOwner.account }));
        await sellerDoes(base, escrows.wallet, "accept"); // fee 6 → 3
        await at(base, "2027-01-20T00:00:00Z");
        escrows.d = await payOrder(base, base.buyer, "alice", "1000"); // waiting at the window's end

        // Window of 2027-04 on base: up to 2027-03-02.
        await at(base, "2027-02-10T00:00:00Z");
        await sellerDoes(base, escrows.d, "accept"); // fee 10 → 5
        escrows.bob2 = await payOffer(base, base.buyer, "bob-tg", "4000"); // fee 40 → 20
        escrows.carol2 = await payOffer(base, base.buyer2, "carol", "1000"); // carol is dropped in 2027-04

        // arbitrum: bob's deals; codes are read on base.
        await at(arb, "2027-01-15T00:00:00Z");
        escrows.arbBob = await payOffer(arb, arb.buyer, "bob-tg", "5000"); // fee 50 (max) → 25
        await at(arb, "2027-02-15T00:00:00Z");
        escrows.arbAlice = await payOffer(arb, arb.buyer, "alice", "500"); // fee 5 → 2.5, pending

        for (const s of [base, arb]) {
            await at(s, "2027-03-01T06:00:00Z");
            await s.networkHelpers.mine();
        }
    });

    after(function () {
        if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it("2027-03: pin, then every reason a chain can give, a release at the minimum, carry-over below it", async function () {
        const input = await pinCycle({ dir, cycle: "2027-03", settings: settings(), clients: () => clients() });
        assert.equal(input.previous, null);
        assert.equal(input.chains.base!.windowFrom, input.chains.base!.startBlock);
        assert.ok(input.codes.startBlock > 0);
        await assert.rejects(pinCycle({ dir, cycle: "2027-03", settings: settings(), clients: () => clients() }), /never changed/);
        editInput("2027-03", (x) => (x.drop = [{ chain: "base", escrow: escrows.j!, reason: "checking the buyer" }]));

        const r = await runAndWrite("2027-03");
        const reasons = Object.fromEntries(Object.keys(escrows).map((k) => [k, deal(r, k) ? (deal(r, k)!.reason ?? "counted") : "not listed"]));
        assert.deepEqual(reasons, {
            beforeProgram: "before-program",
            a: "counted",
            b: "counted",
            c: "counted",
            own: "own-deal",
            lateCode: "registered-after-deal",
            ghost: "not-registered",
            usdt: "token-not-listed",
            declined: "no-fee",
            j: "deal-dropped",
            noCode: "not listed",
            wallet: "counted",
            d: "fee-not-paid-yet",
            bob2: "not listed", // after the window
            carol2: "not listed",
            arbBob: "counted",
            arbAlice: "not listed",
        });
        assert.equal(deal(r, "wallet")?.via, "wallet");
        assert.deepEqual([deal(r, "a")?.share, deal(r, "b")?.share], [usd("5"), usd("15")].map(String));

        const alice = amountOf(r, "alice", "base")!;
        assert.deepEqual([alice.counted, alice.released, alice.pending], [usd("20"), usd("20"), 0n].map(String));
        assert.deepEqual([amountOf(r, "bob-tg", "base")!.pending, amountOf(r, "carol", "base")!.pending], [usd("2.5"), usd("3")].map(String));
        assert.equal(amountOf(r, "bob-tg", "arbitrum")!.released, usd("25").toString());
        assert.deepEqual(r.accounts.map((x) => [x.chain, x.account, x.cumulative]), [
            ["arbitrum", getAddress(base.bob.account.address), usd("25").toString()],
            ["base", getAddress(base.alicePayout.account.address), usd("20").toString()],
        ]);
        assert.equal(r.chains.base!.tokens[0]!.funding, usd("20").toString());
        assert.equal(r.chains.base!.setRoot, true);

        const md = readFileSync(join(dir, "2027-03", "report.md"), "utf8");
        assert.match(md, /\| alice \| .* \| 12 \|/); // clicks only in report.md
        assert.match(md, /Clicks on codes with no deal yet: nobody 3/);
        assert.doesNotMatch(readFileSync(join(dir, "2027-03", "report.json"), "utf8"), /clicks|nobody/);
        const proposal = JSON.parse(readFileSync(join(dir, "2027-03", "proposal-input.json"), "utf8"));
        assert.deepEqual(proposal.actions.map((x: { chain: string; signature: string }) => `${x.chain} ${x.signature}`), [
            "arbitrum transfer(address,uint256)",
            "arbitrum setRoot(uint256,bytes32,string)",
            "base transfer(address,uint256)",
            "base setRoot(uint256,bytes32,string)",
        ]);
        assert.ok(JSON.parse(readFileSync(join(dir, "2027-03", "proposal.json"), "utf8")).governor.calldatas.length > 0);
    });

    it("2027-03's proposal executes with the base transfer lost: only the root arrives; arbitrum is paid in full", async function () {
        const r = readReport(dir, "2027-03");
        await at(base, "2027-03-08T00:00:00Z");
        await base.payouts.write.setRoot([202703n, r.chains.base!.root!, r.chains.base!.treeUri!], { account: base.dao.account });
        await at(arb, "2027-03-08T00:00:00Z");
        await arb.usdc.write.transfer([arb.payouts.address, BigInt(r.chains.arbitrum!.tokens[0]!.funding)], { account: arb.dao.account });
        await arb.payouts.write.setRoot([202703n, r.chains.arbitrum!.root!, r.chains.arbitrum!.treeUri!], { account: arb.dao.account });

        // bob claims on arbitrum with the proof from the tree file; anyone may send it.
        const tree = StandardMerkleTree.load<PayoutLeaf>(JSON.parse(readFileSync(join(dir, "2027-03", "tree-arbitrum.json"), "utf8")));
        const c = findClaim(tree, arb.bob.account.address, arb.usdc.address)!;
        await arb.payouts.write.claim([arb.bob.account.address, arb.usdc.address, c.cumulative, c.proof], { account: arb.buyer2.account });
        assert.equal(await arb.payouts.read.claimed([arb.bob.account.address, arb.usdc.address]), usd("25"));
    });

    it("2027-04: the waiting order counts, the dropped deal is reinstated, carol is dropped, and funding makes up the lost transfer", async function () {
        for (const s of [base, arb]) {
            await at(s, "2027-04-01T06:00:00Z");
            await s.networkHelpers.mine();
        }
        const input = await pinCycle({ dir, cycle: "2027-04", clients: () => clients() });
        assert.equal(input.previous, "2027-03");
        assert.equal(input.treeBaseUri, "https://raw.githubusercontent.com/Zenland-DAO/core/main/deploy/partners/cycles-test/2027-04/");
        assert.deepEqual(input.drop.map((d) => ("escrow" in d ? d.escrow : d.code)), [escrows.j]); // copied from 2027-03
        editInput("2027-04", (x) => {
            x.drop = [{ code: "carol", reason: "promised returns in her posts" }];
            x.reinstate = [{ chain: "base", escrow: escrows.j!, droppedIn: "2027-03", reason: "buyer checked: a real customer" }];
        });

        const r = await runAndWrite("2027-04");
        // The SDK's report reader is tested on this very file (sdk test/fixtures/partners-report.json).
        if (process.env.PARTNERS_REPORT_FIXTURE) copyFileSync(join(dir, "2027-04", "report.json"), process.env.PARTNERS_REPORT_FIXTURE);
        const reasons = Object.fromEntries(r.deals.map((d) => [Object.keys(escrows).find((k) => escrows[k]!.toLowerCase() === d.escrow.toLowerCase()), d.reason ?? "counted"]));
        assert.deepEqual(reasons, { d: "counted", j: "counted", bob2: "counted", carol2: "code-dropped", arbAlice: "counted" });
        assert.equal(deal(r, "j")?.reinstated, true);

        const alice = amountOf(r, "alice", "base")!;
        assert.deepEqual([alice.pendingBefore, alice.counted, alice.released, alice.pending], [0n, usd("15"), 0n, usd("15")].map(String));
        const bob = amountOf(r, "bob-tg", "base")!;
        assert.deepEqual([bob.pendingBefore, bob.counted, bob.released, bob.pending], [usd("2.5"), usd("20"), usd("22.5"), 0n].map(String));
        const carol = r.codes.find((c) => c.code === "carol")!;
        assert.equal(carol.dropped, true);
        assert.deepEqual([carol.amounts[0]!.pendingBefore, carol.amounts[0]!.released, carol.amounts[0]!.pending], [usd("3"), 0n, usd("3")].map(String));
        assert.equal(amountOf(r, "alice", "arbitrum")!.pending, usd("2.5").toString());

        // base: alice 20 (from 2027-03, never funded) + bob 22.5; nothing on-chain → funding 42.5.
        assert.deepEqual([r.chains.base!.tokens[0]!.cumulative, r.chains.base!.tokens[0]!.balance, r.chains.base!.tokens[0]!.funding], [usd("42.5"), 0n, usd("42.5")].map(String));
        // arbitrum: nothing new released, 25 funded and claimed: no funding, same root, no action.
        assert.deepEqual([r.chains.arbitrum!.tokens[0]!.claimed, r.chains.arbitrum!.tokens[0]!.funding, r.chains.arbitrum!.setRoot], [usd("25").toString(), "0", false]);
        const proposal = JSON.parse(readFileSync(join(dir, "2027-04", "proposal-input.json"), "utf8"));
        assert.deepEqual(proposal.actions.map((x: { chain: string; signature: string }) => `${x.chain} ${x.signature}`), [
            "base transfer(address,uint256)",
            "base setRoot(uint256,bytes32,string)",
        ]);

        // Executed: both partners claim on base.
        await at(base, "2027-04-08T00:00:00Z");
        await base.usdc.write.transfer([base.payouts.address, usd("42.5")], { account: base.dao.account });
        await base.payouts.write.setRoot([202704n, r.chains.base!.root!, r.chains.base!.treeUri!], { account: base.dao.account });
        const tree = StandardMerkleTree.load<PayoutLeaf>(JSON.parse(readFileSync(join(dir, "2027-04", "tree-base.json"), "utf8")));
        for (const who of [base.alicePayout, base.bob]) {
            const c = findClaim(tree, who.account.address, base.usdc.address)!;
            await base.payouts.write.claim([who.account.address, base.usdc.address, c.cumulative, c.proof], { account: base.buyer2.account });
        }
        assert.equal(await base.usdc.read.balanceOf([base.payouts.address]), 0n);
    });

    it("check reproduces both cycles, and fails after an edit to an input or to a previous report", async function () {
        const ok = await checkCycles({ dir, upTo: "2027-04", clients: clients(), checkPins: (i) => checkPinnedBlocks(i, clients()) });
        assert.deepEqual(ok, [{ cycle: "2027-03", diffs: [] }, { cycle: "2027-04", diffs: [] }]);

        const inputPath = join(dir, "2027-03", "input.json");
        const original = readFileSync(inputPath, "utf8");
        editInput("2027-03", (x) => (x.programStart = "2027-01-02T00:00:00Z"));
        const edited = await checkCycles({ dir, upTo: "2027-04", clients: clients() });
        assert.equal(edited[0]!.cycle, "2027-03");
        assert.ok(edited[0]!.diffs.includes("report.json: differs"));
        writeFileSync(inputPath, original);

        editInput("2027-03", (x) => (x.chains.base!.windowTo -= 1));
        await assert.rejects(checkPinnedBlocks(readCycleInput(inputPath), clients()), /windowTo/);
        writeFileSync(inputPath, original);

        const reportPath = join(dir, "2027-03", "report.json");
        const report = readFileSync(reportPath, "utf8");
        writeFileSync(reportPath, report.replace(`"pending": "2500000"`, `"pending": "25000000"`));
        const only = await checkCycles({ dir, upTo: "2027-04", clients: clients(), only: true });
        assert.deepEqual(only.map((x) => x.cycle), ["2027-04"]);
        assert.ok(only[0]!.diffs.includes("report.json: differs"));
        const all = await checkCycles({ dir, upTo: "2027-04", clients: clients() });
        assert.deepEqual(all[0], { cycle: "2027-03", diffs: ["report.json: differs"] });
        writeFileSync(reportPath, report);
    });
    it("a cycle the DAO votes down: reject moves it out, and the month pinned again builds on the last executed one", async function () {
        // Window of 2027-06 on base (fees up to 2027-05-02): alice 5 (with her 15 pending: 20, released), bob 20.
        await at(base, "2027-04-20T00:00:00Z");
        escrows.alice3 = await payOffer(base, base.buyer, "alice", "1000"); // fee 10 → 5
        escrows.bob3 = await payOffer(base, base.buyer, "bob-tg", "4000"); // fee 40 → 20
        for (const s of [base, arb]) {
            await at(s, "2027-06-01T06:00:00Z");
            await s.networkHelpers.mine();
        }

        const first = await pinCycle({ dir, cycle: "2027-06", clients: () => clients() });
        assert.equal(first.previous, "2027-04"); // cycle numbers may skip a month
        const voted = await runAndWrite("2027-06");
        assert.equal(amountOf(voted, "bob-tg", "base")!.released, usd("20").toString());
        assert.equal(voted.chains.base!.tokens[0]!.cumulative, usd("82.5").toString());
        assert.deepEqual(await rootsNotArrived(dir, "2027-06", clients()), ["base"]);
        await assert.rejects(pinCycle({ dir, cycle: "2027-05", clients: () => clients() }), /already exist/);

        // The Governor (a stand-in answering like OpenZeppelin's) decides whether a proposal with these calls can still execute.
        const gov = await base.viem.deployContract("MockGovernorState", [base.dao.account.address]);
        const governor = { client: base.publicClient, address: gov.address };
        const g = JSON.parse(readFileSync(join(dir, "2027-06", "proposal.json"), "utf8")).governor as { targets: Address[]; values: string[]; calldatas: Hex[]; description: string };
        const id = proposalIdOfFile(join(dir, "2027-06", "proposal.json"));
        const reject = (cycle: string, more: { reason?: string; notSubmitted?: boolean; governor?: typeof governor } = {}) =>
            rejectCycle({ dir, cycle, reason: more.reason ?? "bob-tg's deals need a look", clients: clients(), governor: more.governor ?? governor, notSubmitted: more.notSubmitted, now: new Date("2027-06-12T00:00:00Z") });
        await assert.rejects(reject("2027-06"), /no proposal of governor .* carries this cycle's calls/);
        await assert.rejects(reject("2027-06", { governor: { ...governor, address: base.bob.account.address } }), /no contract at governor/);
        const otherGov = await base.viem.deployContract("MockGovernorState", [base.bob.account.address]);
        await assert.rejects(reject("2027-06", { governor: { ...governor, address: otherGov.address } }), /timelock is/);
        await gov.write.propose([id, g.targets, g.values.map(BigInt), g.calldatas, g.description]);
        for (const state of ["Pending", "Active", "Succeeded", "Queued", "Executed"] as const) {
            await gov.write.setState([id, PROPOSAL_STATES.indexOf(state)]);
            await assert.rejects(reject("2027-06"), new RegExp(`is ${state}: only Defeated, Canceled or Expired`));
        }
        await assert.rejects(reject("2027-06", { notSubmitted: true }), /carries this cycle's calls: drop --not-submitted/);
        await gov.write.setState([id, PROPOSAL_STATES.indexOf("Defeated")]);
        // A copy with another description (another id) that is still running blocks the rejection too.
        await gov.write.propose([id + 1n, [g.targets[1]!], [0n], [g.calldatas[1]!], `${g.description} (again)`]);
        await gov.write.setState([id + 1n, PROPOSAL_STATES.indexOf("Active")]);
        await assert.rejects(reject("2027-06"), new RegExp(`proposal ${id + 1n} is Active`));
        await gov.write.setState([id + 1n, PROPOSAL_STATES.indexOf("Canceled")]);

        // Only the latest cycle can be rejected, only with a reason, and never one whose root arrived.
        await assert.rejects(reject("2027-04"), /reject the latest first/);
        await assert.rejects(reject("2027-06", { reason: " " }), /reason/);
        const name = await reject("2027-06");
        assert.equal(name, "2027-06-rejected");
        assert.match(readFileSync(join(dir, name, "REJECTED.md"), "utf8"), /Recorded 2027-06-12\. Governor .* as failed \(.* Defeated; .* Canceled\)\.[\s\S]*builds on 2027-04[\s\S]*bob-tg's deals need a look/);
        assert.ok(existsSync(join(dir, name, "report.json"))); // kept for the record
        await assert.rejects(reject("2027-04", { notSubmitted: true }), /base: PartnerPayouts is at cycle 202704, so 2027-04 was executed/);

        // Pinned again with bob dropped: same window, built on 2027-04, so bob's rejected 20 was never released.
        const again = await pinCycle({ dir, cycle: "2027-06", clients: () => clients() });
        assert.equal(again.previous, "2027-04");
        assert.deepEqual(again.chains, first.chains);
        editInput("2027-06", (x) => (x.drop = [...x.drop, { code: "bob-tg", reason: "deals under review" }]));
        const r = await runAndWrite("2027-06");
        assert.deepEqual([deal(r, "alice3")?.reason ?? "counted", deal(r, "bob3")?.reason], ["counted", "code-dropped"]);
        assert.equal(amountOf(r, "alice", "base")!.released, usd("20").toString());
        assert.equal(amountOf(r, "bob-tg", "base")?.released ?? "0", "0");
        // base: alice 20 + 20, bob 22.5 (from 2027-04, claimed with alice's first 20) → 62.5, 42.5 claimed: fund 20.
        const t = r.chains.base!.tokens[0]!;
        assert.deepEqual([t.cumulative, t.claimed, t.funding], [usd("62.5"), usd("42.5"), usd("20")].map(String));

        await at(base, "2027-06-15T00:00:00Z");
        await base.usdc.write.transfer([base.payouts.address, usd("20")], { account: base.dao.account });
        await base.payouts.write.setRoot([202706n, r.chains.base!.root!, r.chains.base!.treeUri!], { account: base.dao.account });
        assert.deepEqual(await rootsNotArrived(dir, "2027-06", clients()), []);
        const tree = StandardMerkleTree.load<PayoutLeaf>(JSON.parse(readFileSync(join(dir, "2027-06", "tree-base.json"), "utf8")));
        const c = findClaim(tree, base.alicePayout.account.address, base.usdc.address)!;
        await base.payouts.write.claim([base.alicePayout.account.address, base.usdc.address, c.cumulative, c.proof], { account: base.buyer2.account });
        assert.equal(await base.payouts.read.claimed([base.alicePayout.account.address, base.usdc.address]), usd("40"));
        assert.equal(await base.usdc.read.balanceOf([base.payouts.address]), 0n);

        // check ignores the rejected folder, and refuses a history where a cycle doesn't build on the one before it.
        const ok = await checkCycles({ dir, upTo: "2027-06", clients: clients() });
        assert.deepEqual(ok, ["2027-03", "2027-04", "2027-06"].map((cycle) => ({ cycle, diffs: [] })));
        const path = join(dir, "2027-06", "input.json");
        const original = readFileSync(path, "utf8");
        editInput("2027-06", (x) => (x.previous = "2027-03"));
        await assert.rejects(checkCycles({ dir, upTo: "2027-06", clients: clients() }), /2027-06 builds on 2027-03, but the cycle before it is 2027-04/);
        writeFileSync(path, original);
    });
});
