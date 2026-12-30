/**
 * @fileoverview The monthly script's decoder (deploy/partners/decode.ts, suffix.ts) on the same cases as the SDK's
 * (sdk test/partners/decode.test.ts, decode4337.test.ts, suffix.test.ts): the two copies must give the same answer,
 * since zen.land's estimate uses the SDK's and the payout uses this one (docs/partners-spec.md §3.2, §7).
 *
 * - The paying ABI keeps the frozen selectors, and the events the script reads are the ones the contracts emit.
 * - The suffix is byte for byte ox's ERC-8021 schema 1.
 * - Every §3.2 rule on hand-built transactions, and three real NYKNYC 4337 transactions (fixture copied from the SDK).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import { Attribution } from "ox/erc8021";
import {
    concat,
    decodeFunctionData,
    encodeAbiParameters,
    encodeEventTopics,
    encodeFunctionData,
    keccak256,
    numberToHex,
    pad,
    parseAbi,
    size,
    toEventSelector,
    toFunctionSelector,
    toFunctionSignature,
    toEventSignature,
    toHex,
    zeroAddress,
    type Abi,
    type Address,
    type Hex,
} from "viem";
import { entryPoint07Abi } from "viem/account-abstraction";

import { CODES_ABI, ENTRY_POINTS, ESCROW_EVENTS_ABI, FACTORY_EVENTS_ABI, PAYING_ABI, ROLE_OFFER, ROLE_ORDER, finalSalt } from "../../../deploy/partners/abis.ts";
import { PARTNER_PAYING_SELECTORS, partnerCodeOfDeal, partnerDealsOfLogs, type PartnerDealRef, type PartnerLog } from "../../../deploy/partners/decode.ts";
import { partnerSuffix, type PartnerRegistry } from "../../../deploy/partners/suffix.ts";

const REGISTRY_ADDRESS: Address = "0x6F1C1e10B3F34EA6a889eE639304001C52750821";
const registry: PartnerRegistry = { address: REGISTRY_ADDRESS, chainId: 8453 };
const testnetRegistry: PartnerRegistry = { address: REGISTRY_ADDRESS, chainId: 84532 };
const FACTORY: Address = "0xf6b2000000000000000000000000000000fc3f00";
const BUYER: Address = "0x00000000000000000000000000000000000000b1";
const SELLER: Address = "0x00000000000000000000000000000000000000c1";
const RELAYER: Address = "0x00000000000000000000000000000000000000d1";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const [EP07, EP08] = ENTRY_POINTS as [Address, Address];

type Offer = {
    seller: Address; buyer: Address; token: Address; amount: bigint; agent: Address; agentAssignmentFeeBps: bigint;
    agentDisputeFeeBps: bigint; buyerProtectionTime: bigint; termsHash: Hex; title: string; salt: Hex; validUntil: bigint;
    version: bigint; openMarket: boolean;
};
type OrderParams = {
    salt: Hex; seller: Address; token: Address; amount: bigint; agent: Address; agentAssignmentFeeBps: bigint;
    agentDisputeFeeBps: bigint; buyerProtectionTime: bigint; termsHash: Hex; title: string; version: bigint;
    expectedEscrow: Address; openMarket: boolean;
};

const offer = (salt: string, over: Partial<Offer> = {}): Offer => ({
    seller: SELLER,
    buyer: zeroAddress,
    token: USDC,
    amount: 100_000_000n,
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 86_400n,
    termsHash: keccak256(toHex("terms")),
    title: "Logo",
    salt: keccak256(toHex(salt)),
    validUntil: 2_000_000_000n,
    version: 2n,
    openMarket: false,
    ...over,
});
const order = (salt: string): OrderParams => ({
    salt: keccak256(toHex(salt)),
    seller: SELLER,
    token: USDC,
    amount: 50_000_000n,
    agent: zeroAddress,
    agentAssignmentFeeBps: 0n,
    agentDisputeFeeBps: 0n,
    buyerProtectionTime: 86_400n,
    termsHash: keccak256(toHex("terms")),
    title: "Translation",
    version: 2n,
    expectedEscrow: zeroAddress,
    openMarket: false,
});
const offerDeal = (o: Offer, buyer: Address = BUYER): PartnerDealRef => ({
    escrow: "0x00000000000000000000000000000000000e5c01",
    buyer,
    role: ROLE_OFFER,
    finalSalt: finalSalt(ROLE_OFFER, o.salt, o.seller),
});
const orderDeal = (p: OrderParams, buyer: Address = BUYER): PartnerDealRef => ({
    escrow: "0x00000000000000000000000000000000000e5c02",
    buyer,
    role: ROLE_ORDER,
    finalSalt: finalSalt(ROLE_ORDER, p.salt, buyer),
});
const SIG: Hex = `0x${"ab".repeat(65)}`;
const PERMIT = { deadline: 2_000_000_000n, v: 27, r: pad("0x01"), s: pad("0x02") } as const;
const acceptOffer = (o: Offer, sig: Hex = SIG) => encodeFunctionData({ abi: PAYING_ABI, functionName: "acceptOffer", args: [o, sig] });
const createOrder = (p: OrderParams, text = "") => encodeFunctionData({ abi: PAYING_ABI, functionName: "createOrder", args: [p, text] });
const withCode = (data: Hex, code: string, reg = registry) => concat([data, partnerSuffix(code, reg)]);
const decode = (tx: { from: Address; to: Address | null; input: Hex }, deal: PartnerDealRef, logs: PartnerLog[] = []) =>
    partnerCodeOfDeal({ tx, logs, deal, factory: FACTORY, registry });

describe("partner decoder: ABI and suffix bytes", function () {
    it("paying selectors are the frozen v2 factory's (docs/v2-spec/selectors.json)", function () {
        assert.deepEqual(PARTNER_PAYING_SELECTORS, {
            acceptOffer: "0x679f160c",
            acceptOfferWithPermit: "0x481b9531",
            createOrder: "0xf93098a1",
            createOrderWithPermit: "0xc9c68bd3",
        });
        const frozen = JSON.parse(readFileSync(new URL("../../../docs/v2-spec/selectors.json", import.meta.url), "utf8")) as unknown;
        const text = JSON.stringify(frozen);
        for (const s of Object.values(PARTNER_PAYING_SELECTORS)) assert.ok(text.includes(s), s);
    });

    it("the functions and events the script reads are the build's", async function () {
        const sigs = async (name: string) => {
            const abi = (await hre.artifacts.readArtifact(name)).abi as Abi;
            return new Set(abi.map((x) => (x.type === "function" ? toFunctionSignature(x) : x.type === "event" ? toEventSignature(x) : "")));
        };
        const factory = await sigs("EscrowFactoryV2");
        for (const x of PAYING_ABI) assert.ok(factory.has(toFunctionSignature(x)), toFunctionSignature(x));
        for (const x of FACTORY_EVENTS_ABI) assert.ok(factory.has(toEventSignature(x)), toEventSignature(x));
        const escrow = await sigs("EscrowImplementationV2");
        for (const x of ESCROW_EVENTS_ABI) assert.ok(escrow.has(toEventSignature(x)), toEventSignature(x));
        const codes = await sigs("PartnerCodes");
        for (const x of CODES_ABI) assert.ok(codes.has(toEventSignature(x)), toEventSignature(x));
        // docs/v2-spec.md §2: ROLE_OFFER 0xf032fae8…63b6, ROLE_ORDER 0x0ed387bc…537e
        assert.ok(ROLE_OFFER.startsWith("0xf032fae8") && ROLE_OFFER.endsWith("63b6"), ROLE_OFFER);
        assert.ok(ROLE_ORDER.startsWith("0x0ed387bc") && ROLE_ORDER.endsWith("537e"), ROLE_ORDER);
    });

    it("the suffix is ox's ERC-8021 schema 1, lower case", function () {
        for (const code of ["alice", "bob-tg", "a1b", "x".repeat(20)]) {
            for (const reg of [registry, testnetRegistry, { address: REGISTRY_ADDRESS, chainId: 1 }, { address: REGISTRY_ADDRESS, chainId: 31337 }]) {
                const ox = Attribution.toDataSuffix({ codes: [code], codeRegistry: { address: reg.address, chainId: reg.chainId } });
                assert.equal(partnerSuffix(code, reg), ox.toLowerCase());
            }
        }
        assert.equal((partnerSuffix("alice", registry).length - 2) / 2, 46);
        assert.throws(() => partnerSuffix("Alice", registry));
        assert.throws(() => partnerSuffix("a--b", registry));
    });
});

describe("partner decoder (a): an EOA pays the factory", function () {
    const o = offer("eoa");
    const p = order("eoa");

    it("all four paying calls carry their code", function () {
        const calls: [Hex, PartnerDealRef][] = [
            [acceptOffer(o), offerDeal(o)],
            [encodeFunctionData({ abi: PAYING_ABI, functionName: "acceptOfferWithPermit", args: [o, SIG, PERMIT] }), offerDeal(o)],
            [createOrder(p, "terms text"), orderDeal(p)],
            [encodeFunctionData({ abi: PAYING_ABI, functionName: "createOrderWithPermit", args: [p, "", PERMIT] }), orderDeal(p)],
        ];
        for (const [data, deal] of calls) {
            assert.deepEqual(decode({ from: BUYER, to: FACTORY, input: withCode(data, "alice") }, deal), { kind: "code", code: "alice", via: "eoa" });
            assert.deepEqual(decode({ from: BUYER, to: FACTORY, input: data }, deal), { kind: "none", via: "eoa" });
        }
    });

    it("someone else sending the buyer's call (a relayer) → not readable", function () {
        assert.deepEqual(decode({ from: RELAYER, to: FACTORY, input: withCode(acceptOffer(o), "alice") }, offerDeal(o)), {
            kind: "not-readable",
            reason: "not-from-buyer",
            registryBytes: true,
        });
    });

    it("a call for another deal (other salt, other seller, other role) → no match", function () {
        const tx = { from: BUYER, to: FACTORY, input: withCode(acceptOffer(o), "alice") };
        assert.equal(decode(tx, offerDeal(offer("other"))).kind, "not-readable");
        assert.equal((decode(tx, offerDeal(offer("other"))) as { reason: string }).reason, "no-matching-call");
        assert.equal((decode(tx, offerDeal({ ...o, seller: RELAYER })) as { reason: string }).reason, "no-matching-call");
        assert.equal((decode(tx, { ...offerDeal(o), role: ROLE_ORDER }) as { reason: string }).reason, "no-matching-call");
        // An order's salt names its buyer: the same call from another buyer is another deal.
        assert.deepEqual(decode({ from: RELAYER, to: FACTORY, input: createOrder(p) }, orderDeal(p, RELAYER)), { kind: "none", via: "eoa" });
        assert.equal(decode({ from: RELAYER, to: FACTORY, input: createOrder(p) }, orderDeal(p)).kind, "not-readable");
    });

    it("bytes inside the arguments that end like our suffix are never a code", function () {
        const fake = partnerSuffix("evil", registry);
        const fakeLen = (fake.length - 2) / 2;
        const sig = concat([`0x${"00".repeat(96 - fakeLen)}`, fake]); // 96 bytes: no padding after it
        const input = acceptOffer(o, sig);
        assert.deepEqual(Attribution.fromData(input)?.codes, ["evil"]); // a naive "read the end" decoder is fooled
        assert.deepEqual(decode({ from: BUYER, to: FACTORY, input }, offerDeal(o)), { kind: "none", via: "eoa" });
        assert.deepEqual(decode({ from: BUYER, to: FACTORY, input: withCode(input, "alice") }, offerDeal(o)), { kind: "code", code: "alice", via: "eoa" });
    });

    it("a wallet's own suffix after ours doesn't hide ours", function () {
        const builder = Attribution.toDataSuffix({ codes: ["baseapp"] }) as Hex;
        assert.deepEqual(decode({ from: BUYER, to: FACTORY, input: concat([withCode(acceptOffer(o), "alice"), builder]) }, offerDeal(o)), {
            kind: "code",
            code: "alice",
            via: "eoa",
        });
    });

    it("a non-canonical encoding loses its code", function () {
        const canonical = acceptOffer(o);
        const head = canonical.slice(0, 2 + 2 * (4 + 32));
        const sigOffset = BigInt(`0x${canonical.slice(2 + 2 * (4 + 32), 2 + 2 * (4 + 64))}`);
        const rest = canonical.slice(2 + 2 * (4 + 64));
        const offerBytes = rest.slice(0, Number(sigOffset - 64n) * 2);
        const sigBytes = rest.slice(Number(sigOffset - 64n) * 2);
        const moved = `${head}${numberToHex(sigOffset + 32n, { size: 32 }).slice(2)}${offerBytes}${"00".repeat(32)}${sigBytes}` as Hex;
        assert.notEqual(moved, canonical);
        assert.deepEqual(decode({ from: BUYER, to: FACTORY, input: withCode(moved, "alice") }, offerDeal(o)), { kind: "none", via: "eoa" });
    });

    it("our registry on the other network is not ours", function () {
        assert.deepEqual(decode({ from: BUYER, to: FACTORY, input: withCode(acceptOffer(o), "alice", testnetRegistry) }, offerDeal(o)), {
            kind: "none",
            via: "eoa",
        });
    });
});

const kernelExecuteAbi = parseAbi(["function execute(bytes32 execMode, bytes executionCalldata)"]);
const kernelSingle = (to: Address, data: Hex) => encodeFunctionData({ abi: kernelExecuteAbi, args: [pad("0x00"), concat([to, pad("0x00"), data])] });
const kernelBatch = (calls: { to: Address; data: Hex }[]) =>
    encodeFunctionData({
        abi: kernelExecuteAbi,
        args: [
            `0x01${"00".repeat(31)}`,
            encodeAbiParameters(
                [{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }],
                [calls.map((c) => ({ target: c.to, value: 0n, callData: c.data }))],
            ),
        ],
    });
const op = (sender: Address, nonce: bigint, callData: Hex) => ({
    sender,
    nonce,
    initCode: "0x" as Hex,
    callData,
    accountGasLimits: pad("0x01"),
    preVerificationGas: 1n,
    gasFees: pad("0x01"),
    paymasterAndData: "0x" as Hex,
    signature: "0x" as Hex,
});
const handleOps = (ops: ReturnType<typeof op>[]) => encodeFunctionData({ abi: entryPoint07Abi, functionName: "handleOps", args: [ops, RELAYER] });
const opEvent = (entryPoint: Address, sender: Address, nonce: bigint, success: boolean): PartnerLog => {
    const event = entryPoint07Abi.find((x) => x.type === "event" && x.name === "UserOperationEvent")!;
    return {
        address: entryPoint,
        topics: encodeEventTopics({ abi: [event], eventName: "UserOperationEvent", args: { userOpHash: pad("0x99"), sender, paymaster: zeroAddress } }) as Hex[],
        data: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }], [nonce, success, 1n, 1n]),
    };
};

describe("partner decoder (b): a smart wallet pays through an EntryPoint", function () {
    const o = offer("op");
    const p = order("op");
    const WALLET: Address = "0x00000000000000000000000000000000000000ae";
    const OTHER_WALLET: Address = "0x00000000000000000000000000000000000000af";

    it("v0.7 and v0.8, single and batch calls", function () {
        for (const ep of [EP07, EP08]) {
            const single = handleOps([op(WALLET, 0n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice")))]);
            assert.deepEqual(decode({ from: RELAYER, to: ep, input: single }, offerDeal(o, WALLET), [opEvent(ep, WALLET, 0n, true)]), {
                kind: "code",
                code: "alice",
                via: "userop",
            });
            const batch = handleOps([op(WALLET, 1n, kernelBatch([{ to: USDC, data: "0x095ea7b3" }, { to: FACTORY, data: withCode(createOrder(p), "bob-tg") }]))]);
            assert.deepEqual(decode({ from: RELAYER, to: ep, input: batch }, orderDeal(p, WALLET), [opEvent(ep, WALLET, 1n, true)]), {
                kind: "code",
                code: "bob-tg",
                via: "userop",
            });
        }
    });

    it("an op that failed, or whose event comes from another contract or has another nonce, doesn't count", function () {
        const input = handleOps([op(WALLET, 3n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice")))]);
        const tx = { from: RELAYER, to: EP07, input };
        const deal = offerDeal(o, WALLET);
        assert.equal((decode(tx, deal, [opEvent(EP07, WALLET, 3n, false)]) as { reason: string }).reason, "not-from-buyer");
        assert.equal(decode(tx, deal, [opEvent(EP08, WALLET, 3n, true)]).kind, "not-readable");
        assert.equal(decode(tx, deal, [opEvent(EP07, WALLET, 4n, true)]).kind, "not-readable");
        assert.equal(decode(tx, deal, []).kind, "not-readable");
    });

    it("the call must be in the buyer's own op, not another sender's in the same bundle", function () {
        const input = handleOps([op(OTHER_WALLET, 0n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice"))), op(WALLET, 0n, kernelSingle(USDC, "0x"))]);
        const logs = [opEvent(EP07, OTHER_WALLET, 0n, true), opEvent(EP07, WALLET, 0n, true)];
        assert.equal((decode({ from: RELAYER, to: EP07, input }, offerDeal(o, WALLET), logs) as { reason: string }).reason, "not-from-buyer");
    });

    it("two answers for one deal → ambiguous", function () {
        const input = handleOps([
            op(WALLET, 0n, kernelSingle(FACTORY, withCode(acceptOffer(o), "alice"))),
            op(WALLET, 1n, kernelSingle(FACTORY, withCode(acceptOffer(o), "bob-tg"))),
        ]);
        const logs = [opEvent(EP07, WALLET, 0n, true), opEvent(EP07, WALLET, 1n, true)];
        assert.equal((decode({ from: RELAYER, to: EP07, input }, offerDeal(o, WALLET), logs) as { reason: string }).reason, "ambiguous");
    });

    it("a copy of the call hidden in the seller's signature neither adds a code nor hides the buyer's", function () {
        const hidden = withCode(acceptOffer(o), "seller-code");
        const sig = concat([`0x${"ab".repeat(65)}`, hidden]);
        const logs = [opEvent(EP07, WALLET, 0n, true)];
        const send = (data: Hex) => decode({ from: RELAYER, to: EP07, input: handleOps([op(WALLET, 0n, kernelSingle(FACTORY, data))]) }, offerDeal(o, WALLET), logs);
        assert.deepEqual(send(withCode(acceptOffer(o, sig), "alice")), { kind: "code", code: "alice", via: "userop" });
        assert.deepEqual(send(acceptOffer(o, sig)), { kind: "none", via: "userop" });
    });

    it("a code on the outer execute, not on the factory call, is not read", function () {
        const input = handleOps([op(WALLET, 0n, concat([kernelSingle(FACTORY, acceptOffer(o)), partnerSuffix("alice", registry)]))]);
        assert.deepEqual(decode({ from: RELAYER, to: EP07, input }, offerDeal(o, WALLET), [opEvent(EP07, WALLET, 0n, true)]), { kind: "none", via: "userop" });
    });
});

describe("partner decoder (c): the buyer's own wallet called directly: only the bytes it runs are read", function () {
    const safeAbi = parseAbi([
        "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)",
    ]);
    const SAFE: Address = "0x00000000000000000000000000000000000005af";
    const p = order("safe");
    const SAFE_SIGS: Hex = `0x${"11".repeat(65)}`;
    const exec = (data: Hex) => encodeFunctionData({ abi: safeAbi, args: [FACTORY, 0n, data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, SAFE_SIGS] });
    const word = (v: bigint) => numberToHex(v, { size: 32 });

    it("reads the code inside the wallet's call", function () {
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: exec(withCode(createOrder(p), "carol")) }, orderDeal(p, SAFE)), {
            kind: "code",
            code: "carol",
            via: "wallet",
        });
    });

    it("a wallet that isn't the buyer (a router, a relayer contract) → not readable", function () {
        const ROUTER: Address = "0x00000000000000000000000000000000000000ee";
        assert.deepEqual(decode({ from: SAFE, to: ROUTER, input: exec(withCode(createOrder(p), "carol")) }, orderDeal(p, SAFE)), {
            kind: "not-readable",
            reason: "not-from-buyer",
            registryBytes: true,
        });
        assert.deepEqual(decode({ from: SAFE, to: ROUTER, input: exec(createOrder(order("x"))) }, orderDeal(p, SAFE)), {
            kind: "not-readable",
            reason: "no-matching-call",
            registryBytes: false,
        });
    });

    it("a sender who wraps the signed call in a longer fake call gets nothing: only the bytes the wallet runs are read", function () {
        // The wallet's `data` offset points inside a fake acceptOffer whose "signature" holds the signed call; the
        // sender's suffix follows the fake. The wallet runs exactly the signed bytes (alice's), the fake never runs.
        const o = offer("relayed");
        const signed = withCode(acceptOffer(o), "alice");
        const inner = concat([encodeAbiParameters([{ type: "uint256" }], [BigInt(size(signed))]), signed]);
        const fake = acceptOffer(o, concat([SIG, inner]));
        const blob = concat([fake, partnerSuffix("mallory", registry)]);
        const padded = concat([blob, `0x${"00".repeat((32 - (size(blob) % 32)) % 32)}`]);
        const at = fake.slice(2).indexOf(inner.slice(2)) / 2;
        const input = concat([
            toFunctionSelector(safeAbi[0]),
            pad(FACTORY), word(0n), word(BigInt(320 + at)), word(0n), word(0n), word(0n), word(0n), pad(zeroAddress), pad(zeroAddress),
            word(BigInt(320 + size(padded))),
            padded,
            word(65n), SAFE_SIGS, `0x${"00".repeat(31)}`,
        ]);
        assert.equal(decodeFunctionData({ abi: safeAbi, data: input }).args[2], signed);
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input }, offerDeal(o, SAFE)), { kind: "code", code: "alice", via: "wallet" });
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: exec(signed) }, offerDeal(o, SAFE)), { kind: "code", code: "alice", via: "wallet" });
    });

    it("a sender who puts the wallet's data last and appends their code after it gets nothing", function () {
        // Signatures first, then `data`, then the sender's suffix right after data's bytes (where padding would be).
        const o = offer("appended");
        const relayed = (signed: Hex) =>
            concat([
                toFunctionSelector(safeAbi[0]),
                pad(FACTORY), word(0n), word(448n), word(0n), word(0n), word(0n), word(0n), pad(zeroAddress), pad(zeroAddress), word(320n),
                word(65n), SAFE_SIGS, `0x${"00".repeat(31)}`,
                word(BigInt(size(signed))), signed, partnerSuffix("mallory", registry),
            ]);
        assert.equal(decodeFunctionData({ abi: safeAbi, data: relayed(acceptOffer(o)) }).args[2], acceptOffer(o));
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: relayed(acceptOffer(o)) }, offerDeal(o, SAFE)), { kind: "none", via: "wallet" });
        // Nor after a signed call that ends in someone else's ERC-8021 suffix, or in ours for another chain.
        const foreign = concat([acceptOffer(o), Attribution.toDataSuffix({ codes: ["somebuilder"] })]);
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: relayed(foreign) }, offerDeal(o, SAFE)), { kind: "none", via: "wallet" });
        const otherChain = withCode(acceptOffer(o), "alice", testnetRegistry);
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: relayed(otherChain) }, offerDeal(o, SAFE)), { kind: "none", via: "wallet" });
        // A code on the outer call of a canonical input is not read either.
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: concat([exec(acceptOffer(o)), partnerSuffix("mallory", registry)]) }, offerDeal(o, SAFE)), {
            kind: "none",
            via: "wallet",
        });
    });

    it("a copy of the call hidden in the seller's signature neither adds a code nor hides the buyer's", function () {
        const o = offer("hidden-direct");
        const sig = concat([SIG, withCode(acceptOffer(o), "seller-code")]);
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: exec(withCode(acceptOffer(o, sig), "alice")) }, offerDeal(o, SAFE)), { kind: "code", code: "alice", via: "wallet" });
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: exec(acceptOffer(o, sig)) }, offerDeal(o, SAFE)), { kind: "none", via: "wallet" });
    });

    it("the other wallet entry points are read; an unknown one, or ERC-7579/7821 execute(bytes32,bytes), is not readable", function () {
        const call = withCode(createOrder(p), "carol");
        const wallets = parseAbi([
            "function execute(address target, uint256 value, bytes data)",
            "function execute(bytes32 mode, bytes executionCalldata)",
            "function execute(address target, bytes data)",
            "function multicall(bytes[] calls)",
        ]);
        const erc7579Single = concat([FACTORY, word(0n), call]); // target ‖ value ‖ callData
        for (const input of [
            encodeFunctionData({ abi: [wallets[0]], args: [FACTORY, 0n, call] }),
            encodeFunctionData({ abi: [wallets[2]], args: [FACTORY, call] }),
        ]) {
            assert.deepEqual(decode({ from: RELAYER, to: SAFE, input }, orderDeal(p, SAFE)), { kind: "code", code: "carol", via: "wallet" });
        }
        for (const input of [encodeFunctionData({ abi: [wallets[3]], args: [[call]] }), encodeFunctionData({ abi: [wallets[1]], args: [`0x${"00".repeat(32)}`, erc7579Single] })]) {
            assert.deepEqual(decode({ from: RELAYER, to: SAFE, input }, orderDeal(p, SAFE)), { kind: "not-readable", reason: "not-from-buyer", registryBytes: true });
        }
        assert.deepEqual(decode({ from: RELAYER, to: SAFE, input: encodeFunctionData({ abi: [wallets[3]], args: [[call]] }) }, orderDeal(p, SAFE)), {
            kind: "not-readable",
            reason: "not-from-buyer",
            registryBytes: true,
        });
    });

    it("a contract creation (to = null) → not readable", function () {
        assert.equal(decode({ from: BUYER, to: null, input: withCode(createOrder(p), "carol") }, orderDeal(p)).kind, "not-readable");
    });
});

describe("partner decoder on real NYKNYC 4337 transactions (the SDK's fixture)", function () {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/partners-4337.json", import.meta.url), "utf8")) as {
        factory: Address;
        registry: PartnerRegistry;
        cases: { name: string; tx: { from: Address; to: Address; input: Hex }; logs: PartnerLog[]; expected: { code: string }[] }[];
    };
    const factory = fixture.factory;
    const reg = fixture.registry;

    it("names the testnet PartnerCodes as the registry", function () {
        assert.deepEqual(reg, testnetRegistry);
    });

    for (const c of fixture.cases) {
        it(c.name, function () {
            const deals = partnerDealsOfLogs(c.logs, factory);
            assert.equal(deals.length, c.expected.length);
            deals.forEach((deal, i) => {
                assert.deepEqual(partnerCodeOfDeal({ tx: c.tx, logs: c.logs, deal, factory, registry: reg }), { kind: "code", code: c.expected[i]!.code, via: "userop" });
            });
        });
    }

    it("a failed op doesn't count: without its UserOperationEvent success the deal has no readable code", function () {
        const c = fixture.cases[2]!;
        const [deal] = partnerDealsOfLogs(c.logs, factory);
        const topic = toEventSelector(entryPoint07Abi.find((x) => x.type === "event" && x.name === "UserOperationEvent")!);
        const noEvents = c.logs.filter((l) => l.topics[0] !== topic);
        assert.equal(noEvents.length, c.logs.length - 2);
        assert.deepEqual(partnerCodeOfDeal({ tx: c.tx, logs: noEvents, deal: deal!, factory, registry: reg }), {
            kind: "not-readable",
            reason: "not-from-buyer",
            registryBytes: true,
        });
    });

    it("another registry reads no code", function () {
        const c = fixture.cases[0]!;
        const [deal] = partnerDealsOfLogs(c.logs, factory);
        assert.deepEqual(partnerCodeOfDeal({ tx: c.tx, logs: c.logs, deal: deal!, factory, registry }), { kind: "none", via: "userop" });
    });
});
