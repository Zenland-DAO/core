#!/usr/bin/env node
/**
 * @fileoverview Test agents on Sepolia (v2-plan step T3b, owner 2026-12-18, Z18): the testnet had no agents, so
 * new.zen.land's agent picker and zen.land/agents were empty. Three agents join test DAO 3's stack's
 * `AgentRegistryV2`, and a fourth joins only the v1 registry copy so the "move my stake" page has someone to move.
 *
 *   node deploy/v2/test-agents.ts plan  [--rpc <url>]                                    read-only: amounts, what is left
 *   TESTNET_KEY_FILE=<test key json> TEST_AGENTS_KEY_FILE=<agents json> node deploy/v2/test-agents.ts send [--rpc <anvil fork>]
 *   node deploy/v2/test-agents.ts check [--rpc <url>]                                    read-only: every agent read back
 *
 * Rules this file encodes:
 * - Only Sepolia (chain id checked; a mainnet chain id is refused), only the test key `TEST_DEPLOYER` pays, and only
 *   the four agent keys in TEST_AGENTS receive or sign (the key file's addresses must match them exactly).
 * - Stakes come from the registries' minimums read live (A and B: the minimum; C: 10× the stablecoin and 5× the tZEN
 *   minimum; D: the v1 copy's minimum), so a DAO vote that raises them doesn't break this script. Every amount has a
 *   cap (CAPS) so a raised minimum or a typo can't drain the test key the whole run lives on.
 * - The stake's stablecoin is Circle's Sepolia USDC, the only token the stack's FeeManager lists. No run key holds
 *   any and Circle's faucet needs a browser, so the test key buys it with test ETH from the Uniswap v3 WETH/USDC pool
 *   on Sepolia (quote first, at most CAPS.swapEth, minimum out = what is missing). tZEN comes from the test key's
 *   reserve (test DAO 3's token, test-dao.ts).
 * - Resumable: an agent already registered is skipped, transfers top up only what is missing. Hashes go to
 *   deploy/deployments/testnet-launch-3/sepolia-test-agents.json (not for a --rpc dry run, which must be a local node).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    encodeFunctionData,
    formatEther,
    formatUnits,
    getAddress,
    http,
    parseAbi,
    parseEther,
    parseUnits,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { MAINNET_CHAIN_IDS, TESTNET, TESTNET_CHAINS } from "./config.ts";
import { assertLocalRpc, loadDeployerAccount } from "./send.ts";
import { TEST_DEPLOYER } from "./testnet.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));
const RECORD = `${CORE}deploy/deployments/testnet-launch-3/sepolia-test-agents.json`;
const SEPOLIA = TESTNET_CHAINS.sepolia;

/** Test DAO 3's stack on Sepolia (T2c, deploy/deployments/testnet-launch-3/). */
export const SEPOLIA_STACK = {
    registryV2: "0x3C99aEC3641ba7640D4629f85e00194f6E042013",
    registryV1: TESTNET.ethereum.agentRegistryV1,
    usdc: SEPOLIA.tokens[0].address,
    tzen: TESTNET.ethereum.daoToken,
} as const satisfies Record<string, Address>;

/** Uniswap v3 on Sepolia (Uniswap's deployment list): where the test key buys Circle's test USDC. */
export const UNISWAP_SEPOLIA = {
    swapRouter02: "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E",
    quoterV2: "0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3",
    weth: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
    fee: 500,
} as const;

export const CAPS = {
    ethPerAgent: parseEther("0.01"),
    swapEth: parseEther("0.01"),
    usdcPerAgent: parseUnits("200", 6),
    tzenPerAgent: parseUnits("2000", 18),
} as const;
/**
 * Gas an agent's 3 transactions take on Sepolia (2 approves + registerAgent ≈ 3.6 M: Sepolia charges far more for new
 * storage than mainnet), with room.
 */
export const AGENT_GAS = 4_000_000n;
export const ETH_PER_AGENT_FLOOR = parseEther("0.002");

/** Test ETH an agent needs: AGENT_GAS at twice today's max fee, at least the floor, never above the cap. */
export function agentEthNeed(maxFeePerGas: bigint): bigint {
    const need = AGENT_GAS * maxFeePerGas * 2n;
    const eth = need > ETH_PER_AGENT_FLOOR ? need : ETH_PER_AGENT_FLOOR;
    if (eth > CAPS.ethPerAgent) throw new Error(`gas for an agent would be ${formatEther(eth)} test ETH, above the cap ${formatEther(CAPS.ethPerAgent)}: Sepolia's fee is unusually high, wait`);
    return eth;
}

export interface TestAgent {
    id: "A" | "B" | "C" | "D";
    address: Address;
    registry: "v2" | "v1";
    /** Stake = the registry's live minimum × these. */
    usdcTimesMin: bigint;
    tzenTimesMin: bigint;
    assignmentFeeBps: bigint;
    disputeFeeBps: bigint;
    /** ≤ 150 bytes on both registries. Shown on the agent's card. */
    description: string;
    /** ≤ 50 bytes. Shown under the address. example.org: reserved, reaches nobody. */
    contact: string;
}

/** The four test agents (test keys, outside every repo). */
export const TEST_AGENTS: TestAgent[] = [
    {
        id: "A",
        address: "0x2748697Dd87bd6D6e2fD57D45c8639Ce34880ade",
        registry: "v2",
        usdcTimesMin: 1n,
        tzenTimesMin: 1n,
        assignmentFeeBps: 50n,
        disputeFeeBps: 300n,
        description: "Mira Okafor. Design, branding and web work: I check briefs, files and revisions. Replies within a day. Test agent.",
        contact: "mira.okafor@example.org",
    },
    {
        id: "B",
        address: "0x4BE4b84974445A108dAD0435cAd34354786CcE1b",
        registry: "v2",
        usdcTimesMin: 1n,
        tzenTimesMin: 1n,
        assignmentFeeBps: 0n,
        disputeFeeBps: 500n,
        description: "Tomas Lind. Software and smart-contract jobs: I read the code, run it and compare it with the terms. Test agent.",
        contact: "tomas.lind@example.org",
    },
    {
        id: "C",
        address: "0x75C46374397f5D982650A0103338b63B7046977E",
        registry: "v2",
        usdcTimesMin: 10n,
        tzenTimesMin: 5n,
        assignmentFeeBps: 100n,
        disputeFeeBps: 200n,
        description: "Arbitra Desk. A team of three for larger deals: goods, shipping and services. Written decision within 72 hours. Test agent.",
        contact: "desk@arbitra.example.org",
    },
    {
        id: "D",
        address: "0x10e560556a25020E1ce602a11c923af4c02d1563",
        registry: "v1",
        usdcTimesMin: 1n,
        tzenTimesMin: 1n,
        assignmentFeeBps: 50n,
        disputeFeeBps: 400n,
        description: "Lena Petrova. Translation and writing deals since 2025. On the old registry: here to test moving a stake. Test agent.",
        contact: "lena.petrova@example.org",
    },
];

export interface RegistryParams {
    minStablecoinStakeWad: bigint;
    minDaoTokenStake: bigint;
    maxAssignmentFeeBps: bigint;
    maxDisputeFeeBps: bigint;
}

export interface AgentAmounts {
    agent: TestAgent;
    usdc: bigint;
    tzen: bigint;
}

/** Ceiling of a WAD stablecoin minimum in 6-decimal units, so the stake is never a dust below it. */
export function usdcFromWad(wad: bigint): bigint {
    return (wad + 10n ** 12n - 1n) / 10n ** 12n;
}

/** Each agent's stake from its registry's live minimums. Throws on anything the registry or CAPS would refuse. */
export function planAmounts(agents: TestAgent[], params: { v1: RegistryParams; v2: RegistryParams }): AgentAmounts[] {
    const ids = new Set(agents.map((a) => a.id));
    if (ids.size !== agents.length) throw new Error("agent ids repeat");
    const out = agents.map((agent) => {
        const p = params[agent.registry];
        if (agent.usdcTimesMin < 1n || agent.tzenTimesMin < 1n) throw new Error(`${agent.id}: a stake below the registry minimum`);
        const usdc = usdcFromWad(p.minStablecoinStakeWad) * agent.usdcTimesMin;
        const tzen = p.minDaoTokenStake * agent.tzenTimesMin;
        if (usdc === 0n || tzen === 0n) throw new Error(`${agent.id}: the registry minimum reads 0, refused (wrong registry?)`);
        if (usdc > CAPS.usdcPerAgent) throw new Error(`${agent.id}: ${formatUnits(usdc, 6)} USDC is above the cap ${formatUnits(CAPS.usdcPerAgent, 6)}`);
        if (tzen > CAPS.tzenPerAgent) throw new Error(`${agent.id}: ${formatUnits(tzen, 18)} tZEN is above the cap ${formatUnits(CAPS.tzenPerAgent, 18)}`);
        if (agent.assignmentFeeBps > p.maxAssignmentFeeBps || agent.disputeFeeBps > p.maxDisputeFeeBps) throw new Error(`${agent.id}: a fee above the registry's maximum`);
        if (Buffer.byteLength(agent.description) > 150) throw new Error(`${agent.id}: description over 150 bytes`);
        if (Buffer.byteLength(agent.contact) > 50) throw new Error(`${agent.id}: contact over 50 bytes`);
        return { agent, usdc, tzen };
    });
    const fees = new Set(agents.map((a) => `${a.assignmentFeeBps}/${a.disputeFeeBps}`));
    if (fees.size !== agents.length) throw new Error("two agents have the same fees: the picker test needs them to differ");
    return out;
}

/** The agent keys from the agents' key file; refuses a file whose keys are not exactly TEST_AGENTS' addresses. */
export function loadAgentAccounts(json: string): Map<string, PrivateKeyAccount> {
    const j = JSON.parse(json) as { accounts?: { id?: string; address?: string; privateKey?: string }[] };
    const accounts = new Map<string, PrivateKeyAccount>();
    for (const a of j.accounts ?? []) {
        if (!a.privateKey || !/^0x[0-9a-fA-F]{64}$/.test(a.privateKey)) throw new Error(`agent ${a.id}: no private key`);
        const account = privateKeyToAccount(a.privateKey as Hex);
        const want = TEST_AGENTS.find((t) => t.id === a.id);
        if (!want || getAddress(want.address) !== getAddress(account.address)) throw new Error(`agent ${a.id}: key is for ${account.address}, not a test agent`);
        accounts.set(want.id, account);
    }
    for (const t of TEST_AGENTS) if (!accounts.has(t.id)) throw new Error(`agent ${t.id} missing from the key file`);
    return accounts;
}

/** What the test key must buy: the agents' missing USDC minus what the test key already holds. */
export function usdcToBuy(missingPerAgent: bigint[], testKeyHas: bigint): bigint {
    const need = missingPerAgent.reduce((s, x) => s + (x > 0n ? x : 0n), 0n);
    return need > testKeyHas ? need - testKeyHas : 0n;
}

/** ETH to send for `usdcOut`: the quote plus 3 % (the pool's price moves between quote and swap), capped. */
export function swapEthIn(quotedEth: bigint): bigint {
    const eth = (quotedEth * 103n) / 100n;
    if (eth > CAPS.swapEth) throw new Error(`the swap would cost ${formatEther(eth)} test ETH, above the cap ${formatEther(CAPS.swapEth)}: the pool's price moved, check it`);
    return eth;
}

const ABI = parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)",
    "function approve(address spender, uint256 amount) returns (bool)",
    "function transfer(address to, uint256 amount) returns (bool)",
    "function getParameters() view returns (uint256, uint256, uint256, uint256, uint256, uint256)",
    "function feeManager() view returns (address)",
    "function daoToken() view returns (address)",
    "function validateToken(address token) view returns (bool)",
    "function isAgent(address agent) view returns (bool)",
    "function isEligible(address agent) view returns (bool)",
    "function registerAgent(address stablecoinToken, uint256 stablecoinAmount, uint256 daoTokenAmount, uint256 assignmentFeeBps, uint256 disputeFeeBps, string description, string contact)",
    "function getAgentInfo(address agent) view returns ((bool isActive, bool isAvailable, bool frozen, uint8 stablecoinDecimals, address stablecoinToken, uint256 stablecoinStake, uint256 daoTokenStake, uint256 assignmentFeeBps, uint256 disputeFeeBps, uint256 registrationTime, uint256 unstakeAvailableAt, string description, string contact))",
    "function quoteExactOutputSingle((address tokenIn, address tokenOut, uint256 amount, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountIn, uint160, uint32, uint256)",
    "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)",
]);
// v1's AgentInfo has another field order; only the parts the check reads.
const V1_INFO_ABI = parseAbi([
    "function getAgentInfo(address agent) view returns ((bool isActive, bool isAvailable, address stablecoinToken, uint8 stablecoinDecimals, uint256 stablecoinStake, uint256 normalizedStakeWad, uint256 daoTokenStake, uint256 disputeFeeBps, uint256 assignmentFeeBps, string description, string contact, uint256 lastEngagementTimestamp, uint256 totalResolved, uint256 registrationTime, uint256 activeCases))",
]);

const registryOf = (a: TestAgent): Address => (a.registry === "v2" ? SEPOLIA_STACK.registryV2 : SEPOLIA_STACK.registryV1);

async function readParams(pub: PublicClient, registry: Address): Promise<RegistryParams> {
    const p = (await pub.readContract({ address: registry, abi: ABI, functionName: "getParameters" })) as readonly bigint[];
    return { minStablecoinStakeWad: p[0], minDaoTokenStake: p[1], maxAssignmentFeeBps: p[2], maxDisputeFeeBps: p[3] };
}

/** Both registries take test DAO 3's tZEN and list Circle's USDC; refuses to send to a stack that says otherwise. */
async function checkStack(pub: PublicClient) {
    for (const registry of [SEPOLIA_STACK.registryV2, SEPOLIA_STACK.registryV1]) {
        const dao = getAddress((await pub.readContract({ address: registry, abi: ABI, functionName: "daoToken" })) as Address);
        if (dao !== getAddress(SEPOLIA_STACK.tzen)) throw new Error(`${registry} takes ${dao}, not test DAO 3's tZEN: refused`);
        const fm = (await pub.readContract({ address: registry, abi: ABI, functionName: "feeManager" })) as Address;
        if (!(await pub.readContract({ address: fm, abi: ABI, functionName: "validateToken", args: [SEPOLIA_STACK.usdc] }))) throw new Error(`${registry}'s FeeManager doesn't list USDC: refused`);
    }
}

export async function readPlan(pub: PublicClient) {
    const params = { v2: await readParams(pub, SEPOLIA_STACK.registryV2), v1: await readParams(pub, SEPOLIA_STACK.registryV1) };
    const amounts = planAmounts(TEST_AGENTS, params);
    const rows = [];
    for (const x of amounts) {
        const registered = (await pub.readContract({ address: registryOf(x.agent), abi: ABI, functionName: "isAgent", args: [x.agent.address] })) as boolean;
        const bal = async (token: Address) => (await pub.readContract({ address: token, abi: ABI, functionName: "balanceOf", args: [x.agent.address] })) as bigint;
        rows.push({ ...x, registered, eth: await pub.getBalance({ address: x.agent.address }), usdcHas: await bal(SEPOLIA_STACK.usdc), tzenHas: await bal(SEPOLIA_STACK.tzen) });
    }
    return { params, rows };
}

interface Record_ {
    chainId: number;
    txs: { label: string; hash: Hex; block: string }[];
}

async function send(pub: PublicClient, rpc: string, account: PrivateKeyAccount, label: string, to: Address, data: Hex, value: bigint, record: Record_, save: () => void) {
    await pub.call({ account: account.address, to, data, value }).catch((e: Error) => {
        throw new Error(`${label} would revert, not sent: ${e.message.split("\n")[0]}`);
    });
    const chain = { id: SEPOLIA.chainId, name: "sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
    const wallet = createWalletClient({ account, chain, transport: http(rpc) });
    // A public RPC's nodes can lag a block: the estimate may land on one that hasn't seen the last approve yet.
    let estimate = 0n;
    for (let i = 0; !estimate; i++) {
        estimate = await pub.estimateGas({ account: account.address, to, data, value }).catch(async (e: Error) => {
            if (i >= 5) throw new Error(`${label}: gas estimate keeps failing: ${e.message.split("\n")[0]}`);
            await new Promise((ok) => setTimeout(ok, 4000));
            return 0n;
        });
    }
    const gas = (estimate * 125n) / 100n;
    const hash = await wallet.sendTransaction({ account, chain, to, data, value, gas } as any);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
    record.txs.push({ label, hash, block: receipt.blockNumber.toString() });
    save();
    console.log(`  sent: ${label} (gas ${receipt.gasUsed}) ${hash}`);
}

async function sendAll(pub: PublicClient, rpc: string, testKey: PrivateKeyAccount, agents: Map<string, PrivateKeyAccount>, record: Record_, save: () => void) {
    await checkStack(pub);
    const { rows } = await readPlan(pub);
    const todo = rows.filter((r) => !r.registered);
    const call = (from: PrivateKeyAccount, label: string, to: Address, functionName: any, args: any[], value = 0n) =>
        send(pub, rpc, from, label, to, encodeFunctionData({ abi: ABI, functionName, args } as any), value, record, save);
    const tokenBalance = async (token: Address, who: Address) => (await pub.readContract({ address: token, abi: ABI, functionName: "balanceOf", args: [who] })) as bigint;

    // 1. USDC: buy what the agents miss and the test key doesn't hold.
    const buy = usdcToBuy(todo.map((r) => r.usdc - r.usdcHas), await tokenBalance(SEPOLIA_STACK.usdc, testKey.address));
    if (buy > 0n) {
        const { result } = await pub.simulateContract({
            address: UNISWAP_SEPOLIA.quoterV2,
            abi: ABI,
            functionName: "quoteExactOutputSingle",
            args: [{ tokenIn: UNISWAP_SEPOLIA.weth, tokenOut: SEPOLIA_STACK.usdc, amount: buy, fee: UNISWAP_SEPOLIA.fee, sqrtPriceLimitX96: 0n }],
        });
        const ethIn = swapEthIn(result[0]);
        await call(testKey, `buy ≥ ${formatUnits(buy, 6)} USDC for ${formatEther(ethIn)} test ETH (Uniswap v3 WETH/USDC ${UNISWAP_SEPOLIA.fee})`, UNISWAP_SEPOLIA.swapRouter02, "exactInputSingle", [
            { tokenIn: UNISWAP_SEPOLIA.weth, tokenOut: SEPOLIA_STACK.usdc, fee: UNISWAP_SEPOLIA.fee, recipient: testKey.address, amountIn: ethIn, amountOutMinimum: buy, sqrtPriceLimitX96: 0n },
        ], ethIn);
    }

    // 2. Fund each agent that still has to register: gas, USDC and tZEN, only what is missing.
    const ethNeed = agentEthNeed((await pub.estimateFeesPerGas()).maxFeePerGas);
    for (const r of todo) {
        const a = r.agent;
        if (r.eth < ethNeed) {
            const value = ethNeed - r.eth;
            await send(pub, rpc, testKey, `${formatEther(value)} test ETH → agent ${a.id}`, a.address, "0x", value, record, save);
        }
        if (r.usdcHas < r.usdc) await call(testKey, `${formatUnits(r.usdc - r.usdcHas, 6)} USDC → agent ${a.id}`, SEPOLIA_STACK.usdc, "transfer", [a.address, r.usdc - r.usdcHas]);
        if (r.tzenHas < r.tzen) await call(testKey, `${formatUnits(r.tzen - r.tzenHas, 18)} tZEN → agent ${a.id}`, SEPOLIA_STACK.tzen, "transfer", [a.address, r.tzen - r.tzenHas]);
    }

    // 3. Each agent approves exactly its stake and registers on its registry.
    for (const r of todo) {
        const a = r.agent;
        const me = agents.get(a.id)!;
        const registry = registryOf(a);
        const allowance = async (token: Address) => (await pub.readContract({ address: token, abi: ABI, functionName: "allowance", args: [a.address, registry] })) as bigint;
        if ((await allowance(SEPOLIA_STACK.usdc)) < r.usdc) await call(me, `agent ${a.id}: approve ${formatUnits(r.usdc, 6)} USDC to registry ${a.registry}`, SEPOLIA_STACK.usdc, "approve", [registry, r.usdc]);
        if ((await allowance(SEPOLIA_STACK.tzen)) < r.tzen) await call(me, `agent ${a.id}: approve ${formatUnits(r.tzen, 18)} tZEN to registry ${a.registry}`, SEPOLIA_STACK.tzen, "approve", [registry, r.tzen]);
        await call(me, `agent ${a.id}: registerAgent on registry ${a.registry} (${formatUnits(r.usdc, 6)} USDC + ${formatUnits(r.tzen, 18)} tZEN, fees ${a.assignmentFeeBps}/${a.disputeFeeBps} bps)`, registry, "registerAgent", [
            SEPOLIA_STACK.usdc, r.usdc, r.tzen, a.assignmentFeeBps, a.disputeFeeBps, a.description, a.contact,
        ]);
    }
}

/** Reads every agent back: registered where it should be and nowhere else, stake, fees, profile, eligible (v2). */
export async function checkAgents(pub: PublicClient) {
    const lines: { what: string; ok: boolean; detail?: string }[] = [];
    const expect = (what: string, got: unknown, want: unknown) => {
        const ok = String(got).toLowerCase() === String(want).toLowerCase();
        lines.push({ what, ok, detail: ok ? String(got) : `got ${got}, want ${want}` });
    };
    const { rows } = await readPlan(pub);
    for (const r of rows) {
        const a = r.agent;
        const other = a.registry === "v2" ? SEPOLIA_STACK.registryV1 : SEPOLIA_STACK.registryV2;
        expect(`${a.id} registered on registry ${a.registry}`, r.registered, true);
        expect(`${a.id} not on the other registry`, await pub.readContract({ address: other, abi: ABI, functionName: "isAgent", args: [a.address] }), false);
        if (!r.registered) continue;
        const info: any = await pub.readContract({ address: registryOf(a), abi: a.registry === "v2" ? ABI : V1_INFO_ABI, functionName: "getAgentInfo", args: [a.address] } as any);
        expect(`${a.id} available`, info.isAvailable, true);
        expect(`${a.id} stakes USDC`, getAddress(info.stablecoinToken), getAddress(SEPOLIA_STACK.usdc));
        expect(`${a.id} USDC stake`, formatUnits(info.stablecoinStake, 6), formatUnits(r.usdc, 6));
        expect(`${a.id} tZEN stake`, formatUnits(info.daoTokenStake, 18), formatUnits(r.tzen, 18));
        expect(`${a.id} fees (assignment/dispute bps)`, `${info.assignmentFeeBps}/${info.disputeFeeBps}`, `${a.assignmentFeeBps}/${a.disputeFeeBps}`);
        expect(`${a.id} description`, info.description, a.description);
        expect(`${a.id} contact`, info.contact, a.contact);
        if (a.registry === "v2") expect(`${a.id} eligible for the picker (isEligible)`, await pub.readContract({ address: SEPOLIA_STACK.registryV2, abi: ABI, functionName: "isEligible", args: [a.address] }), true);
    }
    const failed = lines.filter((l) => !l.ok).length;
    return { lines, failed, allOk: failed === 0 };
}

// ─────────────────────────────── CLI ───────────────────────────────

async function main() {
    const args = process.argv.slice(2);
    const rpcFlag = args.indexOf("--rpc");
    const rpcOverride = rpcFlag >= 0 ? args.splice(rpcFlag, 2)[1] : undefined;
    const [cmd = "plan"] = args;
    const rpc = rpcOverride ?? SEPOLIA.rpc;
    const pub = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await pub.getChainId();
    if (MAINNET_CHAIN_IDS.has(chainId) || chainId !== SEPOLIA.chainId) throw new Error(`RPC is on chain ${chainId}, not Sepolia: refused`);
    const dryRun = !!rpcOverride;

    const { params, rows } = await readPlan(pub);
    console.log(`registry v2 ${SEPOLIA_STACK.registryV2}: minimum ${formatUnits(params.v2.minStablecoinStakeWad, 18)} USD + ${formatUnits(params.v2.minDaoTokenStake, 18)} tZEN`);
    console.log(`registry v1 copy ${SEPOLIA_STACK.registryV1}: minimum ${formatUnits(params.v1.minStablecoinStakeWad, 18)} USD + ${formatUnits(params.v1.minDaoTokenStake, 18)} tZEN`);
    for (const r of rows) {
        console.log(`  ${r.agent.id} ${r.agent.address} → ${r.agent.registry}: ${formatUnits(r.usdc, 6)} USDC + ${formatUnits(r.tzen, 18)} tZEN, fees ${r.agent.assignmentFeeBps}/${r.agent.disputeFeeBps} bps; ${r.registered ? "registered" : `has ${formatEther(r.eth)} ETH, ${formatUnits(r.usdcHas, 6)} USDC, ${formatUnits(r.tzenHas, 18)} tZEN`}`);
    }

    if (cmd === "send") {
        if (dryRun) assertLocalRpc(rpc);
        const keyFile = process.env.TESTNET_KEY_FILE;
        const agentsFile = process.env.TEST_AGENTS_KEY_FILE;
        if (!keyFile || !agentsFile || !existsSync(agentsFile)) throw new Error("set TESTNET_KEY_FILE (test key) and TEST_AGENTS_KEY_FILE (agent keys), both outside every repo");
        const testKey = loadDeployerAccount(keyFile, TEST_DEPLOYER) as PrivateKeyAccount;
        const agents = loadAgentAccounts(readFileSync(agentsFile, "utf8"));
        const record: Record_ = !dryRun && existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, "utf8")) : { chainId, txs: [] };
        const save = () => {
            if (!dryRun) writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
        };
        console.log(`Sepolia via ${dryRun ? "a local fork (dry run, nothing written)" : "its public RPC"}; test key ${testKey.address}`);
        await sendAll(pub, rpc, testKey, agents, record, save);
    }
    if (cmd === "send" || cmd === "check") {
        const r = await checkAgents(pub);
        for (const l of r.lines) console.log(`  ${l.ok ? "ok  " : "FAIL"}  ${l.what}${l.detail ? `: ${l.detail}` : ""}`);
        console.log(`test agents: ${r.failed} failed, ${r.lines.length - r.failed} ok`);
        process.exit(r.allOk ? 0 : 1);
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
