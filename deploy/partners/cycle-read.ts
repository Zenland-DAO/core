/**
 * @fileoverview What one cycle reads from the chains (docs/partners-spec.md §4, §5.3 step 1): read-only, no key.
 *
 * Per chain, between the input's pinned blocks:
 * - every `EscrowCreatedV2` of the factory from its first block to windowTo (an order paid now may be old);
 * - in the window: the factory's `ProtocolFeePaid` (offers), and the escrows' `FeesPaid`, `SellerAssigned` and
 *   `Refunded` (orders);
 * - the creation transaction of every deal whose fee falls in the window or that was created in the window, and its
 *   receipt when it went to an EntryPoint (the decoder needs its UserOperationEvents);
 * - reinstated deals are read whole, wherever their fee falls.
 * On the codes chain: every `CodeRegistered` and `PayoutSet` up to codes.block.
 * After counting: PartnerPayouts' root, cycle, balance and each leaf's `claimed` at stateBlock, and the treasury's
 * balance there.
 *
 * Which deal is "in the window" and what its fee is (rules, each tested in PartnerCycle tests):
 * - offer: fee = the last `ProtocolFeePaid` of the creation transaction before its `EscrowCreatedV2` (and after the
 *   transaction's previous `EscrowCreatedV2`, if any) with payer = the buyer and the deal's token; fee block = the
 *   creation block. None = no fee, and always none when the event's `protocolFee` is 0 (`offerFeeLog`).
 * - order: fee = `FeesPaid.protocolFee` of the escrow, at its block, if that block is ≤ windowTo. Without it: refunded
 *   if a `Refunded` came by windowTo, else still waiting.
 * - Seller: `EscrowCreatedV2.seller`, or the `SellerAssigned` seller of an open order (0 while none is assigned).
 */

import { isAddressEqual, zeroAddress, type AbiEvent, type Address, type Hex, type PublicClient } from "viem";
import { CODES_ABI, ERC20_ABI, ESCROW_EVENTS_ABI, FACTORY_EVENTS_ABI, PAYOUTS_ABI, ROLE_OFFER, ROLE_ORDER } from "./abis.ts";
import type { ChainInput, ChainKey, CycleInput } from "./cycle-input.ts";
import { isEntryPoint, partnerCodeOfDeal, type PartnerCodeResult } from "./decode.ts";
import type { PartnerRegistry } from "./suffix.ts";

export type Clients = Partial<Record<ChainKey, PublicClient>>;

export interface FeeFact {
    amount: bigint;
    block: number;
    at: number;
}

export interface DealFact {
    chain: ChainKey;
    escrow: Address;
    txHash: Hex;
    createdBlock: number;
    createdAt: number;
    role: "offer" | "order";
    buyer: Address;
    /** The seller at windowTo (an open order's assigned seller; zero while none). */
    seller: Address;
    token: Address;
    amount: bigint;
    /** The protocol fee the event says the deal pays (offers: paid at creation; orders: held until the seller commits). */
    termsProtocolFee: bigint;
    /** The fee that reached the treasury by windowTo; null = none (see `feeState`). */
    fee: FeeFact | null;
    /** paid; waiting (an order whose seller hasn't committed by windowTo); refunded (an order refunded by windowTo); none (an offer with no fee). */
    feeState: "paid" | "waiting" | "refunded" | "none";
    code: PartnerCodeResult;
    /** True when read because the input reinstates it. */
    reinstated: boolean;
}

export interface CodeFact {
    code: string;
    owner: Address;
    registeredAt: number;
    /** Every payout address it had up to codes.block, in order (the first is the owner). */
    payouts: Address[];
    /** The payout address at codes.block. */
    payout: Address;
}

export interface ChainFacts {
    deals: DealFact[];
}

export interface CycleFacts {
    chains: Partial<Record<ChainKey, ChainFacts>>;
    codes: Map<string, CodeFact>;
}

// ─────────────────────────────── logs ───────────────────────────────

/** Logs in [from, to] in chunks; a chunk the RPC refuses is halved (public RPCs cap the range or the result size). */
export async function getLogsChunked(
    client: PublicClient,
    args: { address?: Address | Address[]; events: readonly AbiEvent[]; fromBlock: number; toBlock: number; args?: Record<string, unknown> },
): Promise<Awaited<ReturnType<PublicClient["getLogs"]>>> {
    const out: Awaited<ReturnType<PublicClient["getLogs"]>> = [];
    let chunk = Number(process.env.PARTNERS_LOG_RANGE ?? 50_000);
    for (let from = args.fromBlock; from <= args.toBlock; ) {
        const to = Math.min(args.toBlock, from + chunk - 1);
        try {
            const logs = await client.getLogs({
                address: args.address,
                events: args.events,
                args: args.args,
                fromBlock: BigInt(from),
                toBlock: BigInt(to),
                strict: true,
            } as never);
            out.push(...(logs as typeof out));
            from = to + 1;
        } catch (e) {
            if (chunk <= 100) throw e;
            chunk = Math.floor(chunk / 2);
        }
    }
    return out.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex! - b.logIndex! : a.blockNumber! < b.blockNumber! ? -1 : 1));
}

/** Escrow addresses per eth_getLogs request when reading the escrows' own events. */
export const ESCROWS_PER_LOG_READ = 200;

function blockTimes(client: PublicClient): (n: number | bigint) => Promise<number> {
    const cache = new Map<bigint, Promise<number>>();
    return (n) => {
        const b = BigInt(n);
        if (!cache.has(b)) cache.set(b, client.getBlock({ blockNumber: b }).then((x) => Number(x.timestamp)));
        return cache.get(b)!;
    };
}

const ev = (abi: readonly unknown[], name: string) => (abi as AbiEvent[]).find((x) => x.type === "event" && x.name === name)!;

// ─────────────────────────────── codes ───────────────────────────────

export async function readCodes(client: PublicClient, codes: CycleInput["codes"]): Promise<Map<string, CodeFact>> {
    const chainId = await client.getChainId();
    if (chainId !== codes.chainId) throw new Error(`codes chain: the RPC is chain ${chainId}, the input says ${codes.chainId}`);
    const logs = await getLogsChunked(client, {
        address: codes.address,
        events: [ev(CODES_ABI, "CodeRegistered"), ev(CODES_ABI, "PayoutSet")],
        fromBlock: codes.startBlock,
        toBlock: codes.block,
    });
    const time = blockTimes(client);
    const out = new Map<string, CodeFact>();
    for (const log of logs as unknown as { eventName: string; args: { code: string; owner?: Address; payout?: Address }; blockNumber: bigint }[]) {
        const code = log.args.code;
        if (log.eventName === "CodeRegistered") {
            out.set(code, { code, owner: log.args.owner!, registeredAt: await time(log.blockNumber), payouts: [], payout: log.args.owner! });
        } else {
            const c = out.get(code);
            if (!c) throw new Error(`PayoutSet for "${code}" before its CodeRegistered`);
            c.payouts.push(log.args.payout!);
            c.payout = log.args.payout!;
        }
    }
    return out;
}

// ─────────────────────────────── deals ───────────────────────────────

interface Created {
    escrow: Address;
    buyer: Address;
    seller: Address;
    role: Hex;
    finalSalt: Hex;
    token: Address;
    amount: bigint;
    protocolFee: bigint;
    txHash: Hex;
    block: number;
    logIndex: number;
}

/** The deals of one chain that this cycle must look at (fee in the window, or created in it), plus the reinstated ones. */
export async function readChainDeals(
    client: PublicClient,
    key: ChainKey,
    ch: ChainInput,
    registry: PartnerRegistry,
    reinstate: readonly Address[] = [],
): Promise<ChainFacts> {
    const chainId = await client.getChainId();
    if (chainId !== ch.chainId) throw new Error(`${key}: the RPC is chain ${chainId}, the input says ${ch.chainId}`);
    const time = blockTimes(client);

    const factoryLogs = await getLogsChunked(client, {
        address: ch.factory,
        events: [ev(FACTORY_EVENTS_ABI, "EscrowCreatedV2"), ev(FACTORY_EVENTS_ABI, "ProtocolFeePaid")],
        fromBlock: ch.startBlock,
        toBlock: ch.windowTo,
    }) as unknown as { eventName: string; args: Record<string, unknown>; transactionHash: Hex; blockNumber: bigint; logIndex: number }[];

    const created = new Map<string, Created>();
    const protocolFees: { txHash: Hex; logIndex: number; payer: Address; token: Address; amount: bigint }[] = [];
    for (const log of factoryLogs) {
        if (log.eventName === "EscrowCreatedV2") {
            const a = log.args as { escrow: Address; buyer: Address; seller: Address; terms: { role: Hex; finalSalt: Hex; token: Address; amount: bigint; protocolFee: bigint } };
            created.set(a.escrow.toLowerCase(), {
                escrow: a.escrow,
                buyer: a.buyer,
                seller: a.seller,
                role: a.terms.role,
                finalSalt: a.terms.finalSalt,
                token: a.terms.token,
                amount: a.terms.amount,
                protocolFee: a.terms.protocolFee,
                txHash: log.transactionHash,
                block: Number(log.blockNumber),
                logIndex: log.logIndex,
            });
        } else {
            const a = log.args as { payer: Address; token: Address; feeAmount: bigint };
            protocolFees.push({ txHash: log.transactionHash, logIndex: log.logIndex, payer: a.payer, token: a.token, amount: a.feeAmount });
        }
    }

    // Order events: in the window for all escrows, from the start for reinstated ones (their fee may be older).
    const escrowEvents = [ev(ESCROW_EVENTS_ABI, "FeesPaid"), ev(ESCROW_EVENTS_ABI, "SellerAssigned"), ev(ESCROW_EVENTS_ABI, "Refunded")];
    // Read by address (the factory's escrows, 200 per request): public nodes refuse address-less log reads, and only
    // these escrows count anyway.
    const escrows = [...created.values()].map((c) => c.escrow);
    const windowLogs: Awaited<ReturnType<typeof getLogsChunked>> = [];
    for (let i = 0; i < escrows.length; i += ESCROWS_PER_LOG_READ) {
        windowLogs.push(...(await getLogsChunked(client, { address: escrows.slice(i, i + ESCROWS_PER_LOG_READ), events: escrowEvents, fromBlock: ch.windowFrom, toBlock: ch.windowTo })));
    }
    const reinstated = new Set(reinstate.map((a) => a.toLowerCase()));
    const olderLogs = reinstated.size > 0 && ch.windowFrom > ch.startBlock
        ? await getLogsChunked(client, { address: [...reinstate], events: escrowEvents, fromBlock: ch.startBlock, toBlock: ch.windowFrom - 1 })
        : [];
    const orderLogs = new Map<string, { eventName: string; args: Record<string, unknown>; blockNumber: bigint }[]>();
    for (const log of [...olderLogs, ...windowLogs] as unknown as { eventName: string; args: Record<string, unknown>; blockNumber: bigint; address: Address }[]) {
        const k = log.address.toLowerCase();
        if (!created.has(k)) continue; // same event signature from some other contract
        orderLogs.set(k, [...(orderLogs.get(k) ?? []), log]);
    }

    const picked: Created[] = [];
    for (const c of created.values()) {
        const k = c.escrow.toLowerCase();
        const inWindow = c.block >= ch.windowFrom;
        const paidInWindow = (orderLogs.get(k) ?? []).some((l) => l.eventName === "FeesPaid" && Number(l.blockNumber) >= ch.windowFrom);
        if (inWindow || paidInWindow || reinstated.has(k)) picked.push(c);
    }
    for (const a of reinstate) if (!created.has(a.toLowerCase())) throw new Error(`${key}: reinstated ${a} is not a deal of this factory up to windowTo`);

    // Creation transactions (one fetch per transaction; a receipt only for EntryPoint bundles).
    const txs = new Map<string, Promise<{ tx: { from: Address; to: Address | null; input: Hex }; logs: { address: Address; topics: Hex[]; data: Hex }[] }>>();
    const txOf = (hash: Hex) => {
        if (!txs.has(hash)) {
            txs.set(hash, (async () => {
                const t = await client.getTransaction({ hash });
                const tx = { from: t.from, to: t.to ?? null, input: t.input };
                const logs = tx.to && isEntryPoint(tx.to) ? (await client.getTransactionReceipt({ hash })).logs : [];
                return { tx, logs: logs as { address: Address; topics: Hex[]; data: Hex }[] };
            })());
        }
        return txs.get(hash)!;
    };

    const deals: DealFact[] = [];
    for (const c of picked) {
        const k = c.escrow.toLowerCase();
        const isOffer = c.role.toLowerCase() === ROLE_OFFER.toLowerCase();
        if (!isOffer && c.role.toLowerCase() !== ROLE_ORDER.toLowerCase()) throw new Error(`${key}: ${c.escrow} has an unknown role ${c.role}`);
        const logs = orderLogs.get(k) ?? [];
        let seller = c.seller;
        for (const l of logs) if (l.eventName === "SellerAssigned") seller = (l.args as { seller: Address }).seller;
        let fee: FeeFact | null = null;
        let feeState: DealFact["feeState"];
        if (isOffer) {
            const paid = offerFeeLog(c, created.values(), protocolFees);
            if (paid && paid.amount > 0n) {
                fee = { amount: paid.amount, block: c.block, at: await time(c.block) };
                feeState = "paid";
            } else feeState = "none";
        } else {
            const paid = logs.find((l) => l.eventName === "FeesPaid");
            if (paid) {
                const amount = (paid.args as { protocolFee: bigint }).protocolFee;
                fee = amount > 0n ? { amount, block: Number(paid.blockNumber), at: await time(paid.blockNumber) } : null;
                feeState = amount > 0n ? "paid" : "none";
            } else feeState = logs.some((l) => l.eventName === "Refunded") ? "refunded" : "waiting";
        }
        const { tx, logs: receiptLogs } = await txOf(c.txHash);
        const code = partnerCodeOfDeal({
            tx,
            logs: receiptLogs,
            deal: { escrow: c.escrow, buyer: c.buyer, role: c.role, finalSalt: c.finalSalt },
            factory: ch.factory,
            registry,
        });
        deals.push({
            chain: key,
            escrow: c.escrow,
            txHash: c.txHash,
            createdBlock: c.block,
            createdAt: await time(c.block),
            role: isOffer ? "offer" : "order",
            buyer: c.buyer,
            seller: seller ?? zeroAddress,
            token: c.token,
            amount: c.amount,
            termsProtocolFee: c.protocolFee,
            fee,
            feeState,
            code,
            reinstated: reinstated.has(k),
        });
    }
    return { deals };
}

export async function readCycleFacts(input: CycleInput, clients: Clients): Promise<CycleFacts> {
    const codesClient = clients[input.codes.chain];
    if (!codesClient) throw new Error(`no RPC for the codes chain ${input.codes.chain}`);
    const registry: PartnerRegistry = { address: input.codes.address, chainId: input.codes.chainId };
    const chains: CycleFacts["chains"] = {};
    for (const [key, ch] of Object.entries(input.chains) as [ChainKey, ChainInput][]) {
        const client = clients[key];
        if (!client) throw new Error(`no RPC for ${key}`);
        const reinstate = input.reinstate.filter((r) => r.chain === key).map((r) => r.escrow);
        chains[key] = await readChainDeals(client, key, ch, registry, reinstate);
    }
    return { chains, codes: await readCodes(codesClient, input.codes) };
}

// ─────────────────────────────── PartnerPayouts state ───────────────────────────────

export interface PayoutsState {
    deployed: boolean;
    root: Hex;
    currentCycle: number;
    /** Per token (lower case): the contract's balance and the treasury's at stateBlock. */
    balance: Record<string, bigint>;
    treasuryBalance: Record<string, bigint>;
    /** `${account}:${token}` lower case → claimed at stateBlock. */
    claimed: Record<string, bigint>;
}

/**
 * The `ProtocolFeePaid` log that paid an offer's fee, or undefined. The factory emits it inside the same paying call,
 * after the call before it created its escrow and before this one's `EscrowCreatedV2`; a zero fee emits nothing, so an
 * offer whose event says 0 never takes a fee from another deal paid earlier in the same transaction.
 */
export function offerFeeLog<T extends { txHash: Hex; logIndex: number; payer: Address; token: Address }>(
    c: { txHash: Hex; logIndex: number; buyer: Address; token: Address; protocolFee: bigint },
    created: Iterable<{ txHash: Hex; logIndex: number }>,
    protocolFees: readonly T[],
): T | undefined {
    if (c.protocolFee === 0n) return undefined;
    let after = -1; // the transaction's previous EscrowCreatedV2
    for (const o of created) if (o.txHash === c.txHash && o.logIndex < c.logIndex && o.logIndex > after) after = o.logIndex;
    return protocolFees
        .filter((p) => p.txHash === c.txHash && p.logIndex > after && p.logIndex < c.logIndex && isAddressEqual(p.payer, c.buyer) && isAddressEqual(p.token, c.token))
        .at(-1);
}

/**
 * Each chain's `PartnerPayouts.currentCycle()` at the latest block (0 where it isn't deployed): the last cycle whose
 * root arrived there. `reject` and `pin` use it to tell an executed cycle from one that never was.
 */
export async function cyclesOnChain(input: Pick<CycleInput, "chains">, clients: Clients): Promise<Partial<Record<ChainKey, number>>> {
    const out: Partial<Record<ChainKey, number>> = {};
    for (const [chain, ch] of Object.entries(input.chains) as [ChainKey, ChainInput][]) {
        const client = clients[chain];
        if (!client) throw new Error(`no client for ${chain}`);
        const code = await client.getCode({ address: ch.payouts });
        out[chain] = code && code !== "0x" ? Number(await client.readContract({ address: ch.payouts, abi: PAYOUTS_ABI, functionName: "currentCycle" })) : 0;
    }
    return out;
}

/** PartnerPayouts at stateBlock, for the given (account, token) leaves. */
export async function readPayoutsState(
    client: PublicClient,
    ch: ChainInput,
    leaves: readonly { account: Address; token: Address }[],
): Promise<PayoutsState> {
    const blockNumber = BigInt(ch.stateBlock);
    const code = await client.getCode({ address: ch.payouts, blockNumber });
    const deployed = !!code && code !== "0x";
    const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
        client.readContract({ address, abi: abi as never, functionName, args, blockNumber } as never) as Promise<T>;
    const balance: Record<string, bigint> = {};
    const treasuryBalance: Record<string, bigint> = {};
    for (const t of ch.tokens) {
        balance[t.address.toLowerCase()] = await read<bigint>(t.address, ERC20_ABI, "balanceOf", [ch.payouts]);
        treasuryBalance[t.address.toLowerCase()] = await read<bigint>(t.address, ERC20_ABI, "balanceOf", [ch.treasury]);
    }
    const claimed: Record<string, bigint> = {};
    for (const l of leaves) {
        claimed[`${l.account.toLowerCase()}:${l.token.toLowerCase()}`] = deployed ? await read<bigint>(ch.payouts, PAYOUTS_ABI, "claimed", [l.account, l.token]) : 0n;
    }
    return {
        deployed,
        root: deployed ? await read<Hex>(ch.payouts, PAYOUTS_ABI, "root") : `0x${"00".repeat(32)}`,
        currentCycle: deployed ? Number(await read<bigint>(ch.payouts, PAYOUTS_ABI, "currentCycle")) : 0,
        balance,
        treasuryBalance,
        claimed,
    };
}

// ─────────────────────────────── pinning ───────────────────────────────

/**
 * The last block with timestamp ≤ `time` (binary search; the chain must have a block at or before it). `earliest`: a
 * block known to be older (the chain's start block), so pruned public nodes that refuse block 0 can answer; if it is
 * after `time` after all, the search starts at block 0.
 */
export async function lastBlockAtOrBefore(client: PublicClient, time: number, latest?: bigint, earliest = 0n): Promise<number> {
    let hi = latest ?? (await client.getBlockNumber());
    const t = async (n: bigint) => Number((await client.getBlock({ blockNumber: n })).timestamp);
    if ((await t(hi)) <= time) throw new Error(`the chain's latest block is not after ${new Date(time * 1000).toISOString()} yet`);
    let lo = earliest < hi ? earliest : 0n;
    if (lo > 0n && (await t(lo)) > time) lo = 0n;
    if ((await t(lo)) > time) throw new Error("the chain starts after that time");
    while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if ((await t(mid)) <= time) lo = mid;
        else hi = mid;
    }
    return Number(lo);
}

/** The first block where `address` has code (binary search; needs an archive RPC). */
export async function firstBlockWithCode(client: PublicClient, address: Address, latest?: bigint): Promise<number> {
    let hi = latest ?? (await client.getBlockNumber());
    const has = async (n: bigint) => {
        const c = await client.getCode({ address, blockNumber: n });
        return !!c && c !== "0x";
    };
    if (!(await has(hi))) throw new Error(`${address} has no code`);
    let lo = -1n;
    while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if (await has(mid)) hi = mid;
        else lo = mid;
    }
    return Number(hi);
}
