/**
 * @fileoverview Step 2c deploy tooling (deploy/v2): the planner's rules on synthetic chain states, the CreateX salt,
 * the per-chain config (Z9, Z10, Z13), and the executor's guards with stub clients. No network.
 * The real chains are exercised by DeployV2Fork.test.ts (ZENLAND_FORK=1) and `deploy/v2/dry-run.ts`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeDeployData, decodeFunctionData, getAddress, parseAbi, sliceHex, size, type Address, type Hex } from "viem";
import {
    V1_CHAINS,
    CREATEX,
    CREATEX_CODEHASH,
    DEPLOYER,
    ETHEREUM_EXISTING,
    FACTORY_PROXY,
    FACTORY_PROXY_NONCE,
    TIMELOCK,
    TIMELOCK_ALIAS,
    type ChainConfig,
} from "../../../deploy/v2/config.ts";
import { ExecutionStopped, executePlan } from "../../../deploy/v2/execute.ts";
import { CREATEX_ABI, PlanRefused, buildPlan, type Plan } from "../../../deploy/v2/plan.ts";
import { createAddress, createXAddress, createXSalt, loadRelease } from "../../../deploy/v2/release.ts";
import type { ChainState } from "../../../deploy/v2/state.ts";
import { DEFAULT_URLS, Step9Refused, proposalId, step9Input } from "../../../deploy/v2/proposal.ts";
import { buildProposal } from "../../../deploy/governance/crossChain.ts";
import { SendRefused, assertLocalRpc, deploymentRecord, loadDeployerAccount } from "../../../deploy/v2/send.ts";
import { argsModule, constructorArgsFromTx } from "../../../deploy/v2/verify-args.ts";
import { allowedIn } from "../../../deploy/v2/govern.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `hardhat test` builds the default profile: same logic, different escrow v2 address than production.
const release = loadRelease({ requireProduction: false });
const FM_ABI = parseAbi([
    "function addWhitelistedToken(address token, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee)",
    "function transferOwnership(address newOwner)",
]);

function fresh(chain: ChainConfig, over: Partial<ChainState> = {}): ChainState {
    return { chainId: chain.chainId, nonce: 0, createXCodeHash: CREATEX_CODEHASH, proxy: { hasCode: false }, unknown: [], ...over };
}

/** initializeFresh's arguments inside the proxy creation. */
function proxyInit(plan: Plan) {
    const tx = plan.txs.at(-1)!;
    const { args } = decodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, data: tx.data });
    const [impl, init] = args as [Address, Hex];
    const call = decodeFunctionData({ abi: release.EscrowFactoryV2.abi, data: init });
    return { impl, fn: call.functionName, args: call.args as [Address, Address, Address, bigint] };
}

describe("deploy/v2 config (Z9, Z10, Z13, spec §10)", () => {
    it("every address is checksummed and the proxy is the deployer's nonce-33 CREATE", () => {
        for (const c of Object.values(V1_CHAINS)) for (const t of c.tokens) assert.equal(getAddress(t.address), t.address, t.symbol);
        for (const a of [DEPLOYER, FACTORY_PROXY, CREATEX, ...Object.values(ETHEREUM_EXISTING)]) assert.equal(getAddress(a), a);
        assert.equal(createAddress(FACTORY_PROXY_NONCE), FACTORY_PROXY);
    });

    it("tokens: USDC everywhere, USDT on Ethereum/Arbitrum/Polygon, Base USDC only, Polygon native USDC only", () => {
        const symbols = (n: keyof typeof V1_CHAINS) => V1_CHAINS[n].tokens.map((t) => t.symbol);
        assert.deepEqual(symbols("ethereum"), ["USDC", "USDT"]);
        assert.deepEqual(symbols("arbitrum"), ["USDC", "USD₮0"]);
        assert.deepEqual(symbols("base"), ["USDC"]);
        assert.deepEqual(symbols("polygon"), ["USDC", "USDT0"]);
        const polygonUsdc = V1_CHAINS.polygon.tokens[0].address.toLowerCase();
        assert.equal(polygonUsdc, "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359"); // native, not USDC.e 0x2791…4174
        for (const c of Object.values(V1_CHAINS)) {
            for (const t of c.tokens) {
                assert.equal(t.decimals, 6);
                assert.deepEqual([t.minimum, t.feeBps, t.minFee, t.maxFee], [1_000_000n, 100n, 500_000n, 50_000_000n]); // Ethereum's
            }
        }
    });

    it("owners and seller accept time per chain", () => {
        assert.equal(V1_CHAINS.ethereum.owner, TIMELOCK);
        assert.equal(V1_CHAINS.arbitrum.owner, TIMELOCK_ALIAS);
        assert.equal(V1_CHAINS.base.owner, TIMELOCK_ALIAS);
        assert.equal(V1_CHAINS.polygon.owner, "fx-receiver");
        assert.equal(V1_CHAINS.ethereum.sellerAcceptTime, 3600n);
        for (const n of ["arbitrum", "base", "polygon"] as const) assert.equal(V1_CHAINS[n].sellerAcceptTime, 7n * 86400n);
    });
});

describe("deploy/v2 CreateX salt", () => {
    it("is deployer ‖ 0x00 ‖ 11-byte id, and the address depends on id and code only", () => {
        const s = createXSalt(2n);
        assert.equal(size(s), 32);
        assert.equal(getAddress(sliceHex(s, 0, 20)), DEPLOYER);
        assert.equal(sliceHex(s, 20, 21), "0x00"); // no chain id: same address on every chain
        assert.equal(BigInt(sliceHex(s, 21, 32)), 2n);
        assert.notEqual(createXAddress(1n, release.Erc6492Deployer.bytecode), createXAddress(2n, release.Erc6492Deployer.bytecode));
        assert.equal(release.escrowV2, createXAddress(2n, release.EscrowImplementationV2.bytecode));
        assert.throws(() => createXSalt(0n));
        assert.throws(() => createXSalt(2n ** 88n));
    });

    it("loadRelease refuses a non-production build unless told otherwise", () => {
        if (release.profile === "production") assert.doesNotThrow(() => loadRelease());
        else assert.throws(() => loadRelease(), /not the production build/);
    });
});

describe("deploy/v2 planner", () => {
    it("Arbitrum from nonce 0: CreateX ×2, FeeManager + 2 tokens + handover, implementation, fillers, proxy at 33", () => {
        const plan = buildPlan(fresh(V1_CHAINS.arbitrum), V1_CHAINS.arbitrum, release);
        assert.deepEqual(plan.txs.map((t) => t.nonce), Array.from({ length: 34 }, (_, i) => i));
        assert.deepEqual(plan.txs.slice(0, 7).map((t) => t.kind), ["createx", "createx", "create", "call", "call", "call", "create"]);
        assert.equal(plan.txs.filter((t) => t.kind === "filler").length, 26);
        for (const f of plan.txs.filter((t) => t.kind === "filler")) {
            assert.equal(f.to, DEPLOYER);
            assert.equal(f.data, "0x");
        }

        const cx = decodeFunctionData({ abi: CREATEX_ABI, data: plan.txs[1].data });
        assert.equal(plan.txs[1].to, CREATEX);
        assert.deepEqual(cx.args, [createXSalt(2n), release.EscrowImplementationV2.bytecode]);
        assert.equal(plan.txs[1].creates, release.escrowV2);

        const fm = decodeDeployData({ abi: release.FeeManager.abi, bytecode: release.FeeManager.bytecode, data: plan.txs[2].data });
        assert.deepEqual(fm.args, [DEPLOYER, TIMELOCK_ALIAS]); // deployer owns it only while whitelisting; treasury = alias
        assert.equal(plan.addresses.feeManager, createAddress(2));
        const add = decodeFunctionData({ abi: FM_ABI, data: plan.txs[4].data });
        assert.deepEqual(add.args, [V1_CHAINS.arbitrum.tokens[1].address, 1_000_000n, 100n, 500_000n, 50_000_000n]);
        assert.deepEqual(decodeFunctionData({ abi: FM_ABI, data: plan.txs[5].data }).args, [TIMELOCK_ALIAS]);

        const last = plan.txs.at(-1)!;
        assert.equal(last.kind, "proxy");
        assert.equal(last.to, undefined);
        assert.equal(last.creates, FACTORY_PROXY);
        const init = proxyInit(plan);
        assert.equal(init.impl, createAddress(6));
        assert.equal(init.fn, "initializeFresh");
        assert.deepEqual(init.args, [createAddress(2), TIMELOCK_ALIAS, release.escrowV2, 7n * 86400n]);
    });

    it("Base from its live nonce 3: one token, proxy still at 33", () => {
        const plan = buildPlan(fresh(V1_CHAINS.base, { nonce: 3 }), V1_CHAINS.base, release);
        assert.equal(plan.txs[0].nonce, 3);
        assert.equal(plan.txs.length, 31);
        assert.equal(plan.txs.filter((t) => t.label.includes("addWhitelistedToken")).length, 1);
        assert.equal(plan.txs.at(-1)!.nonce, 33);
    });

    it("Polygon: the receiver comes before the FeeManager and owns everything", () => {
        const plan = buildPlan(fresh(V1_CHAINS.polygon), V1_CHAINS.polygon, release);
        const receiver = createAddress(2);
        assert.equal(plan.txs[2].creates, receiver);
        const rx = decodeDeployData({ abi: release.FxGovernanceReceiver.abi, bytecode: release.FxGovernanceReceiver.bytecode, data: plan.txs[2].data });
        assert.deepEqual(rx.args, [V1_CHAINS.polygon.fxChild, TIMELOCK]);
        const fm = decodeDeployData({ abi: release.FeeManager.abi, bytecode: release.FeeManager.bytecode, data: plan.txs[3].data });
        assert.deepEqual(fm.args, [DEPLOYER, receiver]);
        assert.deepEqual(decodeFunctionData({ abi: FM_ABI, data: plan.txs[6].data }).args, [receiver]);
        assert.equal(proxyInit(plan).args[1], receiver);
        assert.equal(plan.addresses.owner, receiver);
        assert.equal(plan.txs.at(-1)!.nonce, 33);
    });

    it("Ethereum: deploys only (no fillers, no proxy); the upgrade is a DAO action", () => {
        const plan = buildPlan(fresh(V1_CHAINS.ethereum, { nonce: 123, proxy: { hasCode: true } }), V1_CHAINS.ethereum, release);
        assert.deepEqual(plan.txs.map((t) => t.kind), ["createx", "createx", "create", "create"]);
        const reg = decodeDeployData({ abi: release.AgentRegistryV2.abi, bytecode: release.AgentRegistryV2.bytecode, data: plan.txs[3].data });
        assert.deepEqual(reg.args, [TIMELOCK, ETHEREUM_EXISTING.daoToken, ETHEREUM_EXISTING.feeManager]);
        const up = plan.daoActions[0];
        assert.equal(up.signature, "upgradeToAndCall(address,bytes)");
        assert.deepEqual(up.args, [createAddress(125), "0x"]); // D23: no migrateToV2, a plain upgrade
        // The new registry gets the v1 registry's live minimum ($10), the only value that differs from its constructor.
        assert.deepEqual(plan.daoActions.slice(1).map((a) => [a.target, a.signature, a.args]), [
            [FACTORY_PROXY, "registerImplementation(uint256,address)", [2n, release.escrowV2]],
            [FACTORY_PROXY, "setImplementationSemver(uint256,string)", [2n, "2.0.0"]],
            [createAddress(126), "setMinStablecoinStake(uint256)", [10n * 10n ** 18n]],
        ]);
    });

    it("step 9: the proposal is built only once the deployer's part is on chain, from the plan's DAO actions", () => {
        const opts = { zip: 3, ...DEFAULT_URLS };
        const before = buildPlan(fresh(V1_CHAINS.ethereum, { nonce: 123, proxy: { hasCode: true } }), V1_CHAINS.ethereum, release);
        assert.throws(() => step9Input(before, opts), /4 transaction\(s\) left from nonce 123/);
        assert.throws(() => step9Input(buildPlan(fresh(V1_CHAINS.base, { nonce: 3 }), V1_CHAINS.base, release), opts), Step9Refused);

        const deployed = fresh(V1_CHAINS.ethereum, {
            nonce: 127,
            proxy: { hasCode: true, implementation: ETHEREUM_EXISTING.factoryImplV1, initialized: 1n },
            sigDeployer: { address: release.sigDeployer },
            escrowV2: { address: release.escrowV2 },
            factoryImpl: { address: createAddress(125), nonce: 125 },
            registryV2: { address: createAddress(126), nonce: 126 },
        });
        const plan = buildPlan(deployed, V1_CHAINS.ethereum, release);
        assert.equal(plan.txs.length, 0);
        const input = step9Input(plan, opts);
        assert.equal(input.title, "ZIP-003: Zenland v2 on Ethereum");
        for (const a of [createAddress(125), createAddress(126), release.escrowV2, release.sigDeployer, DEFAULT_URLS.auditUrl]) {
            assert.ok(input.summary!.includes(a), a);
        }
        assert.match(input.summary!, /at least \$10 in a stablecoin and 100 ZEN/);
        const p = buildProposal(input, { timelock: TIMELOCK }); // the retired profile's own (old) timelock, not the launch file's
        // upgrade, registerImplementation(2) (D23: a v1 proxy has no version 2 yet), semver, registry minimum
        assert.deepEqual(p.governor.targets, [FACTORY_PROXY, FACTORY_PROXY, FACTORY_PROXY, createAddress(126)]);
        assert.deepEqual(p.governor.values, [0n, 0n, 0n, 0n]);
        assert.equal(p.executeValueWei, 0n);
        const up = decodeFunctionData({ abi: release.EscrowFactoryV2.abi, data: p.governor.calldatas[0] });
        assert.equal(up.functionName, "upgradeToAndCall");
        assert.equal(up.args[0], createAddress(125));
        assert.match(p.governor.description, /^# ZIP-003: Zenland v2 on Ethereum\n/);
        assert.equal(typeof proposalId(p), "bigint");
    });

    it("resumes from what is on chain: skips CreateX contracts and the FeeManager, adds only the missing token", () => {
        const fm = createAddress(2);
        const state = fresh(V1_CHAINS.arbitrum, {
            nonce: 4,
            sigDeployer: { address: release.sigDeployer },
            escrowV2: { address: release.escrowV2 },
            feeManager: { address: fm, nonce: 2, owner: DEPLOYER, treasury: TIMELOCK_ALIAS, tokens: [V1_CHAINS.arbitrum.tokens[0].address] },
        });
        const plan = buildPlan(state, V1_CHAINS.arbitrum, release);
        assert.equal(plan.txs[0].nonce, 4);
        assert.match(plan.txs[0].label, /USD₮0/);
        assert.match(plan.txs[1].label, /transferOwnership/);
        assert.equal(plan.txs[2].creates, createAddress(6));
        assert.equal(proxyInit(plan).args[0], fm);
    });

    it("at nonce 33 with everything else in place, plans only the proxy; with the proxy there, nothing", () => {
        const state = fresh(V1_CHAINS.base, {
            nonce: 33,
            sigDeployer: { address: release.sigDeployer },
            escrowV2: { address: release.escrowV2 },
            feeManager: { address: createAddress(5), nonce: 5, owner: TIMELOCK_ALIAS, treasury: TIMELOCK_ALIAS, tokens: [V1_CHAINS.base.tokens[0].address] },
            factoryImpl: { address: createAddress(8), nonce: 8 },
        });
        assert.deepEqual(buildPlan(state, V1_CHAINS.base, release).txs.map((t) => t.kind), ["proxy"]);
        assert.equal(buildPlan({ ...state, nonce: 40, proxy: { hasCode: true } }, V1_CHAINS.base, release).txs.length, 0);
    });

    it("refuses: nonce past 33 without proxy, too few nonces left, wrong chain, unknown CreateX, DAO-owned FeeManager missing a token", () => {
        assert.throws(() => buildPlan(fresh(V1_CHAINS.arbitrum, { nonce: 34 }), V1_CHAINS.arbitrum, release), PlanRefused);
        assert.throws(() => buildPlan(fresh(V1_CHAINS.arbitrum, { nonce: 30 }), V1_CHAINS.arbitrum, release), /proxy must be at nonce 33/);
        assert.throws(() => buildPlan(fresh(V1_CHAINS.arbitrum, { chainId: 8453 }), V1_CHAINS.arbitrum, release), /not arbitrum/);
        assert.throws(() => buildPlan(fresh(V1_CHAINS.arbitrum, { createXCodeHash: undefined }), V1_CHAINS.arbitrum, release), /CreateX/);
        const daoOwned = fresh(V1_CHAINS.arbitrum, {
            nonce: 3,
            feeManager: { address: createAddress(2), nonce: 2, owner: TIMELOCK_ALIAS, treasury: TIMELOCK_ALIAS, tokens: [V1_CHAINS.arbitrum.tokens[0].address] },
        });
        assert.throws(() => buildPlan(daoOwned, V1_CHAINS.arbitrum, release), /only the DAO/);
        assert.throws(() => buildPlan(fresh(V1_CHAINS.ethereum, { nonce: 123 }), V1_CHAINS.ethereum, release), /no factory proxy/);
    });
});

describe("deploy/v2 executor guards", () => {
    const plan = buildPlan(fresh(V1_CHAINS.base, { nonce: 3 }), V1_CHAINS.base, release);

    function stubs(over: { nonce?: number; code?: (a: Address) => Hex | undefined; revert?: (to?: Address) => boolean } = {}) {
        let nonce = over.nonce ?? plan.startNonce;
        const sent: any[] = [];
        const deployed = new Set<string>();
        const publicClient: any = {
            getChainId: async () => V1_CHAINS.base.chainId,
            getTransactionCount: async () => nonce,
            getCode: async ({ address }: { address: Address }) => over.code?.(address) ?? (deployed.has(address.toLowerCase()) ? "0x60" : undefined),
            call: async ({ to }: { to?: Address }) => {
                if (over.revert?.(to)) throw new Error("execution reverted");
                return { data: "0x" };
            },
            estimateGas: async () => 100_000n,
            waitForTransactionReceipt: async () => ({ status: "success", gasUsed: 90_000n, effectiveGasPrice: 1n }),
        };
        const walletClient: any = {
            chain: undefined,
            sendTransaction: async (tx: any) => {
                sent.push(tx);
                const planned = plan.txs.find((t) => t.nonce === tx.nonce);
                if (planned?.creates) deployed.add(planned.creates.toLowerCase());
                nonce++;
                return "0x01";
            },
        };
        return { publicClient, walletClient, sent };
    }

    it("sends every transaction at its nonce with gas = estimate + 25 %", async () => {
        const s = stubs();
        const out = await executePlan(plan, s);
        assert.equal(out.length, plan.txs.length);
        assert.deepEqual(s.sent.map((t) => t.nonce), plan.txs.map((t) => t.nonce));
        assert.ok(s.sent.every((t) => t.gas === 125_000n && t.value === 0n));
    });

    it("stops when the live nonce isn't the planned one (stale plan), sending nothing", async () => {
        const s = stubs({ nonce: 4 });
        await assert.rejects(executePlan(plan, s), ExecutionStopped);
        assert.equal(s.sent.length, 0);
    });

    it("never sends a transaction that would revert: the proxy at nonce 33 is simulated first", async () => {
        const s = stubs({ revert: (to) => to === undefined && s.sent.length === plan.txs.length - 1 });
        await assert.rejects(executePlan(plan, s), /nonce 33 .* would revert, not sent/);
        assert.equal(s.sent.length, plan.txs.length - 1);
    });

    it("refuses anything but the proxy at nonce ≥ 33 on a new chain", async () => {
        const tampered: Plan = { ...plan, txs: [...plan.txs.slice(0, -1), { ...plan.txs.at(-1)!, kind: "filler", creates: undefined }] };
        const s = stubs();
        await assert.rejects(executePlan(tampered, s), /reserved for the factory proxy/);
        assert.equal(s.sent.length, plan.txs.length - 1);
    });

    it("refuses to create where code already is", async () => {
        const s = stubs({ code: (a) => (a === release.sigDeployer ? "0x60" : undefined) });
        await assert.rejects(executePlan(plan, s), /already has code/);
        assert.equal(s.sent.length, 0);
    });

    it("sends nothing from a deployer with code (EIP-7702 delegation, audit AU5-N2)", async () => {
        const s = stubs({ code: (a) => (a === DEPLOYER ? "0xef0100aabbccddeeff00112233445566778899aabbcc" : undefined) });
        await assert.rejects(executePlan(plan, s), /has code/);
        assert.equal(s.sent.length, 0);
    });
});

describe("deploy/v2 send.ts (the launch's broadcasting command)", () => {
    const dir = mkdtempSync(join(tmpdir(), "zl-send-"));
    // anvil's account 0: a well-known test key, not the deployer.
    const OTHER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    it("refuses a key file that isn't the deployer's, in either format, and a file without a key", () => {
        const a = join(dir, "a.json");
        writeFileSync(a, JSON.stringify({ privateKey: OTHER_KEY }));
        assert.throws(() => loadDeployerAccount(a), (e: Error) => e instanceof SendRefused && /not the deployer/.test(e.message));
        const b = join(dir, "b.json");
        writeFileSync(b, JSON.stringify({ data: [{ private_key: OTHER_KEY }] }));
        assert.throws(() => loadDeployerAccount(b), /not the deployer/);
        const c = join(dir, "c.json");
        writeFileSync(c, JSON.stringify({ privateKey: "0x1234" }));
        assert.throws(() => loadDeployerAccount(c), /no private key/);
        assert.throws(() => loadDeployerAccount(join(dir, "missing.json")), /no key file/);
    });

    it("--dry-run only reaches a node on this machine", () => {
        for (const ok of ["http://127.0.0.1:8545", "http://localhost:9001", "http://[::1]:8545"]) assertLocalRpc(ok);
        for (const bad of ["https://arb1.arbitrum.io/rpc", "http://10.0.0.5:8545", "http://127.0.0.1.example.com:8545", "not a url"]) {
            assert.throws(() => assertLocalRpc(bad), SendRefused, bad);
        }
    });

    it("records the SDK's start blocks: the proxy's block on a new chain, the registry's on Ethereum; merges a resumed run", () => {
        const basePlan = buildPlan(fresh(V1_CHAINS.base, { nonce: 3 }), V1_CHAINS.base, release);
        const rows = basePlan.txs.map((t, i) => ({ nonce: t.nonce, kind: t.kind, label: t.label, hash: "0x01" as Hex, block: 100n + BigInt(i) }));
        const first = deploymentRecord(V1_CHAINS.base, basePlan, rows.slice(0, 5));
        assert.equal(first.factoryStartBlock, undefined);
        const second = deploymentRecord(V1_CHAINS.base, basePlan, rows.slice(5), JSON.parse(JSON.stringify(first)));
        assert.equal(second.txs.length, basePlan.txs.length);
        assert.equal(second.factoryStartBlock, String(100 + basePlan.txs.length - 1));
        assert.equal(second.factory, FACTORY_PROXY);
        assert.equal(second.owner, TIMELOCK_ALIAS);

        const ethPlan = buildPlan(fresh(V1_CHAINS.ethereum, { nonce: 123, proxy: { hasCode: true } }), V1_CHAINS.ethereum, release);
        const ethRows = ethPlan.txs.map((t, i) => ({ nonce: t.nonce, kind: t.kind, label: t.label, hash: "0x02" as Hex, block: 500n + BigInt(i) }));
        const eth = deploymentRecord(V1_CHAINS.ethereum, ethPlan, ethRows);
        assert.equal(eth.agentRegistryV2, ethPlan.addresses.registryV2);
        assert.equal(eth.agentRegistryV2StartBlock, String(500 + ethPlan.txs.findIndex((t) => t.label.startsWith("AgentRegistryV2"))));
        assert.equal(eth.factoryStartBlock, undefined);
    });
});

describe("deploy/v2 verify-args.ts (Etherscan verification after the launch deploy)", () => {
    it("decodes every planned deploy on all 4 chains back to its contract and constructor arguments", () => {
        const states = {
            ethereum: fresh(V1_CHAINS.ethereum, { nonce: 123, proxy: { hasCode: true } }),
            arbitrum: fresh(V1_CHAINS.arbitrum),
            base: fresh(V1_CHAINS.base, { nonce: 3 }),
            polygon: fresh(V1_CHAINS.polygon),
        };
        for (const [name, state] of Object.entries(states)) {
            const chain = V1_CHAINS[name as keyof typeof V1_CHAINS];
            const plan = buildPlan(state, chain, release);
            const deploys = plan.txs.filter((t) => t.kind === "createx" || t.kind === "create" || t.kind === "proxy");
            const got = deploys.map((t) => constructorArgsFromTx(release, { to: t.kind === "createx" ? CREATEX : null, input: t.data }));
            const contracts = got.map((g) => g.contract);
            if (name === "ethereum") assert.deepEqual(contracts, ["Erc6492Deployer", "EscrowImplementationV2", "EscrowFactoryV2", "AgentRegistryV2"]);
            else assert.deepEqual(contracts.slice(-2), ["EscrowFactoryV2", "ERC1967Proxy"], name);
            if (name === "polygon") assert.equal(contracts[2], "FxGovernanceReceiver");
            const reg = got.find((g) => g.contract === "AgentRegistryV2");
            if (reg) assert.deepEqual(reg.args, [TIMELOCK, ETHEREUM_EXISTING.daoToken, ETHEREUM_EXISTING.feeManager]);
            const proxy = got.find((g) => g.contract === "ERC1967Proxy");
            if (proxy) {
                assert.equal(proxy.args[0], plan.addresses.factoryImpl);
                assert.equal(proxy.fqName, "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy");
            }
            const fm = got.find((g) => g.contract === "FeeManager");
            if (fm) assert.deepEqual(fm.args, [DEPLOYER, plan.addresses.owner]);
        }
    });

    it("refuses a call that creates nothing and code that isn't this build's", () => {
        assert.throws(() => constructorArgsFromTx(release, { to: FACTORY_PROXY, input: "0x1234" }), /creates no contract/);
        assert.throws(() => constructorArgsFromTx(release, { to: null, input: "0x6080604052" }), /none of this build/);
    });

    it("writes bigints as literals the arguments module can export", () => {
        assert.equal(argsModule([1n, "0xab"]), 'export default [\n  1n,\n  "0xab"\n];\n');
    });
});

describe("deploy/v2 govern.ts (the step-9 proposal's governor calls)", () => {
    it("allows each call only in its proposal state", () => {
        // OpenZeppelin ProposalState: 0 Pending, 1 Active, 2 Canceled, 3 Defeated, 4 Succeeded, 5 Queued, 6 Expired, 7 Executed.
        assert.equal(allowedIn("propose", undefined), null);
        for (const s of [0, 1, 4, 5, 7]) assert.match(allowedIn("propose", s)!, /already proposed/);
        assert.equal(allowedIn("vote", 1), null);
        assert.match(allowedIn("vote", 1, { hasVoted: true })!, /already voted/);
        for (const s of [undefined, 0, 3, 4]) assert.match(allowedIn("vote", s)!, /not open/);
        assert.equal(allowedIn("queue", 4), null);
        for (const s of [undefined, 1, 3, 5]) assert.match(allowedIn("queue", s)!, /after it succeeded/);
        assert.equal(allowedIn("execute", 5, { etaPassed: true }), null);
        assert.match(allowedIn("execute", 5, { etaPassed: false })!, /delay/);
        for (const s of [undefined, 4, 7]) assert.match(allowedIn("execute", s, { etaPassed: true })!, /once queued/);
    });
});
