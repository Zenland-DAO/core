/**
 * @fileoverview Turns "call X on chain Y" into the calls the DAO timelock on Ethereum makes (docs/v2-spec.md §15.4).
 *
 * Pure functions, no network. The mainnet timelock is the new Zenland DAO's (Z19, made with DAOLand), read from
 * deploy/v2/mainnet-launch.json (or ZENLAND_LAUNCH_FILE) when the caller doesn't pass the launch values; while it is
 * still null there, every mainnet proposal is refused. Used by build-proposal.ts (the command) and by the tests
 * (test/typescript/v2/CrossChainGovernance.test.ts, and the fork test that executes a built proposal through the real
 * timelock and replays the bridge messages on Arbitrum, Base and Polygon forks).
 *
 * How each chain is reached (§15.1, §15.2):
 *   ethereum → the timelock calls the target itself.
 *   arbitrum → Inbox.createRetryableTicket; arrives from alias(timelock). One call per ticket. Costs ETH (value).
 *   base     → OptimismPortal.depositTransaction; arrives from alias(timelock). One call per deposit. Value 0.
 *   polygon  → FxRoot.sendMessageToChild(receiver, abi.encode(Call[])); all Polygon actions of a proposal are one
 *              atomic batch run by FxGovernanceReceiver. Value 0.
 */

import {
    encodeAbiParameters,
    encodeFunctionData,
    getAddress,
    isAddress,
    isHex,
    keccak256,
    parseAbiItem,
    parseGwei,
    size,
    toBytes,
    zeroAddress,
    type AbiFunction,
    type AbiParameter,
    type Address,
    type Hex,
} from "viem";
import { readLaunch, type MainnetLaunch } from "../v2/launch.ts";

export type Chain = "ethereum" | "arbitrum" | "base" | "polygon";
export const CHAINS: readonly Chain[] = ["ethereum", "arbitrum", "base", "polygon"];

/** Bridge contracts on Ethereum mainnet and Polygon (read on-chain 2026-12-15, MULTICHAIN_RESEARCH §1.3). */
export const BRIDGE = {
    arbitrumInbox: "0x4Dbd4fc535Ac27206064B68FfCf827b0A60BAB3f",
    arbitrumBridge: "0x8315177aB297bA92A06054cE80a67Ed4DBd7ed3a",
    baseOptimismPortal: "0x49048044D57e1C92A77f79988d21Fa8fAF74E97e",
    polygonFxRoot: "0xfe5e5D361b2ad62c541bAb87C45a0B9B018389a2",
    polygonStateSender: "0x28e4F3a7f651294B9564800b2D01f35189A5bFbE",
    polygonFxChild: "0x8397259c983751DAf40400790063935a11afa28a",
} as const satisfies Record<string, Address>;

/**
 * The same bridges' contracts on Sepolia, for the testnet rehearsal only (v2-plan step 8): Arbitrum Sepolia's Inbox and
 * Base Sepolia's OptimismPortal (read on Sepolia 2026-12-16: `Inbox.bridge()` = 0x38f9…33a9, portal `version()` 6.0.0).
 * No Polygon (Amoy) entry: the rehearsal covers Arbitrum and Base only.
 */
export const SEPOLIA_BRIDGE = {
    arbitrumInbox: "0xaAe29B0366299461418F5324a79Afc425BE5ae21",
    arbitrumBridge: "0x38f918D0E9F1b721EDaA41302E399fa1B79333a9",
    baseOptimismPortal: "0x49f53e41452C74589E85cA1677426Ba426459e85",
} as const satisfies Record<string, Address>;

export type Network = "mainnet" | "sepolia";

/** Arbitrum and OP Stack add this to an L1 contract's address when it sends a message to L2. */
export const ALIAS_OFFSET = 0x1111000000000000000000000000000000001111n;

export function l1ToL2Alias(l1: Address): Address {
    const a = (BigInt(getAddress(l1)) + ALIAS_OFFSET) % 2n ** 160n;
    return getAddress(`0x${a.toString(16).padStart(40, "0")}`);
}

/**
 * Defaults (§15.4). Arbitrum's gas price floor is 0.01 gwei; L1 base fee was 0.6 gwei on 2026-12-15. maxFeePerGas is
 * 500× the floor so a ticket redeems itself unless Arbitrum's gas price spikes that far (audit A-13: a ticket that
 * didn't can be kept alive by anyone and redeemed later); the excess is refunded to the alias.
 */
export const DEFAULTS = {
    arbitrumGasLimit: 300_000n,
    arbitrumMaxFeePerGasGwei: "5",
    assumedL1BaseFeeGwei: "100",
    baseGasLimit: 300_000n,
} as const;

/**
 * Highest L2 gas per message. Base: OptimismPortal refuses a deposit above SystemConfig.resourceConfig()
 * .maxResourceLimit, 20,000,000 on Base (read 2026-12-16; re-read before a big Base action), and a refused deposit
 * reverts the whole `execute` (audit A-15). Arbitrum: its 32 M block gas limit, with margin.
 */
export const MAX_GAS_LIMIT = { arbitrum: 30_000_000n, base: 20_000_000n } as const;

/**
 * Highest Base gas of all Base actions of one proposal together. OptimismPortal meters deposits per L1 block (every
 * deposit bought in that block counts against the same 20 M), and `execute` sends them all in one block, so the cap is
 * on the sum, not only per action (audit A-21).
 */
export const MAX_BASE_GAS_PER_PROPOSAL = 20_000_000n;

/** ArbOS precompile that holds retryable tickets (keepalive, redeem, cancel). */
export const ARB_RETRYABLE_TX: Address = "0x000000000000000000000000000000000000006E";

export interface Action {
    chain: Chain;
    target: string;
    /** e.g. "setSellerAcceptTime(uint256)"; with `args`. Or give raw `data` instead. */
    signature?: string;
    args?: unknown[];
    data?: string;
    /** L2 gas for Arbitrum/Base (ignored on Ethereum and Polygon). */
    gasLimit?: number | string;
}

export interface ProposalInput {
    /** "mainnet" (default): the new Zenland DAO's timelock (launch file) and the real bridges. "sepolia": a rehearsal. */
    network?: Network;
    /** Required with network "sepolia" (the rehearsal's timelock). On mainnet optional, and then it must be the launch file's. */
    timelock?: string;
    title: string;
    summary?: string;
    actions: Action[];
    /** FxGovernanceReceiver on Polygon; required when any action is on Polygon. */
    polygonReceiver?: string;
    fees?: { arbitrumMaxFeePerGasGwei?: string; assumedL1BaseFeeGwei?: string };
}

export interface L2Call {
    target: Address;
    data: Hex;
    /** Human form, for the description. */
    text: string;
}

export interface Message {
    chain: Chain;
    l1Target: Address;
    l1Data: Hex;
    valueWei: bigint;
    l2: {
        sender: Address;
        calls: L2Call[];
        gasLimit?: bigint;
        maxFeePerGas?: bigint;
        maxSubmissionCost?: bigint;
    };
    check: string;
}

export interface Proposal {
    governor: { targets: Address[]; values: bigint[]; calldatas: Hex[]; description: string };
    descriptionHash: Hex;
    executeValueWei: bigint;
    messages: Message[];
}

const INBOX_ABI = [
    parseAbiItem(
        "function createRetryableTicket(address to, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address callValueRefundAddress, uint256 gasLimit, uint256 maxFeePerGas, bytes data) payable returns (uint256)",
    ),
] as const;
const PORTAL_ABI = [
    parseAbiItem("function depositTransaction(address _to, uint256 _value, uint64 _gasLimit, bool _isCreation, bytes _data) payable"),
] as const;
const FX_ROOT_ABI = [parseAbiItem("function sendMessageToChild(address _receiver, bytes _data)")] as const;
/** FxGovernanceReceiver's message: abi.encode(Call[]), Call = (address target, bytes data). */
export const FX_CALLS_PARAM = [
    { type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "data", type: "bytes" }] },
] as const;

/** Arbitrum's retryable submission fee: (1400 + 6 × data bytes) × L1 base fee (Inbox.calculateRetryableSubmissionFee). */
export function arbitrumSubmissionCost(dataBytes: number, l1BaseFeeWei: bigint): bigint {
    return (1400n + 6n * BigInt(dataBytes)) * l1BaseFeeWei;
}

/** OptimismPortal's minimum deposit gas: 21 000 + 40 per calldata byte (minimumGasLimit). */
export function baseMinimumGasLimit(dataBytes: number): bigint {
    return 21_000n + 40n * BigInt(dataBytes);
}

function fail(msg: string): never {
    throw new Error(msg);
}

function checkedAddress(value: unknown, what: string): Address {
    if (typeof value !== "string" || !isAddress(value, { strict: false })) fail(`${what}: not an address: ${String(value)}`);
    const a = getAddress(value);
    if (a === zeroAddress) fail(`${what}: the zero address`);
    return a;
}

/** JSON value → viem argument for one ABI parameter. Every address, however deep, must be non-zero. */
function toArg(param: AbiParameter, value: unknown, where: string): unknown {
    const t = param.type;
    const array = t.match(/^(.*)\[(\d*)\]$/);
    if (array) {
        if (!Array.isArray(value)) fail(`${where}: expected an array for ${t}`);
        if (array[2] !== "" && value.length !== Number(array[2])) fail(`${where}: expected ${array[2]} items for ${t}`);
        const inner = { ...param, type: array[1] } as AbiParameter;
        return value.map((v, i) => toArg(inner, v, `${where}[${i}]`));
    }
    if (t === "tuple") {
        const comps = (param as { components: readonly AbiParameter[] }).components;
        if (Array.isArray(value)) return comps.map((c, i) => toArg(c, value[i], `${where}.${c.name ?? i}`));
        if (value && typeof value === "object") {
            return Object.fromEntries(comps.map((c) => [c.name, toArg(c, (value as Record<string, unknown>)[c.name!], `${where}.${c.name}`)]));
        }
        fail(`${where}: expected a tuple`);
    }
    if (t === "address") return checkedAddress(value, where);
    if (t.startsWith("uint") || t.startsWith("int")) {
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") fail(`${where}: expected a number for ${t}`);
        if (typeof value === "number" && !Number.isSafeInteger(value)) fail(`${where}: ${value} is not a safe integer; write it as a string`);
        return BigInt(value);
    }
    if (t === "bool") {
        if (typeof value !== "boolean") fail(`${where}: expected true/false`);
        return value;
    }
    if (t === "string") {
        if (typeof value !== "string") fail(`${where}: expected a string`);
        return value;
    }
    if (t.startsWith("bytes")) {
        if (typeof value !== "string" || !isHex(value)) fail(`${where}: expected 0x hex for ${t}`);
        return value;
    }
    fail(`${where}: unsupported type ${t}`);
}

/** The calldata of one action, and a one-line human form of it. */
export function encodeAction(a: Action, index: number): L2Call {
    const where = `action ${index} (${a.chain})`;
    const target = checkedAddress(a.target, `${where} target`);
    if (a.data !== undefined) {
        if (a.signature !== undefined || a.args !== undefined) fail(`${where}: give either data or signature + args`);
        if (!isHex(a.data) || size(a.data) < 4) fail(`${where}: data must be 0x calldata with a selector`);
        return { target, data: a.data, text: `${target}: raw calldata ${a.data}` };
    }
    if (!a.signature) fail(`${where}: missing signature (or data)`);
    let fn: AbiFunction;
    try {
        fn = parseAbiItem(`function ${a.signature}`) as AbiFunction;
    } catch (e) {
        fail(`${where}: bad signature "${a.signature}": ${(e as Error).message.split("\n")[0]}`);
    }
    const raw = a.args ?? [];
    if (raw.length !== fn.inputs.length) fail(`${where}: ${a.signature} takes ${fn.inputs.length} args, got ${raw.length}`);
    const args = fn.inputs.map((p, i) => toArg(p, raw[i], `${where} arg ${i}`));
    const data = encodeFunctionData({ abi: [fn], functionName: fn.name, args });
    return { target, data, text: `${target}.${fn.name}(${raw.map((v) => JSON.stringify(v)).join(", ")})` };
}

const RENOUNCE_OWNERSHIP = "715018a6"; // renounceOwnership()

/**
 * Whether `needle` (hex, no 0x) appears in the calldata at any whole-byte offset. Not word by word: a call nested in a
 * `bytes` argument (`upgradeToAndCall(impl, data)`, a batch) starts 4 bytes into a word, so its arguments sit 4 bytes
 * off every outer word (audit A-14). A false hit needs 4+ random bytes to match: a refusal, never a wrong build.
 */
function containsBytes(data: Hex, needle: string): boolean {
    const hay = data.slice(2).toLowerCase();
    const n = needle.toLowerCase();
    for (let i = hay.indexOf(n); i !== -1; i = hay.indexOf(n, i + 1)) {
        if (i % 2 === 0) return true;
    }
    return false;
}

/**
 * Ownership mistakes that lose a chain's contracts for good (audit A-9, spec §15.4). Owners: Ethereum = the timelock,
 * Arbitrum and Base = its alias, Polygon = FxGovernanceReceiver. So:
 * - renounceOwnership() is refused on every chain (the factory refuses it too; FeeManager doesn't);
 * - on Arbitrum, Base and Polygon no argument may be the L1 timelock's address (nobody we know controls it there);
 * - on Ethereum and Polygon no argument may be the alias (it only exists as a sender on Arbitrum and Base);
 * - outside Polygon no argument may be the FxGovernanceReceiver (it only exists on Polygon), when it is given.
 * Searched in the whole calldata at every byte offset, raw `data` and calls nested in arguments included (A-14).
 */
function checkOwnershipMistakes(
    chain: Chain,
    data: Hex,
    timelock: Address,
    alias: Address,
    receiver: Address | undefined,
    where: string,
): void {
    if (containsBytes(data, RENOUNCE_OWNERSHIP)) {
        fail(`${where}: renounceOwnership() would leave the contract with no owner for good`);
    }
    const has = (a: Address) => containsBytes(data, a.slice(2));
    if (chain !== "ethereum" && has(timelock)) {
        fail(`${where}: the L1 timelock ${timelock} has no owner on ${chain}; use ${chain === "polygon" ? "the FxGovernanceReceiver" : `its alias ${alias}`}`);
    }
    if ((chain === "ethereum" || chain === "polygon") && has(alias)) {
        fail(`${where}: ${alias} is the timelock's alias, which only exists on Arbitrum and Base`);
    }
    if (receiver && chain !== "polygon" && has(receiver)) {
        fail(`${where}: ${receiver} is the FxGovernanceReceiver, which only exists on Polygon`);
    }
}

/**
 * Every bridge contract the builder knows, on mainnet and Sepolia. An Ethereum action may not call one: a hand-built
 * ticket, deposit or Fx message runs on the L2 unchecked by the per-chain guards above (audit A-20). Cross-chain calls
 * go through `chain: arbitrum | base | polygon`, which the builder wraps and checks.
 */
const BRIDGE_ADDRESSES: ReadonlySet<Address> = new Set(
    [...Object.values(BRIDGE), ...Object.values(SEPOLIA_BRIDGE)].map((a) => getAddress(a)),
);

function gasLimitOf(a: Action, fallback: bigint, max: bigint, where: string): bigint {
    if (a.gasLimit === undefined) return fallback;
    const g = BigInt(a.gasLimit);
    if (g < 21_000n || g > max) fail(`${where}: gasLimit ${g} out of range (21000 … ${max} on ${a.chain})`);
    return g;
}

/**
 * Builds the whole proposal (§15.4). Throws with a plain message on anything it refuses.
 * `launch`: the Z19 launch values; only `timelock` is used, and only on mainnet. Default: the launch file. Tests pass
 * the stand-ins (deploy/v2/mainnet-stand-ins.json) or a real timelock on a fork.
 */
export function buildProposal(input: ProposalInput, launch: Pick<MainnetLaunch, "timelock"> = readLaunch()): Proposal {
    if (!input.title?.trim()) fail("title is empty");
    if (!Array.isArray(input.actions) || input.actions.length === 0) fail("no actions");
    const maxFeePerGas = parseGwei(input.fees?.arbitrumMaxFeePerGasGwei ?? DEFAULTS.arbitrumMaxFeePerGasGwei);
    const l1BaseFee = parseGwei(input.fees?.assumedL1BaseFeeGwei ?? DEFAULTS.assumedL1BaseFeeGwei);
    if (maxFeePerGas === 0n || l1BaseFee === 0n) fail("fees must be above zero");

    const network = input.network ?? "mainnet";
    let timelock: Address;
    let bridge: { arbitrumInbox: Address; baseOptimismPortal: Address; polygonFxRoot?: Address };
    if (network === "mainnet") {
        if (!launch.timelock) fail("mainnet timelock not known yet: fill in the new Zenland DAO's timelock in deploy/v2/mainnet-launch.json (Z19)");
        const launchTimelock = checkedAddress(launch.timelock, "launch timelock");
        if (input.timelock !== undefined && checkedAddress(input.timelock, "timelock") !== launchTimelock) {
            fail(`timelock: on mainnet it is always the Zenland DAO timelock of the launch file, ${launchTimelock}`);
        }
        timelock = launchTimelock;
        bridge = BRIDGE;
    } else if (network === "sepolia") {
        timelock = checkedAddress(input.timelock, "timelock (required on sepolia)");
        bridge = SEPOLIA_BRIDGE;
    } else {
        fail(`unknown network "${String(network)}" (mainnet or sepolia)`);
    }
    const alias = l1ToL2Alias(timelock);
    const receiver = input.polygonReceiver !== undefined ? checkedAddress(input.polygonReceiver, "polygonReceiver") : undefined;

    const messages: Message[] = [];
    let polygon: Message | undefined;
    let baseGas = 0n;

    input.actions.forEach((a, i) => {
        if (!CHAINS.includes(a.chain)) fail(`action ${i}: unknown chain "${a.chain}" (one of ${CHAINS.join(", ")})`);
        const call = encodeAction(a, i);
        const where = `action ${i} (${a.chain})`;
        checkOwnershipMistakes(a.chain, call.data, timelock, alias, receiver, where);

        if (a.chain === "ethereum") {
            if (BRIDGE_ADDRESSES.has(call.target)) {
                fail(`${where}: ${call.target} is a bridge; put the call on its own chain (arbitrum, base or polygon) and the builder sends it`);
            }
            messages.push({
                chain: "ethereum",
                l1Target: call.target,
                l1Data: call.data,
                valueWei: 0n,
                l2: { sender: timelock, calls: [call] },
                check: `on Ethereum, in the execute transaction itself: ${call.text}`,
            });
        } else if (a.chain === "arbitrum") {
            const gasLimit = gasLimitOf(a, DEFAULTS.arbitrumGasLimit, MAX_GAS_LIMIT.arbitrum, where);
            const maxSubmissionCost = arbitrumSubmissionCost(size(call.data), l1BaseFee);
            const valueWei = maxSubmissionCost + gasLimit * maxFeePerGas;
            messages.push({
                chain: "arbitrum",
                l1Target: bridge.arbitrumInbox,
                l1Data: encodeFunctionData({
                    abi: INBOX_ABI,
                    functionName: "createRetryableTicket",
                    args: [call.target, 0n, maxSubmissionCost, alias, alias, gasLimit, maxFeePerGas, call.data],
                }),
                valueWei,
                l2: { sender: alias, calls: [call], gasLimit, maxFeePerGas, maxSubmissionCost },
                check:
                    `on Arbitrum after ~15 min, from ${alias}: ${call.text}. If the ticket didn't redeem itself ` +
                    `(gas price above ${input.fees?.arbitrumMaxFeePerGasGwei ?? DEFAULTS.arbitrumMaxFeePerGasGwei} gwei, or the call reverted), ` +
                    `it does not simply expire: anyone can keep it alive (ArbRetryableTx ${ARB_RETRYABLE_TX} keepalive, 7 days at a time) ` +
                    `and redeem it whenever they like, even after a newer DAO decision. So at once: redeem it if it is still wanted, ` +
                    `otherwise the next proposal cancels it (an Arbitrum action ArbRetryableTx.cancel(ticketId); the ticket id is in ` +
                    `the TicketCreated log on Arbitrum), and nothing touching the same setting is proposed until then.`,
            });
        } else if (a.chain === "base") {
            const gasLimit = gasLimitOf(a, DEFAULTS.baseGasLimit, MAX_GAS_LIMIT.base, where);
            if (gasLimit < baseMinimumGasLimit(size(call.data))) fail(`${where}: gasLimit below OptimismPortal's minimum`);
            baseGas += gasLimit;
            if (baseGas > MAX_BASE_GAS_PER_PROPOSAL) {
                fail(`${where}: Base gas of the whole proposal ${baseGas} is above ${MAX_BASE_GAS_PER_PROPOSAL} (total of all Base actions; the portal meters per L1 block)`);
            }
            messages.push({
                chain: "base",
                l1Target: bridge.baseOptimismPortal,
                l1Data: encodeFunctionData({
                    abi: PORTAL_ABI,
                    functionName: "depositTransaction",
                    args: [call.target, 0n, gasLimit, false, call.data],
                }),
                valueWei: 0n,
                l2: { sender: alias, calls: [call], gasLimit },
                check:
                    `on Base after ~3 min, from ${alias}: ${call.text}. A failed deposit is not replayable: propose again. ` +
                    `If execute itself reverts in OptimismPortal, the proposal stays queued: run execute again with about 1.5 × the wallet's gas ` +
                    `estimate (the portal burns gas for the L2 gas it buys; the plain estimate ran short in T3's rehearsal), in a later block ` +
                    `if other deposits in the same L1 block used up Base's per-block gas.`,
            });
        } else {
            if (!bridge.polygonFxRoot) fail(`${where}: no Polygon bridge on ${network}`);
            if (a.gasLimit !== undefined) fail(`${where}: gasLimit is fixed on Polygon (5 M per message)`);
            if (!polygon) {
                polygon = {
                    chain: "polygon",
                    l1Target: bridge.polygonFxRoot,
                    l1Data: "0x", // filled below, once all Polygon calls are known
                    valueWei: 0n,
                    l2: { sender: checkedAddress(input.polygonReceiver, "polygonReceiver"), calls: [] },
                    check: "",
                };
                messages.push(polygon);
            }
            polygon.l2.calls.push(call);
        }
    });

    if (polygon) {
        const receiver = polygon.l2.sender;
        const batch = encodeAbiParameters(FX_CALLS_PARAM, [polygon.l2.calls.map(({ target, data }) => ({ target, data }))]);
        polygon.l1Data = encodeFunctionData({ abi: FX_ROOT_ABI, functionName: "sendMessageToChild", args: [receiver, batch] });
        polygon.check =
            `on Polygon after ~30 min: FxGovernanceReceiver ${receiver} emits MessageExecuted(stateId) for ` +
            `${polygon.l2.calls.length} call(s), all or none. If it emits MessageFailed, anyone can retry(stateId, data) within 7 days, ` +
            `but only until a newer DAO message runs on Polygon (then it must be proposed again).`;
    }

    // On the Sepolia rehearsal the chains are named as they are (a reader of the test DAO's proposal sees no "ethereum").
    const chainLabel = (c: Chain) => (network === "sepolia" ? { ethereum: "sepolia", arbitrum: "arbitrum sepolia", base: "base sepolia", polygon: "polygon" }[c] : c);
    const lines = messages.flatMap((m) => m.l2.calls.map((c) => `- ${chainLabel(m.chain)}: ${c.text}`));
    const description =
        `# ${input.title.trim()}\n\n` +
        (input.summary?.trim() ? `${input.summary.trim()}\n\n` : "") +
        `## Calls\n\n${lines.join("\n")}\n`;

    return {
        governor: {
            targets: messages.map((m) => m.l1Target),
            values: messages.map((m) => m.valueWei),
            calldatas: messages.map((m) => m.l1Data),
            description,
        },
        descriptionHash: keccak256(toBytes(description)),
        executeValueWei: messages.reduce((s, m) => s + m.valueWei, 0n),
        messages,
    };
}

/** JSON-safe form (bigints as decimal strings) for the command's output. */
export function proposalToJson(p: Proposal): string {
    return JSON.stringify(p, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}
