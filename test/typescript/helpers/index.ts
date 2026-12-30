/**
 * @fileoverview Shared test helper functions
 * @description Utility functions for common test operations
 */

import type { Address, Hash } from "viem";
import { parseUnits, keccak256, encodePacked, parseSignature } from "viem";
import { USDC_DECIMALS, TIME } from "../fixtures/index.js";

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   ESCROW HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Generate a random salt for escrow creation
 */
export function generateSalt(): `0x${string}` {
    const randomBytes = new Uint8Array(32);
    crypto.getRandomValues(randomBytes);
    return `0x${Array.from(randomBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")}` as `0x${string}`;
}

/**
 * Generate a terms hash from arbitrary content
 */
export function generateTermsHash(content: string = "test"): `0x${string}` {
    return keccak256(encodePacked(["string"], [content]));
}

/**
 * Create escrow params struct
 */
export interface CreateEscrowParamsInput {
    userSalt?: `0x${string}`;
    seller: Address;
    agent: Address;
    token: Address;
    amount: bigint;
    buyerProtectionTime?: bigint;
    termsHash?: `0x${string}`;
    version?: bigint;
    expectedEscrow: Address;
}

export function createEscrowParams(input: CreateEscrowParamsInput) {
    return {
        userSalt: input.userSalt ?? generateSalt(),
        seller: input.seller,
        agent: input.agent,
        token: input.token,
        amount: input.amount,
        buyerProtectionTime: input.buyerProtectionTime ?? TIME.SEVEN_DAYS,
        termsHash: input.termsHash ?? generateTermsHash(),
        version: input.version ?? 1n,
        expectedEscrow: input.expectedEscrow,
    };
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   TIME HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Advance time by specified seconds
 */
export async function advanceTime(
    networkHelpers: any,
    seconds: bigint
): Promise<void> {
    await networkHelpers.time.increase(seconds);
}

/**
 * Advance time to a specific timestamp
 */
export async function advanceTimeTo(
    networkHelpers: any,
    timestamp: bigint
): Promise<void> {
    await networkHelpers.time.increaseTo(timestamp);
}

/**
 * Get current block timestamp
 */
export async function getCurrentTimestamp(
    networkHelpers: any
): Promise<bigint> {
    return await networkHelpers.time.latest();
}

/**
 * Mine a new block
 */
export async function mineBlock(networkHelpers: any): Promise<void> {
    await networkHelpers.mine();
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   TOKEN HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Mint and approve tokens for escrow creation
 */
export async function mintAndApprove(
    token: any,
    spender: Address,
    recipient: any,
    amount: bigint
): Promise<void> {
    await token.write.mint([recipient.account.address, amount]);
    await token.write.approve([spender, amount], { account: recipient.account });
}

/**
 * Get token balance
 */
export async function getBalance(token: any, address: Address): Promise<bigint> {
    return await token.read.balanceOf([address]);
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   ASSERTION HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Escrow state enum matching the contract
 */
export enum EscrowState {
    PENDING = 0,
    ACTIVE = 1,
    FULFILLED = 2,
    RELEASED = 3,
    DISPUTED = 4,
    AGENT_INVITED = 5,
    AGENT_RESOLVED = 6,
    REFUNDED = 7,
    SPLIT = 8,
}

/**
 * Assert escrow is in expected state
 */
export async function assertEscrowState(
    escrow: any,
    expectedState: EscrowState
): Promise<void> {
    const state = await escrow.read.state();
    if (state !== expectedState) {
        throw new Error(
            `Expected state ${EscrowState[expectedState]} but got ${EscrowState[state]}`
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   GAS HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Gas benchmark result
 */
export interface GasBenchmark {
    operation: string;
    gasUsed: bigint;
}

const gasBenchmarks: GasBenchmark[] = [];

/**
 * Record gas usage for an operation
 */
export function recordGas(operation: string, gasUsed: bigint): void {
    gasBenchmarks.push({ operation, gasUsed });
}

/**
 * Print all recorded gas benchmarks.
 *
 * Writes to stderr in one call, ASCII only: Node's test runner (24.x) reads each test file's
 * stdout as its own serialized protocol, and this table on stdout crashed it with "Unable to
 * deserialize cloned data" when the whole suite ran.
 */
export function printGasBenchmarks(): void {
    const line = "=".repeat(59);
    const rows = gasBenchmarks.map(
        ({ operation, gasUsed }) => `${operation.padEnd(30)} ${gasUsed.toString().padStart(10)} gas`
    );
    process.stderr.write(["", line, "                     GAS BENCHMARKS", line, ...rows, line, ""].join("\n") + "\n");
}

/**
 * Clear gas benchmarks
 */
export function clearGasBenchmarks(): void {
    gasBenchmarks.length = 0;
}

// ═══════════════════════════════════════════════════════════════════════════
//                              PERMIT (EIP-2612)
// ═══════════════════════════════════════════════════════════════════════════

export interface PermitArgs {
    deadline: bigint;
    v: number;
    r: `0x${string}`;
    s: `0x${string}`;
}

/**
 * Create an ERC20Permit signature for MockERC20 (OZ ERC20Permit).
 *
 * IMPORTANT: This is for testing only.
 */
export async function signErc20Permit(params: {
    token: any;
    owner: any; // WalletClient
    spender: Address;
    value: bigint;
    chainId: number;
    deadline: bigint;
}): Promise<PermitArgs> {
    const name = await params.token.read.name();
    const nonce = await params.token.read.nonces([params.owner.account.address]);

    const domain = {
        name,
        version: "1",
        chainId: params.chainId,
        verifyingContract: params.token.address,
    };

    const types = {
        Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
        ],
    } as const;

    const message = {
        owner: params.owner.account.address,
        spender: params.spender,
        value: params.value,
        nonce,
        deadline: params.deadline,
    };

    const signature = await params.owner.signTypedData({
        domain,
        types,
        primaryType: "Permit",
        message,
    });

    const parsed = parseSignature(signature);

    return {
        deadline: params.deadline,
        v: Number(parsed.v),
        r: parsed.r,
        s: parsed.s,
    };
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   BPS HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

export const BPS_100_PERCENT = 10000n;

/**
 * Calculate amount from BPS
 */
export function calculateBpsAmount(amount: bigint, bps: bigint): bigint {
    return (amount * bps) / BPS_100_PERCENT;
}

/**
 * Calculate split amounts
 */
export function calculateSplit(
    amount: bigint,
    buyerBps: bigint,
    sellerBps: bigint
): { buyerAmount: bigint; sellerAmount: bigint } {
    const buyerAmount = (amount * buyerBps) / BPS_100_PERCENT;
    const sellerAmount = amount - buyerAmount;
    return { buyerAmount, sellerAmount };
}

/**
 * Calculate agent resolution amounts (fee-first)
 */
export function calculateAgentResolution(
    amount: bigint,
    agentFeeBps: bigint,
    buyerBps: bigint,
    sellerBps: bigint
): { agentFee: bigint; buyerAmount: bigint; sellerAmount: bigint } {
    const agentFee = (amount * agentFeeBps) / BPS_100_PERCENT;
    const remaining = amount - agentFee;
    const buyerAmount = (remaining * buyerBps) / BPS_100_PERCENT;
    const sellerAmount = remaining - buyerAmount;
    return { agentFee, buyerAmount, sellerAmount };
}
