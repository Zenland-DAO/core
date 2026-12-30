/**
 * @fileoverview The testnet launch (v2-plan T2/T2b, Z16, Z17): config.ts's TESTNET profile, the mainnet planner run with it, and
 * test-v1.ts's copy of mainnet's v1 stack. No network: synthetic chain states and a synthetic MainnetV1.
 * The live stacks are read back by `node deploy/v2/check-chain.ts sepolia arbitrumSepolia baseSepolia` and
 * `node deploy/v2/test-v1.ts check`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import {
    V1_CHAINS,
    CREATEX_CODEHASH,
    DEPLOYER,
    FACTORY_PROXY,
    FACTORY_PROXY_NONCE,
    MAINNET_CHAIN_IDS,
    TESTNET,
    TESTNET_CHAINS,
    TESTNET_DEPLOYER,
    TESTNET_V1_NONCES,
    TEST_DAO,
    TESTNET_1,
    TESTNET_2,
    TEST_VOTER,
    LARGEST_V1_HOLDER,
    chainByName,
    type ChainConfig,
} from "../../../deploy/v2/config.ts";
import { SEPOLIA_BRIDGE, buildProposal, l1ToL2Alias } from "../../../deploy/governance/crossChain.ts";
import { GAS_MARGIN_PERCENT, senderFor } from "../../../deploy/v2/govern.ts";
import { DEFAULT_URLS, proposalPaths, step9Input, type L2Action } from "../../../deploy/v2/proposal.ts";
import { TEST_DEPLOYER } from "../../../deploy/v2/testnet.ts";
import { CREATEX_ABI, buildPlan } from "../../../deploy/v2/plan.ts";
import { createAddress, createXSalt, loadRelease } from "../../../deploy/v2/release.ts";
import type { ChainState } from "../../../deploy/v2/state.ts";
import { buildV1CopyPlan, stripArgs, type MainnetV1 } from "../../../deploy/v2/test-v1.ts";

const release = loadRelease({ requireProduction: false, deployer: TESTNET_DEPLOYER });

function state(chain: ChainConfig, over: Partial<ChainState> = {}): ChainState {
    return { chainId: chain.chainId, nonce: 0, createXCodeHash: CREATEX_CODEHASH, proxy: { hasCode: false }, unknown: [], ...over };
}

/** Mainnet's v1 as read on 2026-12-17 (seller accept 1 h, registry minimum $10), with stand-in bytes. */
const MAINNET_V1: MainnetV1 = {
    initCode: { feeManager: "0x01", agentRegistryV1: "0x02", escrowV1: "0x03", factoryImplV1: "0x04", factory: "0x05" },
    runtime: { feeManager: "0x", agentRegistryV1: "0x", escrowV1: "0x", factoryImplV1: "0x", factory: "0x" },
    sellerAcceptTime: 3600n,
    agentResponseTime: 7n * 86_400n,
    semver1: "1.0.0",
    registryParams: [10n * 10n ** 18n, 100n * 10n ** 18n, 1000n, 1000n, 20n, 30n * 86_400n],
    usdcFee: { minimum: 1_000_000n, feeBps: 100n, minFee: 500_000n, maxFee: 50_000_000n },
};

describe("testnet launch profile (config.ts TESTNET, v2-plan T2)", () => {
    it("is the deploy key's nonces and the test DAO, never mainnet's", () => {
        assert.equal(TESTNET.factoryProxy, createAddress(FACTORY_PROXY_NONCE, TESTNET_DEPLOYER));
        assert.equal(TESTNET.ethereum.feeManager, createAddress(29, TESTNET_DEPLOYER));
        assert.equal(TESTNET.ethereum.agentRegistryV1, createAddress(30, TESTNET_DEPLOYER));
        assert.equal(TESTNET.ethereum.escrowV1, createAddress(31, TESTNET_DEPLOYER));
        assert.equal(TESTNET.ethereum.factoryImplV1, createAddress(32, TESTNET_DEPLOYER));
        assert.equal(TESTNET.timelock, TEST_DAO.timelock);
        assert.equal(TESTNET.timelockAlias, l1ToL2Alias(TEST_DAO.timelock));
        assert.equal(TESTNET.ethereum.daoToken, TEST_DAO.token);
        assert.notEqual(TESTNET_DEPLOYER, DEPLOYER);
        assert.notEqual(TESTNET.factoryProxy, FACTORY_PROXY);
        // The third testnet launch (Z18): new deploy key and test DAO 3, so nothing collides with the earlier ones.
        for (const old of [TESTNET_1, TESTNET_2]) {
            assert.notEqual(TESTNET_DEPLOYER, old.deployer);
            assert.notEqual(TESTNET.factoryProxy, createAddress(FACTORY_PROXY_NONCE, old.deployer));
            for (const k of ["token", "governor", "timelock"] as const) assert.notEqual(TEST_DAO[k], old.dao[k]);
        }
        assert.equal(TESTNET.deploymentsDir, "testnet-launch-3");
        for (const c of Object.values(TESTNET_CHAINS)) {
            assert.equal(c.profile, TESTNET);
            assert.ok(!MAINNET_CHAIN_IDS.has(c.chainId), c.name);
            assert.equal(chainByName(c.name), c);
        }
        for (const c of Object.values(V1_CHAINS)) assert.equal(c.profile.deployer, DEPLOYER);
        assert.equal(TESTNET_CHAINS.sepolia.mode, "upgrade");
        assert.equal(TESTNET_CHAINS.sepolia.owner, TEST_DAO.timelock);
        assert.equal(TESTNET_CHAINS.arbitrumSepolia.owner, TESTNET.timelockAlias);
        assert.equal(TESTNET_CHAINS.baseSepolia.owner, TESTNET.timelockAlias);
    });

    it("a release made for one deployer is refused for the other's chains", () => {
        const mainnetRelease = loadRelease({ requireProduction: false });
        assert.notEqual(mainnetRelease.escrowV2, release.escrowV2);
        assert.throws(() => buildPlan(state(TESTNET_CHAINS.baseSepolia), TESTNET_CHAINS.baseSepolia, mainnetRelease), /loaded for deployer/);
        assert.throws(() => buildPlan(state(V1_CHAINS.base, { nonce: 3 }), V1_CHAINS.base, release), /loaded for deployer/);
    });

    it("new testnet chains: mainnet's plan with the testnet key, proxy at its nonce 33, owned by the test timelock's alias", () => {
        const chain = TESTNET_CHAINS.arbitrumSepolia;
        const plan = buildPlan(state(chain), chain, release);
        assert.equal(plan.deployer, TESTNET_DEPLOYER);
        assert.equal(plan.txs.length, FACTORY_PROXY_NONCE + 1);
        const proxy = plan.txs.at(-1)!;
        assert.equal(proxy.kind, "proxy");
        assert.equal(proxy.creates, TESTNET.factoryProxy);
        const cx = decodeFunctionData({ abi: CREATEX_ABI, data: plan.txs[0].data });
        assert.equal(cx.args[0], createXSalt(1n, TESTNET_DEPLOYER));
        assert.equal(plan.addresses.owner, TESTNET.timelockAlias);
        assert.equal(plan.addresses.feeManager, createAddress(2, TESTNET_DEPLOYER));
        for (const t of plan.txs.filter((t) => t.kind === "filler")) assert.equal(t.to, TESTNET_DEPLOYER);
    });

    it("Sepolia: Ethereum's 4 transactions after the v1 copy, then the same DAO actions as mainnet's step 9", () => {
        const chain = TESTNET_CHAINS.sepolia;
        const plan = buildPlan(state(chain, { nonce: TESTNET_V1_NONCES, proxy: { hasCode: true } }), chain, release);
        assert.deepEqual(plan.txs.map((t) => t.nonce), [44, 45, 46, 47]);
        assert.equal(plan.addresses.registryV2, createAddress(47, TESTNET_DEPLOYER));
        assert.deepEqual(
            plan.daoActions.map((a) => [a.target, a.signature]),
            [
                [TESTNET.factoryProxy, "upgradeToAndCall(address,bytes)"],
                [TESTNET.factoryProxy, "registerImplementation(uint256,address)"], // D23: no migrateToV2
                [TESTNET.factoryProxy, "setImplementationSemver(uint256,string)"],
                [createAddress(47, TESTNET_DEPLOYER), "setMinStablecoinStake(uint256)"],
            ],
        );
        assert.equal(plan.daoActions[0].args[0], createAddress(46, TESTNET_DEPLOYER));
    });
});

describe("test-v1.ts: Sepolia copy of mainnet's v1", () => {
    it("is TESTNET_V1_NONCES transactions, mainnet's contracts at mainnet's nonces, owned by the test timelock at the end", () => {
        const { txs, copy } = buildV1CopyPlan(MAINNET_V1);
        assert.equal(txs.length, TESTNET_V1_NONCES);
        txs.forEach((t, i) => assert.equal(t.nonce, i));
        assert.ok(txs.slice(0, 29).every((t) => t.kind === "filler" && t.to === TESTNET_DEPLOYER && t.data === "0x"));
        assert.deepEqual(txs.slice(29, 34).map((t) => t.creates), [copy.feeManager, copy.agentRegistryV1, copy.escrowV1, copy.factoryImplV1, copy.factory]);
        assert.equal(txs[33].kind, "proxy");
        assert.equal(copy.factory, TESTNET.factoryProxy);
        // Mainnet's creation code first, then the testnet's arguments.
        assert.ok(txs[31].data === "0x03" && txs[32].data === "0x04");
        assert.ok(txs[29].data.startsWith("0x01") && txs[29].data.toLowerCase().endsWith(TEST_DAO.timelock.slice(2).toLowerCase()));
        const last3 = txs.slice(-3);
        assert.deepEqual(last3.map((t) => t.to), [copy.feeManager, copy.agentRegistryV1, copy.factory]);
        for (const t of last3) assert.ok(t.data.toLowerCase().endsWith(TEST_DAO.timelock.slice(2).toLowerCase()) && t.label.includes("transferOwnership"));
        assert.ok(txs.some((t) => t.label.startsWith("factory.setSellerAcceptTime(3600)")));
        assert.ok(txs.some((t) => t.label.startsWith("AgentRegistry.setMinStablecoinStake(10000000000000000000)")));
    });

    it("refuses when mainnet's settings no longer fit the fixed nonces", () => {
        assert.throws(() => buildV1CopyPlan({ ...MAINNET_V1, agentResponseTime: 3n * 86_400n }), /TESTNET_V1_NONCES/);
    });

    it("cuts mainnet's constructor arguments only when the creating transaction ends with them", () => {
        assert.equal(stripArgs("x", "0xaabbcc0011", "0x0011"), "0xaabbcc");
        assert.throws(() => stripArgs("x", "0xaabbcc0011" as Hex, "0x0012"), /recorded constructor arguments/);
        assert.equal(getAddress(TESTNET_DEPLOYER), TESTNET_DEPLOYER);
    });
});

describe("T3: the test DAO's v2 proposal (proposal.ts / govern.ts --chain sepolia)", () => {
    const opts = { zip: 3, ...DEFAULT_URLS };
    const deployedSepolia = () =>
        buildPlan(
            state(TESTNET_CHAINS.sepolia, {
                nonce: TESTNET_V1_NONCES + 4,
                proxy: { hasCode: true, implementation: TESTNET.ethereum.factoryImplV1, initialized: 1n },
                sigDeployer: { address: release.sigDeployer },
                escrowV2: { address: release.escrowV2 },
                factoryImpl: { address: createAddress(46, TESTNET_DEPLOYER), nonce: 46 },
                registryV2: { address: createAddress(47, TESTNET_DEPLOYER), nonce: 47 },
            }),
            TESTNET_CHAINS.sepolia,
            release,
        );
    const labels: L2Action[] = (["arbitrumSepolia", "baseSepolia"] as const).map((n) => ({
        chain: TESTNET_CHAINS[n],
        target: TESTNET.factoryProxy,
        signature: "setImplementationSemver(uint256,string)",
        args: [2n, "2.0.0"],
    }));

    it("is mainnet's step-9 proposal on the test DAO, plus the version-2 label on both L2s through the Sepolia bridges", () => {
        const input = step9Input(deployedSepolia(), opts, TESTNET_CHAINS.sepolia, labels);
        assert.equal(input.network, "sepolia");
        assert.equal(input.timelock, TEST_DAO.timelock);
        assert.equal(input.title, "ZIP-003 (test): Zenland v2 on Sepolia");
        assert.match(input.summary!, /at least \$10 in a stablecoin and 100 tZEN/);
        assert.doesNotMatch(input.summary!, /11 agents/);
        const p = buildProposal(input);
        assert.deepEqual(p.governor.targets, [
            TESTNET.factoryProxy,
            TESTNET.factoryProxy,
            TESTNET.factoryProxy, // D23: registerImplementation(2) after the plain upgrade
            createAddress(47, TESTNET_DEPLOYER),
            SEPOLIA_BRIDGE.arbitrumInbox,
            SEPOLIA_BRIDGE.baseOptimismPortal,
        ]);
        assert.ok(p.executeValueWei > 0n, "the Arbitrum ticket's gas is attached to execute");
        assert.deepEqual(p.messages.slice(4).map((m) => m.l2.sender), [TESTNET.timelockAlias, TESTNET.timelockAlias]);
        assert.match(p.governor.description, /- sepolia: .*upgradeToAndCall/);
        assert.match(p.governor.description, /- arbitrum sepolia: .*setImplementationSemver/);
        assert.match(p.governor.description, /- base sepolia: .*setImplementationSemver/);
        assert.doesNotMatch(p.governor.description, /- ethereum:/);
    });

    it("without L2 actions it is the same 4 calls as mainnet's; refuses another chain's plan or an L2 of another profile", () => {
        const input = step9Input(deployedSepolia(), opts, TESTNET_CHAINS.sepolia);
        assert.equal(input.actions.length, 4);
        assert.throws(() => step9Input(deployedSepolia(), opts), /upgrade chain/); // a Sepolia plan is not Ethereum's
        assert.throws(() => step9Input(deployedSepolia(), opts, TESTNET_CHAINS.sepolia, [{ ...labels[0], chain: V1_CHAINS.arbitrum }]), /not a new chain/);
        assert.throws(() => step9Input(deployedSepolia(), opts, TESTNET_CHAINS.sepolia, [{ ...labels[0], chain: TESTNET_CHAINS.sepolia }]), /not a new chain/);
    });

    it("govern.ts: on the testnet the run's voting key proposes and votes, the test key queues and executes (Z17)", () => {
        const s = TESTNET_CHAINS.sepolia;
        assert.deepEqual(senderFor(s, "propose"), { from: TEST_VOTER, keyEnv: "TESTNET_VOTER_KEY_FILE" });
        assert.deepEqual(senderFor(s, "vote"), { from: TEST_VOTER, keyEnv: "TESTNET_VOTER_KEY_FILE" });
        assert.deepEqual(senderFor(s, "queue"), { from: TEST_DEPLOYER, keyEnv: "TESTNET_KEY_FILE" });
        assert.deepEqual(senderFor(s, "execute"), { from: TEST_DEPLOYER, keyEnv: "TESTNET_KEY_FILE" });
        for (const cmd of ["propose", "vote", "queue", "execute"] as const) assert.deepEqual(senderFor(V1_CHAINS.ethereum, cmd), { from: DEPLOYER, keyEnv: "DEPLOYER_KEY_FILE" });
        assert.equal(TESTNET.proposer, TEST_VOTER);
        assert.notEqual(TEST_VOTER, LARGEST_V1_HOLDER); // a real holder's address signs nothing in the test (Z17)
        assert.match(proposalPaths("sepolia").json.pathname, /out\/step9-proposal\.sepolia\.json$/);
        assert.match(proposalPaths("ethereum").json.pathname, /out\/step9-proposal\.json$/); // the runbook's file
        assert.ok(GAS_MARGIN_PERCENT >= 150n, "a Base deposit inside execute needs gas above the estimate");
    });
});
