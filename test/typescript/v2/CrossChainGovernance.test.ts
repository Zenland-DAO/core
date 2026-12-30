/**
 * @fileoverview The cross-chain proposal builder (deploy/governance/crossChain.ts, docs/v2-spec.md §15.4): encodings,
 * grouping, ETH value, refusals; and that FxGovernanceReceiver decodes the builder's Polygon batch. No network.
 * Mainnet proposals here use the Z19 stand-in timelock (deploy/v2/mainnet-stand-ins.json); the real launch file has
 * none yet, so a mainnet build from it is refused.
 * The real bridges are exercised by CrossChainGovernanceFork.test.ts (ZENLAND_FORK=1).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbiItem, parseGwei, size, toBytes, toFunctionSelector, zeroAddress, type Hex } from "viem";
import {
    BRIDGE,
    FX_CALLS_PARAM,
    SEPOLIA_BRIDGE,
    arbitrumSubmissionCost,
    buildProposal as buildWith,
    l1ToL2Alias,
    type ProposalInput,
} from "../../../deploy/governance/crossChain.ts";
import { readLaunch } from "../../../deploy/v2/launch.ts";
import { MAINNET, TIMELOCK as OLD_TIMELOCK } from "../../../deploy/v2/config.ts";

const STAND_INS = readLaunch(new URL("../../../deploy/v2/mainnet-stand-ins.json", import.meta.url).pathname);
/** The new DAO's timelock as the builder sees it (stand-in until DAOLand makes it), and its L2 alias. */
const TIMELOCK = STAND_INS.timelock!;
const TIMELOCK_ALIAS = l1ToL2Alias(TIMELOCK);
const buildProposal = (input: ProposalInput) => buildWith(input, STAND_INS);

const FACTORY = "0xba2c6322fd59e2703a28d82db572950297600129";
const FEE_MANAGER = "0x14f582bd5ddbc3e8416b9d3a9e5f0d3b6ce4206f";
const RECEIVER = "0x00000000000000000000000000000000000f1234";
const INBOX_ABI = [
    parseAbiItem(
        "function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)",
    ),
] as const;
const PORTAL_ABI = [parseAbiItem("function depositTransaction(address _to, uint256 _value, uint64 _gasLimit, bool _isCreation, bytes _data) payable")] as const;
const FX_ROOT_ABI = [parseAbiItem("function sendMessageToChild(address _receiver, bytes _data)")] as const;
const SET_SELLER_ACCEPT_TIME = toFunctionSelector("setSellerAcceptTime(uint256)");

const mixed: ProposalInput = {
    title: "Test proposal",
    summary: "Touches all four chains.",
    polygonReceiver: RECEIVER,
    actions: [
        { chain: "polygon", target: FACTORY, signature: "setSellerAcceptTime(uint256)", args: ["604800"] },
        { chain: "arbitrum", target: FACTORY, signature: "setSellerAcceptTime(uint256)", args: [172800] },
        { chain: "ethereum", target: FACTORY, signature: "setAgentResponseTime(uint256)", args: ["864000"] },
        { chain: "polygon", target: FEE_MANAGER, signature: "setTreasury(address)", args: ["0x000000000000000000000000000000000000dEaD"] },
        { chain: "base", target: FEE_MANAGER, data: "0xf0f44260000000000000000000000000000000000000000000000000000000000000dead", gasLimit: 200000 },
    ],
};

describe("Cross-chain proposal builder (spec §15.4)", function () {
    it("aliases a timelock as Arbitrum and OP do (the old DAO's → 0xbA8A…31eE), wrapping at 2^160", function () {
        assert.equal(l1ToL2Alias(OLD_TIMELOCK), "0xbA8A0AC657bd38c8Ef2568C1642b02d2B96F31eE");
        assert.equal(l1ToL2Alias("0xffffffffffffffffffffffffffffffffffffffff"), getAddress("0x1111000000000000000000000000000000001110"));
    });

    it("groups messages: one per Ethereum/Arbitrum/Base action, all Polygon actions in one batch at the first one's place", function () {
        const p = buildProposal(mixed);
        assert.deepEqual(p.messages.map((m) => m.chain), ["polygon", "arbitrum", "ethereum", "base"]);
        assert.equal(p.governor.targets.length, 4);
        assert.deepEqual(p.governor.targets, [BRIDGE.polygonFxRoot, BRIDGE.arbitrumInbox, getAddress(FACTORY), BRIDGE.baseOptimismPortal]);
        assert.equal(p.messages[0].l2.calls.length, 2);
    });

    it("encodes the Ethereum action as a direct timelock call", function () {
        const m = buildProposal(mixed).messages[2];
        assert.equal(m.l1Target, getAddress(FACTORY));
        assert.equal(m.valueWei, 0n);
        assert.equal(m.l1Data, toFunctionSelector("setAgentResponseTime(uint256)") + (864000).toString(16).padStart(64, "0"));
    });

    it("encodes the Arbitrum retryable: alias refunds, default gas, value = submission + gas × price", function () {
        const p = buildProposal(mixed);
        const m = p.messages[1];
        const { args } = decodeFunctionData({ abi: INBOX_ABI, data: m.l1Data });
        const [to, l2Value, maxSubmissionCost, excessRefund, valueRefund, gasLimit, maxFeePerGas, data] = args;
        assert.equal(to, getAddress(FACTORY));
        assert.equal(l2Value, 0n);
        assert.equal(excessRefund, TIMELOCK_ALIAS);
        assert.equal(valueRefund, TIMELOCK_ALIAS, "only the DAO's alias can cancel the ticket");
        assert.equal(gasLimit, 300_000n);
        assert.equal(maxFeePerGas, parseGwei("5"));
        assert.equal(data.slice(0, 10), SET_SELLER_ACCEPT_TIME);
        assert.equal(maxSubmissionCost, (1400n + 6n * BigInt(size(data))) * parseGwei("100"));
        assert.equal(maxSubmissionCost, arbitrumSubmissionCost(36, parseGwei("100")));
        assert.equal(m.valueWei, maxSubmissionCost + gasLimit * maxFeePerGas);
        assert.equal(m.l2.sender, TIMELOCK_ALIAS);
    });

    it("encodes the Base deposit: value 0, own gas limit, raw data passed through", function () {
        const m = buildProposal(mixed).messages[3];
        const { args } = decodeFunctionData({ abi: PORTAL_ABI, data: m.l1Data });
        assert.deepEqual(args, [getAddress(FEE_MANAGER), 0n, 200_000n, false, mixed.actions[4].data]);
        assert.equal(m.valueWei, 0n);
    });

    it("encodes the Polygon batch as abi.encode(Call[]) to the receiver", function () {
        const m = buildProposal(mixed).messages[0];
        const { args } = decodeFunctionData({ abi: FX_ROOT_ABI, data: m.l1Data });
        assert.equal(args[0], getAddress(RECEIVER));
        const [calls] = decodeAbiParameters(FX_CALLS_PARAM, args[1]);
        assert.equal(calls.length, 2);
        assert.equal(calls[0].target, getAddress(FACTORY));
        assert.equal(calls[0].data.slice(0, 10), SET_SELLER_ACCEPT_TIME);
        assert.equal(calls[1].target, getAddress(FEE_MANAGER));
        assert.equal(m.valueWei, 0n);
    });

    it("sums the executor's ETH and hashes the description as the governor does", function () {
        const p = buildProposal(mixed);
        assert.equal(p.executeValueWei, p.messages[1].valueWei);
        assert.deepEqual(p.governor.values, [0n, p.messages[1].valueWei, 0n, 0n]);
        assert.equal(p.descriptionHash, keccak256(toBytes(p.governor.description)));
        assert.ok(p.governor.description.startsWith("# Test proposal\n\nTouches all four chains.\n\n## Calls\n"));
        assert.ok(p.governor.description.includes("- polygon: "));
    });

    it("rehearsal on sepolia: Sepolia's bridges, the given timelock's alias as sender and refund address", function () {
        const timelock = "0x00000000000000000000000000000000000a11ce";
        const p = buildProposal({ ...mixed, network: "sepolia", timelock, polygonReceiver: undefined, actions: mixed.actions.filter((a) => a.chain !== "polygon") });
        assert.deepEqual(p.governor.targets, [SEPOLIA_BRIDGE.arbitrumInbox, getAddress(FACTORY), SEPOLIA_BRIDGE.baseOptimismPortal]);
        const alias = l1ToL2Alias(timelock);
        const [arb, eth, base] = p.messages;
        const { args } = decodeFunctionData({ abi: INBOX_ABI, data: arb.l1Data });
        assert.equal(args[3], alias);
        assert.equal(args[4], alias);
        assert.equal(arb.l2.sender, alias);
        assert.equal(base.l2.sender, alias);
        assert.equal(eth.l2.sender, getAddress(timelock));
        // Same calldata and value as mainnet for the same actions: only the addresses change.
        const main = buildProposal({ ...mixed, polygonReceiver: undefined, actions: mixed.actions.filter((a) => a.chain !== "polygon") });
        assert.equal(p.executeValueWei, main.executeValueWei);
        assert.equal(base.l1Data, main.messages[2].l1Data);
    });

    it("uses the given fee assumptions", function () {
        const p = buildProposal({ ...mixed, fees: { arbitrumMaxFeePerGasGwei: "2", assumedL1BaseFeeGwei: "10" } });
        const l2 = p.messages[1].l2;
        assert.equal(l2.maxFeePerGas, parseGwei("2"));
        assert.equal(l2.maxSubmissionCost, arbitrumSubmissionCost(36, parseGwei("10")));
    });

    // Z19: the mainnet timelock is the new DAO's, from the launch file; the old one owns nothing of v2.
    const noPolygon: ProposalInput = { ...mixed, polygonReceiver: undefined, actions: mixed.actions.filter((a) => a.chain !== "polygon") };

    it("mainnet: the launch values' timelock sends, owns the Ethereum call and gets every Arbitrum refund", function () {
        const other = getAddress("0x00000000000000000000000000000000000b0b00");
        const p = buildWith(noPolygon, { timelock: other });
        const [arb, eth, base] = p.messages;
        assert.equal(eth.l2.sender, other);
        assert.equal(arb.l2.sender, l1ToL2Alias(other));
        assert.equal(base.l2.sender, l1ToL2Alias(other));
        const { args } = decodeFunctionData({ abi: INBOX_ABI, data: arb.l1Data });
        assert.deepEqual([args[3], args[4]], [l1ToL2Alias(other), l1ToL2Alias(other)]);
        assert.notEqual(l1ToL2Alias(other), l1ToL2Alias(OLD_TIMELOCK));
        // The bridges and the L2 calls are the same whoever the timelock is.
        const q = buildProposal(noPolygon);
        assert.deepEqual(p.governor.targets, q.governor.targets);
        assert.equal(base.l1Data, q.messages[2].l1Data);
        // Giving it explicitly is fine when it matches.
        assert.equal(buildWith({ ...noPolygon, timelock: other }, { timelock: other }).messages[1].l2.sender, other);
    });

    it("mainnet: refuses while the launch file has no timelock; sepolia never needs one", function () {
        assert.throws(() => buildWith(noPolygon, { timelock: null }), /mainnet timelock not known yet.*mainnet-launch\.json/);
        assert.throws(() => buildWith({ ...noPolygon, timelock: TIMELOCK }, { timelock: null }), /mainnet timelock not known yet/);
        const p = buildWith({ ...noPolygon, network: "sepolia", timelock: RECEIVER }, { timelock: null });
        assert.equal(p.messages[1].l2.sender, getAddress(RECEIVER));
    });

    it("by default reads deploy/v2/mainnet-launch.json, the same timelock as the MAINNET deploy profile", function () {
        if (MAINNET.missing?.includes("timelock")) {
            assert.throws(() => buildWith(noPolygon), /mainnet timelock not known yet/);
        } else {
            assert.equal(buildWith(noPolygon).messages[1].l2.sender, MAINNET.timelock);
            assert.equal(buildWith(noPolygon).messages[0].l2.sender, MAINNET.timelockAlias);
        }
    });

    const refuse = (name: string, input: unknown, pattern: RegExp) =>
        it(`refuses ${name}`, function () {
            assert.throws(() => buildProposal(input as ProposalInput), pattern);
        });
    const one = (action: object, extra: object = {}) => ({ title: "t", actions: [action], ...extra });
    const sat = { target: FACTORY, signature: "setSellerAcceptTime(uint256)", args: ["1"] };

    refuse("an empty title", { title: " ", actions: [{ chain: "base", ...sat }] }, /title/);
    refuse("no actions", { title: "t", actions: [] }, /no actions/);
    refuse("an unknown chain", one({ chain: "bnb", ...sat }), /unknown chain/);
    refuse("a zero target", one({ chain: "base", ...sat, target: zeroAddress }), /zero address/);
    refuse("a bad target", one({ chain: "base", ...sat, target: "0x1234" }), /not an address/);
    refuse("a zero address argument", one({ chain: "arbitrum", target: FEE_MANAGER, signature: "transferOwnership(address)", args: [zeroAddress] }), /zero address/);
    refuse(
        "a zero address deep in a tuple array",
        one({ chain: "ethereum", target: FACTORY, signature: "f((address a, uint256 b)[])", args: [[{ a: FACTORY, b: 1 }, { a: zeroAddress, b: 2 }]] }),
        /arg 0\[1\]\.a: the zero address/,
    );
    refuse("a wrong argument count", one({ chain: "base", ...sat, args: [] }), /takes 1 args/);
    refuse("a bad signature", one({ chain: "base", ...sat, signature: "set(" }), /bad signature/);
    refuse("an unsafe JS number", one({ chain: "base", ...sat, args: [2 ** 60] }), /safe integer/);
    refuse("data together with a signature", one({ chain: "base", ...sat, data: "0x12345678" }), /either data/);
    refuse("data without a selector", one({ chain: "base", target: FACTORY, data: "0x12" }), /selector/);
    refuse("Polygon actions without a receiver", one({ chain: "polygon", ...sat }), /polygonReceiver/);
    refuse("a zero Polygon receiver", one({ chain: "polygon", ...sat }, { polygonReceiver: zeroAddress }), /polygonReceiver: the zero address/);
    refuse("a gas limit on Polygon", one({ chain: "polygon", ...sat, gasLimit: 100000 }, { polygonReceiver: RECEIVER }), /fixed on Polygon/);
    refuse("a Base gas limit below the portal's minimum", one({ chain: "base", ...sat, gasLimit: 21000 }), /minimum/);
    refuse("another timelock on mainnet", one({ chain: "base", ...sat }, { timelock: RECEIVER }), /always the Zenland DAO timelock of the launch file/);
    refuse("the old DAO's timelock on mainnet (Z19)", one({ chain: "base", ...sat }, { timelock: OLD_TIMELOCK }), /always the Zenland DAO timelock of the launch file/);
    refuse("the sepolia network without a timelock", one({ chain: "base", ...sat }, { network: "sepolia" }), /timelock \(required on sepolia\)/);
    refuse("Polygon on sepolia", one({ chain: "polygon", ...sat }, { network: "sepolia", timelock: RECEIVER, polygonReceiver: RECEIVER }), /no Polygon bridge on sepolia/);
    refuse("an unknown network", one({ chain: "base", ...sat }, { network: "goerli", timelock: RECEIVER }), /unknown network/);
    refuse("zero fees", one({ chain: "arbitrum", ...sat }, { fees: { arbitrumMaxFeePerGasGwei: "0" } }), /above zero/);

    // Ownership mistakes that would lose a chain's contracts for good (spec §15.4).
    const owner = (chain: string, args: unknown[], signature = "transferOwnership(address)") =>
        one({ chain, target: FACTORY, signature, args }, { polygonReceiver: RECEIVER });
    for (const chain of ["ethereum", "arbitrum", "base", "polygon"]) {
        refuse(`renounceOwnership() on ${chain}`, owner(chain, [], "renounceOwnership()"), /renounceOwnership\(\) would leave/);
    }
    for (const chain of ["arbitrum", "base", "polygon"]) {
        refuse(`the L1 timelock as an argument on ${chain}`, owner(chain, [TIMELOCK]), /has no owner on/);
    }
    refuse("the alias as an argument on Ethereum", owner("ethereum", [TIMELOCK_ALIAS]), /only exists on Arbitrum and Base/);
    refuse("the alias as an argument on Polygon", owner("polygon", [TIMELOCK_ALIAS]), /only exists on Arbitrum and Base/);
    refuse(
        "the L1 timelock in raw calldata",
        one({ chain: "arbitrum", target: FACTORY, data: `0xf2fde38b000000000000000000000000${TIMELOCK.slice(2).toLowerCase()}` }),
        /has no owner on arbitrum/,
    );
    refuse("renounceOwnership() as raw calldata", one({ chain: "base", target: FEE_MANAGER, data: "0x715018a6" }), /would leave/);
    refuse(
        "the sepolia timelock on an L2 in a rehearsal",
        one({ chain: "base", target: FACTORY, signature: "transferOwnership(address)", args: [RECEIVER] }, { network: "sepolia", timelock: RECEIVER }),
        /has no owner on base/,
    );

    // Calls nested in a bytes argument sit 4 bytes off every outer word (audit A-14): searched at every byte offset.
    const transferTo = (to: string) => encodeFunctionData({ abi: [parseAbiItem("function transferOwnership(address)")], args: [to as Hex] });
    const NEW_IMPL = "0x0000000000000000000000000000000000001a01";
    refuse(
        "transferOwnership(L1 timelock) nested in upgradeToAndCall on Arbitrum",
        one({ chain: "arbitrum", target: FACTORY, signature: "upgradeToAndCall(address,bytes)", args: [NEW_IMPL, transferTo(TIMELOCK)] }),
        /has no owner on arbitrum/,
    );
    refuse(
        "transferOwnership(alias) nested in upgradeToAndCall on Ethereum",
        one({ chain: "ethereum", target: FACTORY, signature: "upgradeToAndCall(address,bytes)", args: [NEW_IMPL, transferTo(TIMELOCK_ALIAS)] }),
        /only exists on Arbitrum and Base/,
    );
    refuse(
        "renounceOwnership() nested in a Polygon call to the receiver's executeBatch",
        owner("polygon", [encodeAbiParameters(FX_CALLS_PARAM, [[{ target: FEE_MANAGER, data: "0x715018a6" }]])], "executeBatch(bytes)"),
        /renounceOwnership\(\) would leave/,
    );
    refuse("the Polygon receiver as an argument on Base", owner("base", [RECEIVER]), /only exists on Polygon/);
    refuse("the Polygon receiver as an argument on Ethereum", owner("ethereum", [RECEIVER]), /only exists on Polygon/);
    it("still builds an ordinary upgradeToAndCall with a nested call", function () {
        const migrate = encodeFunctionData({ abi: [parseAbiItem("function migrateToV2(address)")], args: ["0x8433e303000000000000000000000000000003be"] });
        buildProposal(one({ chain: "arbitrum", target: FACTORY, signature: "upgradeToAndCall(address,bytes)", args: [NEW_IMPL, migrate] }));
    });

    // OptimismPortal refuses a deposit above 20 M gas on Base, which would revert the whole execute (audit A-15).
    refuse("a Base gas limit above the portal's 20 M maximum", one({ chain: "base", ...sat, gasLimit: 20_000_001 }), /out of range/);
    it("still builds a Base action at exactly 20 M gas, and Arbitrum up to 30 M", function () {
        buildProposal(one({ chain: "base", ...sat, gasLimit: 20_000_000 }));
        buildProposal(one({ chain: "arbitrum", ...sat, gasLimit: 30_000_000 }));
    });

    // OptimismPortal meters gas per L1 block, and execute sends every Base deposit in one block (audit A-21).
    const baseSat = (gasLimit: number) => ({ chain: "base", ...sat, gasLimit });
    refuse("Base actions above 20 M gas together", { title: "t", actions: [baseSat(15_000_000), baseSat(15_000_000)] }, /whole proposal .* above 20000000/);
    refuse("a third Base action that tips the total over 20 M", { title: "t", actions: [baseSat(10_000_000), baseSat(9_000_000), baseSat(1_000_001)] }, /whole proposal/);
    it("still builds Base actions that add up to exactly 20 M, and says a portal revert can be retried", function () {
        const p = buildProposal({ title: "t", actions: [baseSat(10_000_000), baseSat(10_000_000), { chain: "arbitrum", ...sat, gasLimit: 30_000_000 }] });
        assert.equal(p.messages.length, 3);
        assert.match(p.messages[0].check, /stays queued: run execute again with about 1\.5 × the wallet's gas estimate/);
        assert.match(p.messages[0].check, /in a later block if other deposits/);
    });

    // A ticket, deposit or Fx message built by hand skips the per-chain owner checks (audit A-20).
    const ownerToTimelock = encodeFunctionData({ abi: [parseAbiItem("function transferOwnership(address)")], args: [TIMELOCK] });
    const bridgeCalls = [
        [
            "an Arbitrum Inbox ticket",
            BRIDGE.arbitrumInbox,
            encodeFunctionData({ abi: INBOX_ABI, functionName: "createRetryableTicket", args: [FACTORY, 0n, 10n ** 15n, FACTORY, FACTORY, 300_000n, parseGwei("5"), ownerToTimelock] }),
        ],
        [
            "a Base OptimismPortal deposit",
            BRIDGE.baseOptimismPortal,
            encodeFunctionData({ abi: PORTAL_ABI, functionName: "depositTransaction", args: [FACTORY, 0n, 300_000n, false, ownerToTimelock] }),
        ],
        ["a Polygon FxRoot message", BRIDGE.polygonFxRoot, encodeFunctionData({ abi: FX_ROOT_ABI, functionName: "sendMessageToChild", args: [RECEIVER, ownerToTimelock] })],
        ["Polygon's StateSender", BRIDGE.polygonStateSender, ownerToTimelock],
        ["Arbitrum's Bridge", BRIDGE.arbitrumBridge, ownerToTimelock],
        ["the Sepolia Inbox", SEPOLIA_BRIDGE.arbitrumInbox, ownerToTimelock],
        ["the Base Sepolia portal (lower case)", SEPOLIA_BRIDGE.baseOptimismPortal.toLowerCase(), ownerToTimelock],
    ] as const;
    for (const [name, target, data] of bridgeCalls) {
        refuse(`an Ethereum action to ${name}`, one({ chain: "ethereum", target, data }), /is a bridge/);
    }
    refuse("an Ethereum action to a bridge on sepolia too", one({ chain: "ethereum", target: SEPOLIA_BRIDGE.arbitrumInbox, data: ownerToTimelock }, { network: "sepolia", timelock: RECEIVER }), /is a bridge/);

    // A failed Arbitrum ticket can be kept alive by anyone (audit A-13): the check line says what to do at once.
    it("tells the operator to redeem or cancel a ticket that didn't redeem itself", function () {
        const check = buildProposal(one({ chain: "arbitrum", ...sat })).messages[0].check;
        assert.match(check, /keepalive/);
        assert.match(check, /redeem it if it is still wanted/);
        assert.match(check, /ArbRetryableTx\.cancel\(ticketId\)/);
        const polygon = buildProposal(one({ chain: "polygon", ...sat }, { polygonReceiver: RECEIVER })).messages[0].check;
        assert.match(polygon, /only until a newer DAO message runs/);
    });

    it("still builds the right owner hand-over on each chain", function () {
        const p = buildProposal({
            title: "owners",
            polygonReceiver: RECEIVER,
            actions: [
                { chain: "ethereum", target: FACTORY, signature: "transferOwnership(address)", args: [TIMELOCK] },
                { chain: "arbitrum", target: FACTORY, signature: "transferOwnership(address)", args: [TIMELOCK_ALIAS] },
                { chain: "base", target: FEE_MANAGER, signature: "transferOwnership(address)", args: [TIMELOCK_ALIAS] },
                { chain: "polygon", target: FACTORY, signature: "transferOwnership(address)", args: [RECEIVER] },
            ],
        });
        assert.equal(p.messages.length, 4);
    });

    it("FxGovernanceReceiver runs the builder's Polygon batch (local EVM)", async function () {
        const { viem } = await hre.network.connect();
        const [fxChild] = await viem.getWalletClients();
        const receiver = await viem.deployContract("FxGovernanceReceiver", [fxChild.account.address, TIMELOCK]);
        const feeManager = await viem.deployContract("FeeManager", [receiver.address, fxChild.account.address]);
        const p = buildProposal({
            title: "t",
            polygonReceiver: receiver.address,
            actions: [
                { chain: "polygon", target: feeManager.address, signature: "setTreasury(address)", args: ["0x000000000000000000000000000000000000dEaD"] },
                { chain: "polygon", target: feeManager.address, signature: "transferOwnership(address)", args: ["0x000000000000000000000000000000000000bEEF"] },
            ],
        });
        const { args } = decodeFunctionData({ abi: FX_ROOT_ABI, data: p.messages[0].l1Data });
        await receiver.write.processMessageFromRoot([1n, TIMELOCK, args[1] as Hex], { account: fxChild.account });
        assert.equal(await feeManager.read.treasury(), getAddress("0x000000000000000000000000000000000000dEaD"));
        assert.equal(await feeManager.read.owner(), getAddress("0x000000000000000000000000000000000000bEEF"));
        const [, failedAt] = await receiver.read.failed([1n]);
        assert.equal(failedAt, 0n);
    });
});
