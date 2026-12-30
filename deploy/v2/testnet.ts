#!/usr/bin/env node
/**
 * @fileoverview A fresh Zenland v2 stack on a testnet, sent by a test-only key (v2-plan step 8, owner OK 2026-12-16).
 *
 *   npx hardhat build --build-profile production
 *   node deploy/v2/testnet.ts plan  [sepolia]                       read-only: what the test key would send
 *   TESTNET_KEY_FILE=<key json> node deploy/v2/testnet.ts send [sepolia] [--rpc <url>]
 *   node deploy/v2/testnet.ts check [sepolia] [--rpc <url>]         read-only: every value read back
 *   (testnets: sepolia, arbitrumSepolia, baseSepolia)
 *
 * `--rpc` points at a local anvil fork for a dry run (same chain id, same signed transactions). `send` writes the
 * addresses to deploy/deployments/<testnet>-v2.json only when it ran against the testnet's own RPC.
 *
 * Rules this file encodes:
 * - Only testnet chain ids; the test key never signs on a mainnet chain (the script refuses chain ids 1, 42161, 8453, 137).
 * - The stack owns the test key's nonces 0..N on each testnet, in the fixed order of `buildTestnetPlan`: a run that
 *   stopped half-way resumes from the live nonce; nothing else may be sent from the key before the stack is complete.
 * - Same production bytes as mainnet (release.ts). Erc6492Deployer and escrow v2 go through CreateX with the test key's
 *   permissioned salt, so they have one address on every testnet (not mainnet's: the salt holds the deployer).
 * - Unlike mainnet, the test key owns the factory, FeeManager and AgentRegistryV2 and is the fee treasury, so tests can
 *   slash, freeze and change settings without a DAO. Tokens: Circle's Sepolia USDC, plus a test USDC and a test DAO
 *   token that anyone can mint (MockERC20, MockDAOToken), so agents can stake without faucets.
 * - Seller accept time 1 hour, as Ethereum (Z13): Sepolia stands in for Ethereum.
 * - Arbitrum Sepolia and Base Sepolia stand in for Arbitrum and Base, for the cross-chain rehearsal (rehearsal.ts):
 *   owned as mainnet's L2s are (deploy/v2/config.ts), by an L2 alias, here the alias of the rehearsal timelock the test
 *   key controls on Sepolia (deploy/deployments/sepolia-rehearsal.json, so that file comes first). FeeManager treasury
 *   = the alias; seller accept time 7 days (Z13); no AgentRegistryV2 or tZEN (the registry is Ethereum's only); tUSDC
 *   is deployed but only the rehearsal proposal whitelists it, and the proposal also sets the semver label.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    encodeDeployData,
    encodeFunctionData,
    getAddress,
    http,
    keccak256,
    numberToHex,
    parseAbi,
    type Abi,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_RESPONSE_TIME, CREATEX, CREATEX_CODEHASH, REGISTRY_V2_DEFAULTS, SALT_ID, V2_VERSION, type TokenConfig } from "./config.ts";
import { executePlan } from "./execute.ts";
import { CREATEX_ABI, toJson, type PlannedTx } from "./plan.ts";
import { createAddress, createXAddress, createXSalt, loadRelease, sameRuntime, type Release } from "./release.ts";
import { IMPLEMENTATION_SLOT, INITIALIZABLE_SLOT } from "./state.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));

/** The test-only key (made 2026-12-16 for step 8). Never used on a mainnet chain. */
export const TEST_DEPLOYER: Address = "0x7BC77B30E6cDa186F5b33Ca59c7C012eBFFB025c";
const MAINNET_CHAIN_IDS = new Set([1, 42161, 8453, 137]);

export interface TestnetConfig {
    name: string;
    chainId: number;
    rpc: string;
    explorer: string;
    /** Real tokens to whitelist besides the stack's own test USDC. */
    tokens: TokenConfig[];
    sellerAcceptTime: bigint;
    /** "ethereum": the test key owns everything, registry included. "l2": owned by the rehearsal timelock's alias. */
    role: "ethereum" | "l2";
}

export const TESTNETS: Record<string, TestnetConfig> = {
    sepolia: {
        name: "sepolia",
        chainId: 11155111,
        rpc: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
        explorer: "https://sepolia.etherscan.io",
        // Circle's Sepolia USDC (faucet.circle.com), the token NYKNYC's tests use.
        tokens: [{ symbol: "USDC", address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", decimals: 6, minimum: 1_000_000n, feeBps: 100n, minFee: 500_000n, maxFee: 50_000_000n }],
        sellerAcceptTime: 3600n,
        role: "ethereum",
    },
    arbitrumSepolia: {
        name: "arbitrumSepolia",
        chainId: 421614,
        rpc: process.env.ARBITRUM_SEPOLIA_RPC_URL ?? "https://arbitrum-sepolia-rpc.publicnode.com",
        explorer: "https://sepolia.arbiscan.io",
        // Circle's Arbitrum Sepolia USDC.
        tokens: [{ symbol: "USDC", address: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", decimals: 6, minimum: 1_000_000n, feeBps: 100n, minFee: 500_000n, maxFee: 50_000_000n }],
        sellerAcceptTime: 7n * 86400n,
        role: "l2",
    },
    baseSepolia: {
        name: "baseSepolia",
        chainId: 84532,
        rpc: process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com",
        explorer: "https://sepolia.basescan.org",
        // Circle's Base Sepolia USDC.
        tokens: [{ symbol: "USDC", address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6, minimum: 1_000_000n, feeBps: 100n, minFee: 500_000n, maxFee: 50_000_000n }],
        sellerAcceptTime: 7n * 86400n,
        role: "l2",
    },
};

/** Where the rehearsal timelock's address is written (rehearsal.ts `timelock`); the L2 stacks' owner is its alias. */
export const REHEARSAL_FILE = `${CORE}deploy/deployments/sepolia-rehearsal.json`;

/** The rehearsal timelock's L2 alias, or undefined before rehearsal.ts has deployed the timelock. */
export function rehearsalAlias(): Address | undefined {
    if (!existsSync(REHEARSAL_FILE)) return undefined;
    return getAddress(JSON.parse(readFileSync(REHEARSAL_FILE, "utf8")).alias);
}

/** tUSDC's fee settings: the same as real USDC's. */
export function testUsdcConfig(address: Address): TokenConfig {
    return { symbol: TEST_USDC.symbol, address, decimals: TEST_USDC.decimals, minimum: 1_000_000n, feeBps: 100n, minFee: 500_000n, maxFee: 50_000_000n };
}

/** The stack's own test USDC: same fee settings as real USDC. */
export const TEST_USDC = { name: "Zenland Test USDC", symbol: "tUSDC", decimals: 6 } as const;
export const TEST_DAO_TOKEN = { name: "Zenland Test DAO", symbol: "tZEN" } as const;

const MOCK_PATHS = {
    MockERC20: "contracts/mocks/MockERC20.sol/MockERC20.json",
    MockDAOToken: "contracts/mocks/MockDAOToken.sol/MockDAOToken.json",
} as const;

function loadMock(name: keyof typeof MOCK_PATHS): { abi: Abi; bytecode: Hex; deployedBytecode: Hex } {
    return JSON.parse(readFileSync(`${CORE}artifacts/${MOCK_PATHS[name]}`, "utf8"));
}

const ABI = parseAbi([
    "function addWhitelistedToken(address token, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee)",
    "function transferOwnership(address newOwner)",
    "function setImplementationSemver(uint256 version, string semver)",
    "function owner() view returns (address)",
    "function treasury() view returns (address)",
    "function feeManager() view returns (address)",
    "function sellerAcceptTime() view returns (uint256)",
    "function agentResponseTime() view returns (uint256)",
    "function escrowImplementations(uint256) view returns (address)",
    "function latestVersion() view returns (uint256)",
    "function SIG_DEPLOYER() view returns (address)",
    "function implementationSemver(uint256) view returns (string)",
    "function eip712Domain() view returns (bytes1, string, string, uint256, address, bytes32, uint256[])",
    "function escrowApiVersion() view returns (uint256)",
    "function getWhitelistedTokens() view returns (address[])",
    "function getTokenConfig(address) view returns ((bool isWhitelisted, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee))",
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)",
    "function daoToken() view returns (address)",
    "function minStablecoinStake() view returns (uint256)",
    "function minDaoTokenStake() view returns (uint256)",
    "function unstakeCooldown() view returns (uint256)",
]);

export interface TestnetStack {
    chain: string;
    chainId: number;
    deployer: Address;
    sigDeployer: Address;
    escrowV2: Address;
    testUsdc: Address;
    /** Only on the Ethereum stand-in (Sepolia), as the registry. */
    testDaoToken?: Address;
    feeManager: Address;
    factoryImpl: Address;
    factory: Address;
    agentRegistryV2?: Address;
    /** Owner of the factory and FeeManager, and the fee treasury: the test key, or on L2s the rehearsal alias. */
    owner: Address;
    /** Whitelisted tokens. */
    tokens: { symbol: string; address: Address; decimals: number }[];
    sellerAcceptTime: bigint;
    /** implementationSemver(2): "2.0.0", or "" on an L2 until the rehearsal proposal sets it. */
    semver: string;
    /** L2s: true once the rehearsal proposal has run there (tUSDC whitelisted, semver set). */
    rehearsed?: boolean;
    /** Block of the factory proxy's creation: where the SDK starts reading events. Known after `send`. */
    startBlock?: bigint;
}

/**
 * Every transaction of the stack, from the test key's nonce 0, and where everything lands. Pure.
 * `owner` is required for an "l2" testnet (the rehearsal timelock's alias) and ignored on the Ethereum stand-in.
 */
export function buildTestnetPlan(net: TestnetConfig, release: Release, deployer: Address = TEST_DEPLOYER, owner?: Address) {
    const l2 = net.role === "l2";
    if (l2 && !owner) throw new Error(`${net.name}: no owner; deploy the rehearsal timelock first (node deploy/v2/rehearsal.ts timelock)`);
    const stackOwner = l2 ? getAddress(owner!) : deployer;
    const txs: PlannedTx[] = [];
    let n = 0;
    const create = (label: string, data: Hex): Address => {
        const creates = createAddress(n, deployer);
        txs.push({ nonce: n++, kind: "create", label, data, creates });
        return creates;
    };
    const call = (label: string, to: Address, data: Hex) => txs.push({ nonce: n++, kind: "call", label, to, data });
    const createX = (label: string, id: bigint, initCode: Hex): Address => {
        const creates = createXAddress(id, initCode, deployer);
        const data = encodeFunctionData({ abi: CREATEX_ABI, functionName: "deployCreate2", args: [createXSalt(id, deployer), initCode] });
        txs.push({ nonce: n++, kind: "createx", label, to: CREATEX, data, creates });
        return creates;
    };

    const sigDeployer = createX("Erc6492Deployer (CreateX)", SALT_ID.Erc6492Deployer, release.Erc6492Deployer.bytecode);
    const escrowV2 = createX("EscrowImplementationV2 = escrow version 2 (CreateX)", SALT_ID.EscrowImplementationV2, release.EscrowImplementationV2.bytecode);
    const erc20 = loadMock("MockERC20");
    const testUsdc = create(`${TEST_USDC.symbol}: test USDC anyone can mint`, encodeDeployData({ abi: erc20.abi, bytecode: erc20.bytecode, args: [TEST_USDC.name, TEST_USDC.symbol, TEST_USDC.decimals] }));
    let testDaoToken: Address | undefined;
    if (!l2) {
        const daoMock = loadMock("MockDAOToken");
        testDaoToken = create(`${TEST_DAO_TOKEN.symbol}: test DAO token anyone can mint`, encodeDeployData({ abi: daoMock.abi, bytecode: daoMock.bytecode, args: [TEST_DAO_TOKEN.name, TEST_DAO_TOKEN.symbol] }));
    }
    const feeManager = create(
        l2 ? `FeeManager(test key, treasury ${stackOwner} = rehearsal alias)` : "FeeManager(test key, treasury test key)",
        encodeDeployData({ abi: release.FeeManager.abi, bytecode: release.FeeManager.bytecode, args: [deployer, stackOwner] }),
    );
    // On L2s tUSDC is whitelisted by the rehearsal proposal, through the bridge.
    const tokens: TokenConfig[] = l2 ? [...net.tokens] : [...net.tokens, testUsdcConfig(testUsdc)];
    for (const t of tokens) {
        call(`FeeManager.addWhitelistedToken(${t.symbol})`, feeManager, encodeFunctionData({ abi: ABI, functionName: "addWhitelistedToken", args: [t.address, t.minimum, t.feeBps, t.minFee, t.maxFee] }));
    }
    if (l2) call(`FeeManager.transferOwnership(${stackOwner} = rehearsal alias)`, feeManager, encodeFunctionData({ abi: ABI, functionName: "transferOwnership", args: [stackOwner] }));
    const factoryImpl = create("EscrowFactoryV2 implementation (SIG_DEPLOYER = Erc6492Deployer)", encodeDeployData({ abi: release.EscrowFactoryV2.abi, bytecode: release.EscrowFactoryV2.bytecode, args: [sigDeployer] }));
    const init = encodeFunctionData({ abi: release.EscrowFactoryV2.abi, functionName: "initializeFresh", args: [feeManager, stackOwner, escrowV2, net.sellerAcceptTime] });
    const factory = create(
        `ERC1967Proxy(factory implementation, initializeFresh(FeeManager, ${l2 ? "rehearsal alias" : "test key"}, escrow v2, ${net.sellerAcceptTime} s))`,
        encodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, args: [factoryImpl, init] }),
    );
    txs[txs.length - 1].kind = "proxy";
    let agentRegistryV2: Address | undefined;
    if (!l2) {
        call(`factory.setImplementationSemver(${V2_VERSION}, "2.0.0")`, factory, encodeFunctionData({ abi: ABI, functionName: "setImplementationSemver", args: [V2_VERSION, "2.0.0"] }));
        agentRegistryV2 = create(`AgentRegistryV2(test key, ${TEST_DAO_TOKEN.symbol}, FeeManager)`, encodeDeployData({ abi: release.AgentRegistryV2.abi, bytecode: release.AgentRegistryV2.bytecode, args: [deployer, testDaoToken!, feeManager] }));
    }

    const stack: TestnetStack = {
        chain: net.name,
        chainId: net.chainId,
        deployer,
        sigDeployer,
        escrowV2,
        testUsdc,
        ...(testDaoToken ? { testDaoToken } : {}),
        feeManager,
        factoryImpl,
        factory,
        ...(agentRegistryV2 ? { agentRegistryV2 } : {}),
        owner: stackOwner,
        tokens: tokens.map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals })),
        sellerAcceptTime: net.sellerAcceptTime,
        semver: l2 ? "" : "2.0.0",
    };
    return { chainId: net.chainId, mode: "testnet" as const, deployer, txs, stack };
}

/** What an L2 stack looks like once the rehearsal proposal ran there: tUSDC whitelisted and the semver label set. */
export function afterRehearsal(stack: TestnetStack): TestnetStack {
    if (stack.tokens.some((t) => t.address === stack.testUsdc)) return { ...stack, semver: "2.0.0", rehearsed: true };
    const t = testUsdcConfig(stack.testUsdc);
    return { ...stack, tokens: [...stack.tokens, { symbol: t.symbol, address: t.address, decimals: t.decimals }], semver: "2.0.0", rehearsed: true };
}

/** Reads every value the stack should have and compares. Read-only. */
export async function checkTestnet(client: PublicClient, stack: TestnetStack, release: Release) {
    const lines: { ok: boolean; what: string; detail: string }[] = [];
    const eq = (a: unknown, b: unknown) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b);
    const read = async <T>(address: Address, functionName: string, args: unknown[] = []): Promise<T | undefined> => {
        try {
            return (await client.readContract({ address, abi: ABI, functionName: functionName as any, args: args as any })) as T;
        } catch {
            return undefined;
        }
    };
    const add = (ok: boolean, what: string, detail = "") => lines.push({ ok, what, detail });
    const expect = (what: string, got: unknown, want: unknown) => add(eq(got, want), what, `${String(got)}${eq(got, want) ? "" : ` (want ${String(want)})`}`);
    const code = (a: Address) => client.getCode({ address: a });
    const slotAddress = async (a: Address, slot: Hex) => {
        const v = await client.getStorageAt({ address: a, slot });
        return v ? getAddress(`0x${v.slice(-40)}`) : undefined;
    };

    expect("chain id", await client.getChainId(), stack.chainId);
    const createX = await code(CREATEX);
    expect("CreateX code hash", createX ? keccak256(createX) : undefined, CREATEX_CODEHASH);
    add(sameRuntime(release.Erc6492Deployer, await code(stack.sigDeployer)), "Erc6492Deployer code is this build's", stack.sigDeployer);
    add(sameRuntime(release.EscrowImplementationV2, await code(stack.escrowV2)), "escrow v2 code is this build's", stack.escrowV2);
    expect("escrow v2 escrowApiVersion()", await read(stack.escrowV2, "escrowApiVersion"), 2n);

    const f = stack.factory;
    add(sameRuntime(release.ERC1967Proxy, await code(f)), "factory proxy code is ERC1967Proxy of this build", f);
    expect("factory implementation (ERC-1967 slot)", await slotAddress(f, IMPLEMENTATION_SLOT), stack.factoryImpl);
    add(sameRuntime(release.EscrowFactoryV2, await code(stack.factoryImpl)), "factory implementation code is EscrowFactoryV2 of this build", stack.factoryImpl);
    expect("factory _initialized", BigInt((await client.getStorageAt({ address: f, slot: INITIALIZABLE_SLOT })) ?? 0) & 0xffffffffffffffffn, 2n);
    expect("factory SIG_DEPLOYER()", await read(f, "SIG_DEPLOYER"), stack.sigDeployer);
    const ownerName = stack.owner === stack.deployer ? "test key" : "rehearsal alias";
    expect(`factory owner() = ${ownerName}`, await read(f, "owner"), stack.owner);
    expect("factory feeManager()", await read(f, "feeManager"), stack.feeManager);
    expect("factory slot 3 empty (v1 agentRegistry, gone since D23)", BigInt((await client.getStorageAt({ address: f, slot: numberToHex(3n, { size: 32 }) })) ?? 0), 0n);
    expect(`factory escrowImplementations(${V2_VERSION})`, await read(f, "escrowImplementations", [V2_VERSION]), stack.escrowV2);
    expect("factory escrowImplementations(1) (no v1)", await read(f, "escrowImplementations", [1n]), "0x0000000000000000000000000000000000000000");
    expect("factory latestVersion()", await read(f, "latestVersion"), V2_VERSION);
    expect("factory slot 2 empty (v1 defaultVersion, gone since D23)", BigInt((await client.getStorageAt({ address: f, slot: numberToHex(2n, { size: 32 }) })) ?? 0), 0n);
    expect(`factory implementationSemver(2)${stack.semver ? "" : " (empty until the rehearsal proposal)"}`, await read(f, "implementationSemver", [V2_VERSION]), stack.semver);
    expect("factory sellerAcceptTime()", await read(f, "sellerAcceptTime"), stack.sellerAcceptTime);
    expect("factory agentResponseTime()", await read(f, "agentResponseTime"), AGENT_RESPONSE_TIME);
    const domain = await read<readonly unknown[]>(f, "eip712Domain");
    expect("EIP-712 domain chain id", domain?.[3], BigInt(stack.chainId));
    expect("EIP-712 domain verifying contract", domain?.[4], f);

    const fm = stack.feeManager;
    add(sameRuntime(release.FeeManager, await code(fm)), "FeeManager code is this build's", fm);
    expect(`FeeManager owner() = ${ownerName}`, await read(fm, "owner"), stack.owner);
    expect(`FeeManager treasury() = ${ownerName}`, await read(fm, "treasury"), stack.owner);
    const listed = ((await read<Address[]>(fm, "getWhitelistedTokens")) ?? []).map((a) => getAddress(a));
    add(listed.length === stack.tokens.length && stack.tokens.every((t) => listed.includes(getAddress(t.address))), `FeeManager tokens are exactly ${stack.tokens.map((t) => t.symbol).join(", ")}`, listed.join(", "));
    for (const t of stack.tokens) {
        const c = await read<{ isWhitelisted: boolean; minimum: bigint; feeBps: bigint; minFee: bigint; maxFee: bigint }>(fm, "getTokenConfig", [t.address]);
        add(!!c && c.isWhitelisted && c.minimum === 1_000_000n && c.feeBps === 100n && c.minFee === 500_000n && c.maxFee === 50_000_000n, `${t.symbol} fee config`, c ? `min ${c.minimum}, ${c.feeBps} bps, fee ${c.minFee}–${c.maxFee}` : "unreadable");
        expect(`${t.symbol} symbol() on-chain`, await read(t.address, "symbol"), t.symbol);
        expect(`${t.symbol} decimals() on-chain`, Number(await read(t.address, "decimals")), t.decimals);
    }
    if (!stack.tokens.some((t) => t.address === stack.testUsdc)) {
        expect(`${TEST_USDC.symbol} symbol() on-chain (not whitelisted until the rehearsal proposal)`, await read(stack.testUsdc, "symbol"), TEST_USDC.symbol);
    }
    if (!stack.agentRegistryV2 || !stack.testDaoToken) {
        const failed = lines.filter((l) => !l.ok).length;
        return { lines, failed, allOk: failed === 0 };
    }
    expect(`${TEST_DAO_TOKEN.symbol} symbol() on-chain`, await read(stack.testDaoToken, "symbol"), TEST_DAO_TOKEN.symbol);

    const r = stack.agentRegistryV2;
    add(sameRuntime(release.AgentRegistryV2, await code(r)), "AgentRegistryV2 code is this build's", r);
    expect("AgentRegistryV2 owner() = test key", await read(r, "owner"), stack.deployer);
    expect("AgentRegistryV2 daoToken()", await read(r, "daoToken"), stack.testDaoToken);
    expect("AgentRegistryV2 feeManager()", await read(r, "feeManager"), stack.feeManager);
    expect("AgentRegistryV2 minStablecoinStake()", await read(r, "minStablecoinStake"), REGISTRY_V2_DEFAULTS.minStablecoinStake);
    expect("AgentRegistryV2 minDaoTokenStake()", await read(r, "minDaoTokenStake"), REGISTRY_V2_DEFAULTS.minDaoTokenStake);
    expect("AgentRegistryV2 unstakeCooldown()", await read(r, "unstakeCooldown"), REGISTRY_V2_DEFAULTS.unstakeCooldown);

    const failed = lines.filter((l) => !l.ok).length;
    return { lines, failed, allOk: failed === 0 };
}

/** The private key from a key file: `{ data: [{ address, private_key }] }` (the format the key was made in) or `{ privateKey }`. */
export function readTestKey(path: string): Hex {
    const j = JSON.parse(readFileSync(path, "utf8"));
    const key = (j.data?.[0]?.private_key ?? j.privateKey) as Hex | undefined;
    if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`no private key in ${path}`);
    return key;
}

// ─────────────────────────────── CLI ───────────────────────────────

async function main() {
    const args = process.argv.slice(2);
    const rpcFlag = args.indexOf("--rpc");
    const rpcOverride = rpcFlag >= 0 ? args.splice(rpcFlag, 2)[1] : undefined;
    const [cmd = "plan", name = "sepolia"] = args;
    const net = TESTNETS[name];
    if (!net) throw new Error(`unknown testnet "${name}" (one of: ${Object.keys(TESTNETS).join(", ")})`);
    const rpc = rpcOverride ?? net.rpc;
    const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await client.getChainId();
    if (MAINNET_CHAIN_IDS.has(chainId) || chainId !== net.chainId) throw new Error(`RPC is on chain ${chainId}, not ${net.name} (${net.chainId}): refused`);

    const release = loadRelease();
    const plan = buildTestnetPlan(net, release, TEST_DEPLOYER, net.role === "l2" ? rehearsalAlias() : undefined);
    const nonce = await client.getTransactionCount({ address: TEST_DEPLOYER, blockTag: "pending" });
    const todo = plan.txs.filter((t) => t.nonce >= nonce);
    const deploymentFile = `${CORE}deploy/deployments/${net.name}-v2.json`;

    if (cmd === "plan" || cmd === "send") {
        console.log(`${net.name} (${net.chainId}) via ${rpcOverride ? "a local RPC" : "its public RPC"}, test key ${TEST_DEPLOYER}, nonce now ${nonce}`);
        for (const t of plan.txs) console.log(`  ${t.nonce < nonce ? "done" : "todo"}  nonce ${String(t.nonce).padStart(2)}  ${t.label}${t.creates ? ` → ${t.creates}` : ""}`);
        if (nonce > plan.txs.length) console.log(`  (test key nonce ${nonce} is past the stack: later transactions are tests)`);
    }
    const previous = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : undefined;
    if (previous?.startBlock) plan.stack.startBlock = BigInt(previous.startBlock);
    if (previous?.rehearsed) plan.stack = afterRehearsal(plan.stack);
    if (cmd === "send") {
        const keyFile = process.env.TESTNET_KEY_FILE;
        if (!keyFile || !existsSync(keyFile)) throw new Error("set TESTNET_KEY_FILE to the test key's JSON file (outside every repo)");
        const account = privateKeyToAccount(readTestKey(keyFile));
        if (getAddress(account.address) !== getAddress(TEST_DEPLOYER)) throw new Error(`key file is for ${account.address}, not the test key`);
        const chain = { id: net.chainId, name: net.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
        const walletClient = createWalletClient({ account, chain, transport: http(rpc) });
        const sent = await executePlan({ ...plan, txs: todo }, { publicClient: client, walletClient: walletClient as any, account }, { log: console.log });
        const fee = sent.reduce((s, x) => s + x.feeWei, 0n);
        console.log(`sent ${sent.length} transactions, gas fees ${Number(fee) / 1e18} ETH`);
        for (const s of sent) console.log(`  nonce ${s.tx.nonce} ${s.hash}`);
        const proxyTx = sent.find((s) => s.tx.kind === "proxy");
        if (proxyTx) plan.stack.startBlock = (await client.getTransactionReceipt({ hash: proxyTx.hash })).blockNumber;
    }
    if (cmd === "send" || cmd === "check") {
        const r = await checkTestnet(client, plan.stack, release);
        for (const l of r.lines) console.log(`  ${l.ok ? "ok  " : "FAIL"}  ${l.what}${l.detail ? `: ${l.detail}` : ""}`);
        console.log(`${net.name}: ${r.failed} failed, ${r.lines.length - r.failed} ok`);
        if (r.allOk && !rpcOverride) {
            writeFileSync(deploymentFile, toJson(plan.stack) + "\n");
            console.log(`addresses → deploy/deployments/${net.name}-v2.json`);
        }
        process.exit(r.allOk ? 0 : 1);
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
