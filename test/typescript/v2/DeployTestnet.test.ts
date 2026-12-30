/**
 * @fileoverview The testnet stack (deploy/v2/testnet.ts, v2-plan step 8): its fixed plan from the test key's nonce 0,
 * the addresses it promises, and what each transaction carries. No network. The real thing ran on Sepolia
 * (deploy/deployments/sepolia-v2.json); `node deploy/v2/testnet.ts check` reads it back.
 */

import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeDeployData, decodeFunctionData, getAddress, parseAbi, sliceHex, type Address, type Hex } from "viem";
import { CREATEX, DEPLOYER } from "../../../deploy/v2/config.ts";
import { CREATEX_ABI } from "../../../deploy/v2/plan.ts";
import { createAddress, loadRelease } from "../../../deploy/v2/release.ts";
import { l1ToL2Alias } from "../../../deploy/governance/crossChain.ts";
import { TESTNETS, TEST_DEPLOYER, afterRehearsal, buildTestnetPlan } from "../../../deploy/v2/testnet.ts";

const release = loadRelease({ requireProduction: false });
const sepolia = TESTNETS.sepolia;
const plan = buildTestnetPlan(sepolia, release);
const FM_ABI = parseAbi([
    "function addWhitelistedToken(address token, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee)",
    "function transferOwnership(address newOwner)",
]);

describe("deploy/v2/testnet.ts", () => {
    it("uses the test key, never the mainnet deployer, and nonces 0..N in order", () => {
        assert.notEqual(getAddress(TEST_DEPLOYER), getAddress(DEPLOYER));
        assert.equal(plan.deployer, TEST_DEPLOYER);
        assert.deepEqual(plan.txs.map((t) => t.nonce), plan.txs.map((_, i) => i));
        assert.equal(plan.mode, "testnet");
    });

    it("every CREATE lands at the test key's address for its nonce", () => {
        for (const t of plan.txs.filter((t) => t.kind === "create" || t.kind === "proxy")) {
            assert.equal(t.creates, createAddress(t.nonce, TEST_DEPLOYER), t.label);
        }
    });

    it("CreateX salts belong to the test key (so only it can deploy there, on any testnet)", () => {
        for (const t of plan.txs.filter((t) => t.kind === "createx")) {
            assert.equal(t.to, CREATEX);
            const { args } = decodeFunctionData({ abi: CREATEX_ABI, data: t.data });
            const salt = args[0] as Hex;
            assert.equal(getAddress(sliceHex(salt, 0, 20)), getAddress(TEST_DEPLOYER));
            assert.equal(sliceHex(salt, 20, 21), "0x00");
        }
        assert.notEqual(plan.stack.escrowV2, release.escrowV2, "not mainnet's escrow v2 address");
    });

    it("the proxy is created and initialised in one transaction with the stack's own addresses", () => {
        const tx = plan.txs.find((t) => t.kind === "proxy")!;
        assert.equal(tx.creates, plan.stack.factory);
        const { args } = decodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, data: tx.data });
        const [impl, init] = args as [Address, Hex];
        assert.equal(impl, plan.stack.factoryImpl);
        const call = decodeFunctionData({ abi: release.EscrowFactoryV2.abi, data: init });
        assert.equal(call.functionName, "initializeFresh");
        assert.deepEqual(call.args, [plan.stack.feeManager, TEST_DEPLOYER, plan.stack.escrowV2, 3600n]);
    });

    it("whitelists Circle's USDC and the test USDC with mainnet's fee settings", () => {
        const calls = plan.txs.filter((t) => t.kind === "call" && t.to === plan.stack.feeManager).map((t) => decodeFunctionData({ abi: FM_ABI, data: t.data }).args);
        assert.deepEqual(calls, [
            [sepolia.tokens[0].address, 1_000_000n, 100n, 500_000n, 50_000_000n],
            [plan.stack.testUsdc, 1_000_000n, 100n, 500_000n, 50_000_000n],
        ]);
    });

    it("the registry is owned by the test key and stakes the test DAO token", () => {
        const tx = plan.txs.find((t) => t.creates === plan.stack.agentRegistryV2)!;
        const { args } = decodeDeployData({ abi: release.AgentRegistryV2.abi, bytecode: release.AgentRegistryV2.bytecode, data: tx.data });
        assert.deepEqual(args, [TEST_DEPLOYER, plan.stack.testDaoToken, plan.stack.feeManager]);
    });

    it("is pure: the same plan twice", () => {
        assert.deepEqual(buildTestnetPlan(sepolia, release).txs, plan.txs);
    });

    it("still plans the addresses live on Sepolia (deploy/deployments/sepolia-v2.json)", () => {
        const live = JSON.parse(readFileSync(new URL("../../../deploy/deployments/sepolia-v2.json", import.meta.url), "utf8"));
        // CREATE addresses depend only on the nonce, so they still match. The CreateX ones (sigDeployer, escrowV2)
        // depend on the exact bytes, metadata hash included: the comment-only cleanup of v2-plan C1 changed that hash,
        // so today's build plans new CreateX addresses for them and the live 2026-12-16 ones stay as recorded.
        const keys = ["testUsdc", "testDaoToken", "feeManager", "factoryImpl", "factory", "agentRegistryV2"] as const;
        for (const k of keys) assert.equal(plan.stack[k], getAddress(live[k]), k);
        assert.equal(plan.txs.length, 11, "11 transactions, as sent on 2026-12-16");
    });
});

describe("deploy/v2/testnet.ts on the rehearsal L2s (Arbitrum Sepolia, Base Sepolia)", () => {
    const alias = l1ToL2Alias("0x00000000000000000000000000000000000a11ce");
    for (const name of ["arbitrumSepolia", "baseSepolia"] as const) {
        const net = TESTNETS[name];
        const l2 = buildTestnetPlan(net, release, TEST_DEPLOYER, alias);

        it(`${name}: refuses to plan without the rehearsal timelock's alias`, () => {
            assert.throws(() => buildTestnetPlan(net, release), /rehearsal timelock first/);
        });

        it(`${name}: owned as mainnet's L2s are: factory, FeeManager and treasury = the alias; 7 days (Z13)`, () => {
            assert.equal(l2.stack.owner, alias);
            const proxy = l2.txs.find((t) => t.kind === "proxy")!;
            const { args } = decodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, data: proxy.data });
            const init = decodeFunctionData({ abi: release.EscrowFactoryV2.abi, data: (args as [Address, Hex])[1] });
            assert.deepEqual(init.args, [l2.stack.feeManager, alias, l2.stack.escrowV2, 7n * 86400n]);
            const fm = l2.txs.find((t) => t.creates === l2.stack.feeManager)!;
            assert.deepEqual(decodeDeployData({ abi: release.FeeManager.abi, bytecode: release.FeeManager.bytecode, data: fm.data }).args, [TEST_DEPLOYER, alias]);
            const fmCalls = l2.txs.filter((t) => t.to === l2.stack.feeManager).map((t) => decodeFunctionData({ abi: FM_ABI, data: t.data }));
            assert.deepEqual(fmCalls.map((c) => c.functionName), ["addWhitelistedToken", "transferOwnership"], "Circle USDC only, then hand over");
            assert.deepEqual(fmCalls[1].args, [alias]);
            assert.equal(l2.stack.semver, "", "the semver label is the proposal's");
        });

        it(`${name}: no registry or tZEN (Ethereum only); same CreateX addresses as Sepolia`, () => {
            assert.equal(l2.stack.agentRegistryV2, undefined);
            assert.equal(l2.stack.testDaoToken, undefined);
            assert.equal(l2.stack.escrowV2, plan.stack.escrowV2);
            assert.equal(l2.stack.sigDeployer, plan.stack.sigDeployer);
            assert.ok(!l2.txs.some((t) => t.to === l2.stack.factory), "the test key never calls the factory it doesn't own");
        });

        it(`${name}: after the rehearsal proposal, tUSDC is whitelisted and the semver set`, () => {
            const after = afterRehearsal(l2.stack);
            assert.deepEqual(after.tokens.map((t) => t.symbol), ["USDC", "tUSDC"]);
            assert.equal(after.semver, "2.0.0");
            assert.deepEqual(afterRehearsal(after), after, "idempotent");
        });
    }
});
