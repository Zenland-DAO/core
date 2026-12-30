/**
 * @fileoverview The fresh mainnet stack's planner (v2-plan F2, decisions Z19, Z21): a new deploy key, a new DAO's
 * timelock, FeeManagerV2 everywhere, AgentRegistryV2 on Ethereum, the proxy at MAINNET_PROXY_NONCE on all 4 chains.
 * Synthetic chain states, no network. The forks: DeployV2Fork.test.ts (ZENLAND_FORK=1) and `deploy/v2/dry-run.ts`.
 *
 * Rules pinned here:
 * - Nothing is planned or sent while a launch value is missing (mainnet-launch.json), and the old v1 profile is retired.
 * - Every chain: same CreateX addresses, the proxy exactly at the profile's proxy nonce = the profile's factoryProxy,
 *   owner/treasury = timelock (Ethereum) / its alias (Arbitrum, Base) / the Fx receiver (Polygon), FeeManagerV2 code.
 * - Ethereum: AgentRegistryV2(new timelock, new DAO token, the fresh FeeManagerV2), its launch values as DAO actions.
 * - "upgrade" (testnet stacks only now): version 2 is registered by what it is, not by `_initialized` (AU14-N1).
 * - The executor refuses a fresh plan that doesn't say its proxy nonce.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeDeployData, decodeFunctionData, getAddress, getContractAddress, zeroAddress, type Address, type Hex } from "viem";
import {
    CHAINS,
    CREATEX_CODEHASH,
    MAINNET_PROXY_NONCE,
    TESTNET_CHAINS,
    V1_CHAINS,
    V1_MAINNET,
    mainnetChains,
    mainnetProfile,
    readLaunch,
    type ChainConfig,
} from "../../../deploy/v2/config.ts";
import { l1ToL2Alias } from "../../../deploy/governance/crossChain.ts";
import { ExecutionStopped, executePlan } from "../../../deploy/v2/execute.ts";
import { PlanRefused, buildPlan, type Plan } from "../../../deploy/v2/plan.ts";
import { deploymentRecord } from "../../../deploy/v2/send.ts";
import { loadRelease } from "../../../deploy/v2/release.ts";
import type { ChainState } from "../../../deploy/v2/state.ts";

const STAND_INS = new URL("../../../deploy/v2/mainnet-stand-ins.json", import.meta.url).pathname;
const launch = readLaunch(STAND_INS);
const profile = mainnetProfile(launch);
const chains = mainnetChains(profile);
// `hardhat test` builds the default profile: same logic, other bytes than production.
const release = loadRelease({ requireProduction: false, deployer: profile.deployer });
const create = (nonce: number) => getContractAddress({ from: profile.deployer, nonce: BigInt(nonce) });

function empty(chain: ChainConfig, over: Partial<ChainState> = {}): ChainState {
    return { chainId: chain.chainId, nonce: 0, createXCodeHash: CREATEX_CODEHASH, proxy: { hasCode: false }, unknown: [], ...over };
}

function deployArgs(plan: Plan, nonce: number, name: "FeeManagerV2" | "AgentRegistryV2" | "FxGovernanceReceiver") {
    const tx = plan.txs.find((t) => t.nonce === nonce)!;
    return decodeDeployData({ abi: release[name].abi, bytecode: release[name].bytecode, data: tx.data }).args as Address[];
}

describe("fresh mainnet stack: launch values (Z19)", () => {
    it("the committed launch file holds the W35 key and the Zenland DAO made with DAOLand on 2026-12-30", () => {
        const p = CHAINS.ethereum.profile;
        assert.equal(p.missing, undefined);
        assert.equal(p.deployer, "0xfAD43DAe3D70C45872aD32CF5EF7F39f9Ee44e52");
        assert.equal(p.timelock, "0x9f1B5742e1B21747015B9d022C1A62ab287E9a66");
        assert.equal(p.governor, "0x773FDee50C28B189Aa29734a83627fE498d75Cd9");
        assert.equal(p.daoToken, "0xF74FD4A1556710384E4b6DBC6b355e9D82457877");
        assert.notEqual(getAddress(p.deployer), getAddress(V1_MAINNET.deployer), "Z19: not the v1 deployer");
    });

    it("nothing is planned while the DAO is missing from the launch file", () => {
        const noDao = mainnetChains(mainnetProfile({ ...readLaunch(), timelock: null, governor: null, daoToken: null }));
        for (const c of Object.values(noDao)) {
            assert.deepEqual(c.profile.missing, ["timelock", "daoToken"]);
            assert.throws(() => buildPlan(empty(c), c, loadRelease({ requireProduction: false, deployer: c.profile.deployer })), /launch values not filled in yet: timelock, daoToken/);
        }
    });

    it("the v1 profile is a retired record (the live factory is never upgraded)", () => {
        assert.match(V1_MAINNET.retired ?? "", /Z19/);
        for (const c of Object.values(V1_CHAINS)) assert.equal(c.profile, V1_MAINNET);
        assert.equal(V1_CHAINS.ethereum.mode, "upgrade");
    });

    it("stand-ins: one proxy address on all 4 chains, at the fresh key's proxy nonce; every chain fresh, FeeManagerV2", () => {
        assert.equal(profile.missing, undefined);
        assert.equal(profile.proxyNonce, MAINNET_PROXY_NONCE);
        assert.equal(profile.factoryProxy, create(MAINNET_PROXY_NONCE));
        assert.equal(profile.timelockAlias, l1ToL2Alias(profile.timelock));
        assert.equal(profile.feeManager, "FeeManagerV2");
        assert.notEqual(getAddress(profile.deployer), getAddress(V1_MAINNET.deployer), "Z19: not the v1 deployer");
        for (const c of Object.values(chains)) {
            assert.equal(c.mode, "fresh");
            assert.equal(c.scanFromNonce, 0);
            assert.equal(c.profile, profile);
        }
        assert.equal(chains.ethereum.owner, profile.timelock);
        assert.equal(chains.arbitrum.owner, profile.timelockAlias);
        assert.equal(chains.base.owner, profile.timelockAlias);
        assert.equal(chains.polygon.owner, "fx-receiver");
        assert.equal(chains.ethereum.agentRegistry, true);
        assert.ok(!chains.arbitrum.agentRegistry && !chains.base.agentRegistry && !chains.polygon.agentRegistry);
        // Same tokens and accept times as decided (Z10, Z13).
        for (const n of ["ethereum", "arbitrum", "base", "polygon"] as const) {
            assert.deepEqual(chains[n].tokens, V1_CHAINS[n].tokens);
            assert.equal(chains[n].sellerAcceptTime, V1_CHAINS[n].sellerAcceptTime);
        }
    });
});

describe("fresh mainnet stack: plans from nonce 0", () => {
    it("Ethereum: CreateX ×2, FeeManagerV2, tokens, hand-over, factory, registry, fillers, proxy at the proxy nonce", () => {
        const plan = buildPlan(empty(chains.ethereum), chains.ethereum, release);
        assert.deepEqual(plan.txs.map((t) => t.nonce), [...Array(MAINNET_PROXY_NONCE + 1).keys()]);
        assert.deepEqual(plan.txs.map((t) => t.kind), ["createx", "createx", "create", "call", "call", "call", "create", "create", "filler", "filler", "proxy"]);
        assert.equal(plan.proxyNonce, MAINNET_PROXY_NONCE);
        assert.equal(plan.txs.at(-1)!.creates, profile.factoryProxy);
        assert.equal(plan.addresses.factoryProxy, profile.factoryProxy);

        // FeeManagerV2(deployer, treasury = timelock): FeeManagerV2's own bytes, not v1's.
        assert.ok(plan.txs[2].data.startsWith(release.FeeManagerV2.bytecode));
        assert.deepEqual(deployArgs(plan, 2, "FeeManagerV2"), [profile.deployer, profile.timelock]);
        assert.equal(plan.addresses.feeManager, create(2));

        // AgentRegistryV2(new timelock, new DAO token, the fresh FeeManagerV2), not the v1 stack's.
        assert.equal(plan.txs[7].label, "AgentRegistryV2(timelock, DAO token, FeeManager)");
        assert.deepEqual(deployArgs(plan, 7, "AgentRegistryV2"), [profile.timelock, launch.daoToken, create(2)]);
        assert.equal(plan.addresses.registryV2, create(7));

        // initializeFresh(FeeManagerV2, timelock, escrow v2, 1 hour) with the factory implementation at nonce 6.
        const proxy = plan.txs.at(-1)!;
        const { args } = decodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, data: proxy.data });
        const [impl, init] = args as [Address, Hex];
        assert.equal(impl, create(6));
        const call = decodeFunctionData({ abi: release.EscrowFactoryV2.abi, data: init });
        assert.equal(call.functionName, "initializeFresh");
        assert.deepEqual(call.args, [create(2), profile.timelock, release.escrowV2, 3600n]);

        // Then the new DAO: the registry's launch minimum ($10) and the optional label; no upgrade.
        const sigs = plan.daoActions.map((a) => `${a.target}.${a.signature}`);
        assert.deepEqual(sigs, [`${profile.factoryProxy}.setImplementationSemver(uint256,string)`, `${create(7)}.setMinStablecoinStake(uint256)`]);
        assert.equal(plan.daoActions[1].args[0], 10n * 10n ** 18n);
    });

    it("Polygon: the receiver (FxChild, new timelock) first; it owns and is the treasury", () => {
        const plan = buildPlan(empty(chains.polygon), chains.polygon, release);
        assert.equal(plan.txs.length, MAINNET_PROXY_NONCE + 1);
        assert.deepEqual(deployArgs(plan, 2, "FxGovernanceReceiver"), [chains.polygon.fxChild, profile.timelock]);
        assert.equal(plan.addresses.owner, create(2));
        assert.deepEqual(deployArgs(plan, 3, "FeeManagerV2"), [profile.deployer, create(2)]);
        assert.equal(plan.addresses.registryV2, undefined);
        assert.equal(plan.txs.at(-1)!.creates, profile.factoryProxy);
    });

    it("Arbitrum and Base: owner the new timelock's alias; the same proxy address", () => {
        for (const c of [chains.arbitrum, chains.base]) {
            const plan = buildPlan(empty(c), c, release);
            assert.equal(plan.txs.at(-1)!.nonce, MAINNET_PROXY_NONCE);
            assert.equal(plan.txs.at(-1)!.creates, profile.factoryProxy);
            assert.equal(plan.addresses.owner, profile.timelockAlias);
            assert.deepEqual(deployArgs(plan, 2, "FeeManagerV2"), [profile.deployer, profile.timelockAlias]);
            assert.equal(plan.txs.filter((t) => t.kind === "create" && t.label.startsWith("AgentRegistryV2")).length, 0);
        }
    });

    it("refuses a chain whose fresh key already passed the proxy nonce without the proxy (address lost)", () => {
        assert.throws(() => buildPlan(empty(chains.base, { nonce: MAINNET_PROXY_NONCE + 1 }), chains.base, release), PlanRefused);
        assert.throws(() => buildPlan(empty(chains.base, { nonce: MAINNET_PROXY_NONCE + 1 }), chains.base, release), /address is lost/);
    });

    it("Ethereum's record carries both SDK start blocks: the proxy's and the registry's (sdk fill-deployments.ts, F4)", () => {
        const plan = buildPlan(empty(chains.ethereum), chains.ethereum, release);
        const rows = plan.txs.map((t, i) => ({ nonce: t.nonce, kind: t.kind, label: t.label, hash: "0x03" as Hex, block: 900n + BigInt(i) }));
        const first = deploymentRecord(chains.ethereum, plan, rows.slice(0, 8)); // stopped right after the registry
        assert.equal(first.agentRegistryV2StartBlock, "907");
        assert.equal(first.factoryStartBlock, undefined);
        const done = deploymentRecord(chains.ethereum, plan, rows.slice(8), JSON.parse(JSON.stringify(first)));
        assert.equal(done.factory, profile.factoryProxy);
        assert.equal(done.agentRegistryV2, create(7));
        assert.equal(done.agentRegistryV2StartBlock, "907");
        assert.equal(done.factoryStartBlock, String(900 + MAINNET_PROXY_NONCE));
        const base = deploymentRecord(chains.base, buildPlan(empty(chains.base), chains.base, release), rows);
        assert.equal("agentRegistryV2StartBlock" in base, false);
    });

    it("resumes: with the proxy in place nothing is sent", () => {
        const plan = buildPlan(empty(chains.arbitrum, { nonce: MAINNET_PROXY_NONCE + 1, proxy: { hasCode: true, implementation: create(5) } }), chains.arbitrum, release);
        assert.equal(plan.txs.length, 0);
    });
});

describe("upgrade path (testnet stacks only since Z19): version 2 by what it is (AU14-N1)", () => {
    const chain = TESTNET_CHAINS.sepolia;
    const rel = loadRelease({ requireProduction: false, deployer: chain.profile.deployer });
    const done = (version2: Address | undefined, initialized: bigint): ChainState => ({
        chainId: chain.chainId,
        nonce: 50,
        createXCodeHash: CREATEX_CODEHASH,
        sigDeployer: { address: rel.sigDeployer },
        escrowV2: { address: rel.escrowV2 },
        factoryImpl: { address: "0x00000000000000000000000000000000000000f1", nonce: 46 },
        registryV2: { address: "0x00000000000000000000000000000000000000f2", nonce: 47 },
        proxy: { hasCode: true, implementation: chain.profile.ethereum!.factoryImplV1, initialized, version2 },
        unknown: [],
    });
    const registers = (p: Plan) => p.daoActions.some((a) => a.signature.startsWith("registerImplementation"));

    it("none registered → register, even if _initialized is already 2", () => {
        assert.ok(registers(buildPlan(done(zeroAddress, 1n), chain, rel)));
        assert.ok(registers(buildPlan(done(zeroAddress, 2n), chain, rel)));
    });

    it("this build's escrow v2 registered → no register, even if _initialized is 1", () => {
        assert.ok(!registers(buildPlan(done(rel.escrowV2, 1n), chain, rel)));
    });

    it("another escrow registered as version 2 → refused (the DAO decides)", () => {
        assert.throws(() => buildPlan(done("0x00000000000000000000000000000000000000aa", 1n), chain, rel), /version 2 is .* not this build's escrow v2/);
    });
});

describe("executor: a fresh plan must carry its proxy nonce", () => {
    it("refuses one without, before sending anything", async () => {
        const plan = buildPlan(empty(chains.base), chains.base, release);
        delete (plan as Partial<Plan>).proxyNonce;
        const sent: unknown[] = [];
        const publicClient: any = {
            getChainId: async () => chains.base.chainId,
            getTransactionCount: async () => 0,
            getCode: async () => undefined,
            call: async () => ({ data: "0x" }),
            estimateGas: async () => 100_000n,
            waitForTransactionReceipt: async () => ({ status: "success", gasUsed: 1n, effectiveGasPrice: 1n }),
        };
        const walletClient: any = { sendTransaction: async (tx: unknown) => (sent.push(tx), "0x01") };
        await assert.rejects(executePlan(plan, { publicClient, walletClient }), ExecutionStopped);
        assert.equal(sent.length, 0);
    });
});
