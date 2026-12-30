#!/usr/bin/env node
/**
 * @fileoverview Sepolia copy of mainnet's v1 Zenland stack, owned by the test Zenland DAO (v2-plan step T2, Z16), so
 * the v2 upgrade on Sepolia is the test DAO's vote (step T3), as it will be on mainnet.
 *
 *   node deploy/v2/test-v1.ts plan                                            read-only: mainnet's values, what is left
 *   DEPLOYER_KEY_FILE=<testnet deploy key json> node deploy/v2/test-v1.ts send [--rpc <anvil fork of Sepolia>]
 *   node deploy/v2/test-v1.ts check [--rpc <url>]                             read-only: every value against mainnet
 *
 * Then Ethereum's v2 path runs on top of it: `node deploy/v2/send.ts sepolia` (config.ts TESTNET_CHAINS).
 *
 * Rules this file encodes:
 * - **Mainnet's exact bytes.** Each contract's creation code is taken from its mainnet creating transaction
 *   (deploy/deployments/ethereum.json), with mainnet's constructor arguments cut off (checked equal to the recorded
 *   ones) and the testnet's appended. `check` compares the runtime code with mainnet's (the contract's own address, a
 *   UUPS immutable, swapped).
 * - **Mainnet's nonces.** Fillers 0–28, then FeeManager 29, AgentRegistry 30, EscrowImplementation 31, factory
 *   implementation 32, proxy 33 (= TESTNET.factoryProxy, the v2 proxy's address on Arbitrum/Base Sepolia too), then
 *   the settings and the hand-over at 34–43. Exactly TESTNET_V1_NONCES transactions, or it refuses to plan.
 * - **Mainnet's settings, read live:** seller accept time, agent response time, semver "1.0.0", the registry's six
 *   parameters, the fee config (mainnet USDC's config for Circle's Sepolia USDC). FeeManager treasury = test timelock.
 * - **Ends as on mainnet:** FeeManager, AgentRegistry and factory owned by the test timelock; the deploy key keeps
 *   nothing. The registry's DAO token is the test ZEN of step T1.
 * - Only Sepolia; the testnet deploy key never signs on a mainnet chain. Resumable from the live nonce: nothing else
 *   may be sent from the key before this is complete. Record: deploy/deployments/<TESTNET.deploymentsDir>/sepolia-v1.json.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    encodeAbiParameters,
    encodeFunctionData,
    getAddress,
    http,
    parseAbi,
    parseAbiParameters,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { V1_CHAINS, ETHEREUM_EXISTING, FACTORY_PROXY, FACTORY_PROXY_NONCE, MAINNET_CHAIN_IDS, TESTNET, TESTNET_CHAINS, TESTNET_V1_NONCES, type TokenConfig } from "./config.ts";
import { executePlan } from "./execute.ts";
import { toJson, type PlannedTx } from "./plan.ts";
import { createAddress } from "./release.ts";
import { loadDeployerAccount } from "./send.ts";
import { IMPLEMENTATION_SLOT } from "./state.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));
/** The active testnet launch's record (config.ts TESTNET.deploymentsDir; the first launch's stays in testnet-launch/). */
export const V1_COPY_FILE = `${CORE}deploy/deployments/${TESTNET.deploymentsDir}/sepolia-v1.json`;
const ETHEREUM_RPC = process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
const SEPOLIA = TESTNET_CHAINS.sepolia;
const ZERO: Address = "0x0000000000000000000000000000000000000000";

/** Mainnet's v1 contracts, their creating transactions (ethereum.json) and the deployer's nonce for each. */
export const MAINNET_V1 = [
    { key: "feeManager", nonce: 29, address: ETHEREUM_EXISTING.feeManager, tx: "0x51ad4ff563a3ba85801dbf07fb48129dc19ffb91e04ac5fdd53e75b2160e0681", args: "address, address" },
    { key: "agentRegistryV1", nonce: 30, address: ETHEREUM_EXISTING.agentRegistryV1, tx: "0xf28f8e0a04319a17530ecbcbed5b3bc3f42adb18f6a61adbdaf211977cf3d9d8", args: "address, address, address" },
    { key: "escrowV1", nonce: 31, address: ETHEREUM_EXISTING.escrowV1, tx: "0x91d0c96c36fd59ed79402a300dc9fe5737ccdc0b60a58b435bbf2a967d1b0acb", args: "" },
    { key: "factoryImplV1", nonce: 32, address: ETHEREUM_EXISTING.factoryImplV1, tx: "0xe752e1df753d61162a9b303f33719f29890032e2f31478d6cabc6e35bf46ac9a", args: "" },
    { key: "factory", nonce: 33, address: FACTORY_PROXY, tx: "0xc13b690a2bd69d7599f9ec07688289878fcc3bf105dbe3abd32dcc70185db6be", args: "address, bytes" },
] as const;
type V1Key = (typeof MAINNET_V1)[number]["key"];

const ABI = parseAbi([
    "function initialize(address agentRegistry, address feeManager, address owner)",
    "function setEscrowFactory(address factory)",
    "function registerImplementation(uint256 version, address implementation)",
    "function setDefaultVersion(uint256 version)",
    "function setImplementationSemver(uint256 version, string semver)",
    "function setSellerAcceptTime(uint256 acceptTime)",
    "function setAgentResponseTime(uint256 responseTime)",
    "function addWhitelistedToken(address token, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee)",
    "function transferOwnership(address newOwner)",
    "function setMinStablecoinStake(uint256)",
    "function setMinDaoTokenStake(uint256)",
    "function setMaxAssignmentFeeBps(uint256)",
    "function setMaxDisputeFeeBps(uint256)",
    "function setMavMultiplier(uint256)",
    "function setUnstakeCooldown(uint256)",
    "function owner() view returns (address)",
    "function treasury() view returns (address)",
    "function feeManager() view returns (address)",
    "function agentRegistry() view returns (address)",
    "function escrowFactory() view returns (address)",
    "function daoToken() view returns (address)",
    "function sellerAcceptTime() view returns (uint256)",
    "function agentResponseTime() view returns (uint256)",
    "function defaultVersion() view returns (uint256)",
    "function latestVersion() view returns (uint256)",
    "function escrowImplementations(uint256) view returns (address)",
    "function implementationSemver(uint256) view returns (string)",
    "function getParameters() view returns (uint256, uint256, uint256, uint256, uint256, uint256)",
    "function getWhitelistedTokens() view returns (address[])",
    "function getTokenConfig(address) view returns ((bool isWhitelisted, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee))",
]);

/** AgentRegistry v1's constructor values (contracts/core/AgentRegistry.sol), in getParameters() order, with setters. */
const REGISTRY_V1_PARAMS = [
    { setter: "setMinStablecoinStake", constructor: 10n ** 18n },
    { setter: "setMinDaoTokenStake", constructor: 100n * 10n ** 18n },
    { setter: "setMaxAssignmentFeeBps", constructor: 1000n },
    { setter: "setMaxDisputeFeeBps", constructor: 1000n },
    { setter: "setMavMultiplier", constructor: 20n },
    { setter: "setUnstakeCooldown", constructor: 30n * 86_400n },
] as const;
/** EscrowFactory v1's `initialize` values. */
const FACTORY_V1_INIT = { sellerAcceptTime: 7n * 86_400n, agentResponseTime: 7n * 86_400n };

// ─────────────────────────────── mainnet's v1, read live ───────────────────────────────

export interface MainnetV1 {
    /** Creation code without constructor arguments, per contract. */
    initCode: Record<V1Key, Hex>;
    /** Runtime code on mainnet, per contract. */
    runtime: Record<V1Key, Hex>;
    sellerAcceptTime: bigint;
    agentResponseTime: bigint;
    semver1: string;
    registryParams: readonly bigint[];
    /** Mainnet USDC's fee config: given to the testnet's USDC. */
    usdcFee: { minimum: bigint; feeBps: bigint; minFee: bigint; maxFee: bigint };
}

export async function readMainnetV1(eth: PublicClient): Promise<MainnetV1> {
    if ((await eth.getChainId()) !== 1) throw new Error("the mainnet RPC is not on chain 1");
    const r = (address: Address, functionName: any, args: any[] = []) => eth.readContract({ address, abi: ABI, functionName, args } as any) as Promise<any>;
    const initCode = {} as Record<V1Key, Hex>;
    const runtime = {} as Record<V1Key, Hex>;
    const mainnetDeployer = V1_CHAINS.ethereum.profile.deployer;
    for (const c of MAINNET_V1) {
        const [tx, receipt] = await Promise.all([retry(() => eth.getTransaction({ hash: c.tx })), retry(() => eth.getTransactionReceipt({ hash: c.tx }))]);
        if (tx.to !== null || !receipt.contractAddress || getAddress(receipt.contractAddress) !== getAddress(c.address)) throw new Error(`${c.key}: ${c.tx} didn't create ${c.address}`);
        if (getAddress(tx.from) !== getAddress(mainnetDeployer) || tx.nonce !== c.nonce) throw new Error(`${c.key}: ${c.tx} is not the deployer's nonce ${c.nonce}`);
        initCode[c.key] = stripArgs(c.key, tx.input, mainnetArgs(c.key));
        runtime[c.key] = (await eth.getCode({ address: c.address }))!;
    }
    const usdc = await r(ETHEREUM_EXISTING.feeManager, "getTokenConfig", [V1_CHAINS.ethereum.tokens[0].address]);
    return {
        initCode,
        runtime,
        sellerAcceptTime: await r(FACTORY_PROXY, "sellerAcceptTime"),
        agentResponseTime: await r(FACTORY_PROXY, "agentResponseTime"),
        semver1: await r(FACTORY_PROXY, "implementationSemver", [1n]),
        registryParams: await r(ETHEREUM_EXISTING.agentRegistryV1, "getParameters"),
        usdcFee: { minimum: usdc.minimum, feeBps: usdc.feeBps, minFee: usdc.minFee, maxFee: usdc.maxFee },
    };
}

/** Public RPCs behind a load balancer sometimes answer "not found" for an old transaction: ask again. */
async function retry<T>(f: () => Promise<T>, tries = 5): Promise<T> {
    for (let i = 1; ; i++) {
        try {
            return await f();
        } catch (e) {
            if (i >= tries) throw e;
            await new Promise((r) => setTimeout(r, 1000 * i));
        }
    }
}

/** The ABI-encoded constructor arguments mainnet's creating transaction carried (deploy/deployments/ethereum.json). */
function mainnetArgs(key: V1Key): Hex {
    const deployer = V1_CHAINS.ethereum.profile.deployer;
    switch (key) {
        case "feeManager":
            return encodeAbiParameters(parseAbiParameters("address, address"), [deployer, V1_CHAINS.ethereum.profile.timelock]);
        case "agentRegistryV1":
            return encodeAbiParameters(parseAbiParameters("address, address, address"), [deployer, ETHEREUM_EXISTING.daoToken, ETHEREUM_EXISTING.feeManager]);
        case "factory":
            return encodeAbiParameters(parseAbiParameters("address, bytes"), [
                ETHEREUM_EXISTING.factoryImplV1,
                encodeFunctionData({ abi: ABI, functionName: "initialize", args: [ETHEREUM_EXISTING.agentRegistryV1, ETHEREUM_EXISTING.feeManager, deployer] }),
            ]);
        default:
            return "0x";
    }
}

/** Cuts `args` off the end of a creation input, refusing if the input doesn't end with exactly them. */
export function stripArgs(what: string, input: Hex, args: Hex): Hex {
    const a = args.slice(2).toLowerCase();
    if (!input.toLowerCase().endsWith(a)) throw new Error(`${what}: mainnet's creating transaction doesn't end with the recorded constructor arguments`);
    return input.slice(0, input.length - a.length) as Hex;
}

// ─────────────────────────────── the copy ───────────────────────────────

export interface V1Copy {
    deployer: Address;
    feeManager: Address;
    agentRegistryV1: Address;
    escrowV1: Address;
    factoryImplV1: Address;
    factory: Address;
    timelock: Address;
    daoToken: Address;
    token: TokenConfig;
}

/** Every transaction of the copy, from the deploy key's nonce 0. Pure. Refuses unless it is TESTNET_V1_NONCES long. */
export function buildV1CopyPlan(m: MainnetV1, profile = TESTNET) {
    const deployer = profile.deployer;
    const at = (n: number) => createAddress(n, deployer);
    const copy: V1Copy = {
        deployer,
        feeManager: at(29),
        agentRegistryV1: at(30),
        escrowV1: at(31),
        factoryImplV1: at(32),
        factory: at(FACTORY_PROXY_NONCE),
        timelock: profile.timelock,
        daoToken: profile.ethereum.daoToken,
        token: { ...SEPOLIA.tokens[0], ...m.usdcFee },
    };
    // The profile's addresses (config.ts) and this plan's must be the same contracts.
    const want = profile.ethereum;
    if (copy.feeManager !== want.feeManager || copy.agentRegistryV1 !== want.agentRegistryV1 || copy.escrowV1 !== want.escrowV1 || copy.factoryImplV1 !== want.factoryImplV1 || copy.factory !== profile.factoryProxy) {
        throw new Error("config.ts TESTNET addresses differ from the copy's nonces");
    }

    const txs: PlannedTx[] = [];
    let n = 0;
    while (n < 29) txs.push({ nonce: n++, kind: "filler", label: "empty transaction to itself (mainnet's deployer had used nonces 0–28)", to: deployer, data: "0x" });
    const create = (label: string, key: V1Key, args: Hex, creates: Address) => txs.push({ nonce: n++, kind: "create", label, data: `${m.initCode[key]}${args.slice(2)}` as Hex, creates });
    const call = (label: string, to: Address, data: Hex) => txs.push({ nonce: n++, kind: "call", label, to, data });

    create("FeeManager(deploy key, treasury test timelock): mainnet's bytes", "feeManager", encodeAbiParameters(parseAbiParameters("address, address"), [deployer, copy.timelock]), copy.feeManager);
    create("AgentRegistry v1(deploy key, test ZEN, FeeManager): mainnet's bytes", "agentRegistryV1", encodeAbiParameters(parseAbiParameters("address, address, address"), [deployer, copy.daoToken, copy.feeManager]), copy.agentRegistryV1);
    create("EscrowImplementation v1: mainnet's bytes", "escrowV1", "0x", copy.escrowV1);
    create("EscrowFactory v1 implementation: mainnet's bytes", "factoryImplV1", "0x", copy.factoryImplV1);
    create(
        "ERC1967Proxy(factory v1, initialize(registry, FeeManager, deploy key)) = the factory, nonce 33: mainnet's bytes",
        "factory",
        encodeAbiParameters(parseAbiParameters("address, bytes"), [copy.factoryImplV1, encodeFunctionData({ abi: ABI, functionName: "initialize", args: [copy.agentRegistryV1, copy.feeManager, deployer] })]),
        copy.factory,
    );
    txs[txs.length - 1].kind = "proxy";

    call("AgentRegistry.setEscrowFactory(factory)", copy.agentRegistryV1, encodeFunctionData({ abi: ABI, functionName: "setEscrowFactory", args: [copy.factory] }));
    call("factory.registerImplementation(1, escrow v1)", copy.factory, encodeFunctionData({ abi: ABI, functionName: "registerImplementation", args: [1n, copy.escrowV1] }));
    call("factory.setDefaultVersion(1)", copy.factory, encodeFunctionData({ abi: ABI, functionName: "setDefaultVersion", args: [1n] }));
    call(`factory.setImplementationSemver(1, "${m.semver1}")`, copy.factory, encodeFunctionData({ abi: ABI, functionName: "setImplementationSemver", args: [1n, m.semver1] }));
    if (m.sellerAcceptTime !== FACTORY_V1_INIT.sellerAcceptTime) {
        call(`factory.setSellerAcceptTime(${m.sellerAcceptTime}) as mainnet`, copy.factory, encodeFunctionData({ abi: ABI, functionName: "setSellerAcceptTime", args: [m.sellerAcceptTime] }));
    }
    if (m.agentResponseTime !== FACTORY_V1_INIT.agentResponseTime) {
        call(`factory.setAgentResponseTime(${m.agentResponseTime}) as mainnet`, copy.factory, encodeFunctionData({ abi: ABI, functionName: "setAgentResponseTime", args: [m.agentResponseTime] }));
    }
    REGISTRY_V1_PARAMS.forEach((p, i) => {
        if (m.registryParams[i] === p.constructor) return;
        call(`AgentRegistry.${p.setter}(${m.registryParams[i]}) as mainnet`, copy.agentRegistryV1, encodeFunctionData({ abi: ABI, functionName: p.setter, args: [m.registryParams[i]] }));
    });
    const t = copy.token;
    call(`FeeManager.addWhitelistedToken(${t.symbol} ${t.address}: mainnet USDC's fee config)`, copy.feeManager, encodeFunctionData({ abi: ABI, functionName: "addWhitelistedToken", args: [t.address, t.minimum, t.feeBps, t.minFee, t.maxFee] }));
    for (const [what, to] of [["FeeManager", copy.feeManager], ["AgentRegistry", copy.agentRegistryV1], ["factory", copy.factory]] as const) {
        call(`${what}.transferOwnership(test timelock)`, to, encodeFunctionData({ abi: ABI, functionName: "transferOwnership", args: [copy.timelock] }));
    }
    if (txs.length !== TESTNET_V1_NONCES) {
        throw new Error(`the copy is ${txs.length} transactions, config.ts TESTNET_V1_NONCES says ${TESTNET_V1_NONCES} (mainnet's settings changed?): update both, nothing sent`);
    }
    return { chainId: SEPOLIA.chainId, mode: "testnet" as const, deployer, txs, copy };
}

/** Reads the copy back and compares it with mainnet's live values and code. Read-only. */
export async function checkV1Copy(client: PublicClient, m: MainnetV1, copy: V1Copy) {
    const lines: { ok: boolean; what: string; detail: string }[] = [];
    const eq = (a: unknown, b: unknown) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b);
    const expect = (what: string, got: unknown, want: unknown) => lines.push({ ok: eq(got, want), what, detail: `${String(got)}${eq(got, want) ? "" : ` (want ${String(want)})`}` });
    const read = async (address: Address, functionName: string, args: unknown[] = []): Promise<any> => {
        try {
            return await client.readContract({ address, abi: ABI, functionName: functionName as any, args: args as any });
        } catch {
            return undefined;
        }
    };

    expect("chain id", await client.getChainId(), SEPOLIA.chainId);
    for (const c of MAINNET_V1) {
        const at = copy[c.key];
        const want = m.runtime[c.key].toLowerCase().split(c.address.slice(2).toLowerCase()).join(at.slice(2).toLowerCase());
        const got = ((await client.getCode({ address: at })) ?? "0x").toLowerCase();
        lines.push({ ok: got === want, what: `${c.key} runtime code = mainnet's (own address swapped)`, detail: at });
    }
    const slot = await client.getStorageAt({ address: copy.factory, slot: IMPLEMENTATION_SLOT });
    expect("factory implementation (ERC-1967 slot)", slot ? getAddress(`0x${slot.slice(-40)}`) : undefined, copy.factoryImplV1);
    expect("factory owner() = test timelock", await read(copy.factory, "owner"), copy.timelock);
    expect("factory feeManager()", await read(copy.factory, "feeManager"), copy.feeManager);
    expect("factory agentRegistry()", await read(copy.factory, "agentRegistry"), copy.agentRegistryV1);
    expect("factory escrowImplementations(1)", await read(copy.factory, "escrowImplementations", [1n]), copy.escrowV1);
    expect("factory escrowImplementations(2) (v2 comes by the vote)", await read(copy.factory, "escrowImplementations", [2n]), ZERO);
    expect("factory defaultVersion()", await read(copy.factory, "defaultVersion"), 1n);
    expect("factory latestVersion()", await read(copy.factory, "latestVersion"), 1n);
    expect("factory implementationSemver(1) = mainnet's", await read(copy.factory, "implementationSemver", [1n]), m.semver1);
    expect("factory sellerAcceptTime() = mainnet's", await read(copy.factory, "sellerAcceptTime"), m.sellerAcceptTime);
    expect("factory agentResponseTime() = mainnet's", await read(copy.factory, "agentResponseTime"), m.agentResponseTime);
    const r = copy.agentRegistryV1;
    expect("AgentRegistry owner() = test timelock", await read(r, "owner"), copy.timelock);
    expect("AgentRegistry daoToken() = test ZEN", await read(r, "daoToken"), copy.daoToken);
    expect("AgentRegistry feeManager()", await read(r, "feeManager"), copy.feeManager);
    expect("AgentRegistry escrowFactory()", await read(r, "escrowFactory"), copy.factory);
    const params = (await read(r, "getParameters")) as bigint[] | undefined;
    expect("AgentRegistry getParameters() = mainnet's", params?.join(","), m.registryParams.join(","));
    const fm = copy.feeManager;
    expect("FeeManager owner() = test timelock", await read(fm, "owner"), copy.timelock);
    expect("FeeManager treasury() = test timelock", await read(fm, "treasury"), copy.timelock);
    expect("FeeManager tokens", ((await read(fm, "getWhitelistedTokens")) ?? []).join(","), copy.token.address);
    const c = await read(fm, "getTokenConfig", [copy.token.address]);
    expect(`${copy.token.symbol} fee config = mainnet USDC's`, c ? `${c.isWhitelisted} ${c.minimum} ${c.feeBps} ${c.minFee} ${c.maxFee}` : undefined, `true ${m.usdcFee.minimum} ${m.usdcFee.feeBps} ${m.usdcFee.minFee} ${m.usdcFee.maxFee}`);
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
    const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await client.getChainId();
    if (MAINNET_CHAIN_IDS.has(chainId) || chainId !== SEPOLIA.chainId) throw new Error(`RPC is on chain ${chainId}, not Sepolia: refused`);

    const m = await readMainnetV1(createPublicClient({ transport: http(ETHEREUM_RPC) }) as PublicClient);
    const plan = buildV1CopyPlan(m);
    const deployer = plan.deployer;
    const nonce = await client.getTransactionCount({ address: deployer, blockTag: "pending" });
    if (cmd === "plan" || cmd === "send") {
        console.log(`Sepolia via ${rpcOverride ? "a local RPC" : "its public RPC"}, testnet deploy key ${deployer}, nonce now ${nonce}`);
        for (const t of plan.txs) {
            if (t.kind === "filler" && t.nonce > 0 && t.nonce < 28) continue;
            console.log(`  ${t.nonce < nonce ? "done" : "todo"}  nonce ${String(t.nonce).padStart(2)}  ${t.label}${t.creates ? ` → ${t.creates}` : ""}${t.kind === "filler" && t.nonce === 0 ? " (… to nonce 28)" : ""}`);
        }
    }
    if (cmd === "send") {
        if (nonce > plan.txs.length) throw new Error(`deploy key nonce ${nonce} is past the copy: nothing to send`);
        const keyFile = process.env.DEPLOYER_KEY_FILE;
        if (!keyFile) throw new Error("set DEPLOYER_KEY_FILE to the testnet deploy key's file (outside every repo)");
        const account = loadDeployerAccount(keyFile, deployer);
        const chain = { id: SEPOLIA.chainId, name: "sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
        const walletClient = createWalletClient({ account, chain, transport: http(rpc) });
        const todo = plan.txs.filter((t) => t.nonce >= nonce);
        const sent = await executePlan({ ...plan, txs: todo }, { publicClient: client, walletClient: walletClient as any, account }, { log: console.log });
        console.log(`sent ${sent.length} transactions, gas fees ${Number(sent.reduce((s, x) => s + x.feeWei, 0n)) / 1e18} ETH`);
        if (!rpcOverride && sent.length) {
            const previous = existsSync(V1_COPY_FILE) ? JSON.parse(readFileSync(V1_COPY_FILE, "utf8")) : { txs: [] };
            const rows = await Promise.all(sent.map(async (s) => ({ nonce: s.tx.nonce, label: s.tx.label, hash: s.hash, block: (await client.getTransactionReceipt({ hash: s.hash })).blockNumber })));
            mkdirSync(`${CORE}deploy/deployments/${TESTNET.deploymentsDir}`, { recursive: true });
            writeFileSync(V1_COPY_FILE, toJson({ chain: "sepolia", chainId: SEPOLIA.chainId, ...plan.copy, txs: [...previous.txs, ...rows.filter((r) => r.label && !r.label.startsWith("empty"))] }) + "\n");
            console.log(`written: deploy/deployments/${TESTNET.deploymentsDir}/sepolia-v1.json`);
        }
    }
    if (cmd === "send" || cmd === "check") {
        const r = await checkV1Copy(client, m, plan.copy);
        for (const l of r.lines) console.log(`  ${l.ok ? "ok  " : "FAIL"}  ${l.what}: ${l.detail}`);
        console.log(`sepolia v1 copy: ${r.failed} failed, ${r.lines.length - r.failed} ok`);
        process.exit(r.allOk ? 0 : 1);
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
