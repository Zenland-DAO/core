/**
 * @fileoverview The fresh mainnet stack (Z19, Z21; v2-plan F2) on forks of the real chains (deploy/v2, docs/v2-spec.md
 * §10), as the impersonated deployer, with the stand-in launch values (deploy/v2/mainnet-stand-ins.json): a key with
 * nonce 0 everywhere, a timelock and a DAO token that stand for the new DAOLand-made DAO.
 *
 * Runs only with ZENLAND_FORK=1 (public RPCs; every transaction happens in local forks, nothing is sent to a chain):
 *   ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/DeployV2Fork.test.ts
 *
 * Needs the production build since D21: the test build's factory is past 24 KB and the forks keep the real limit.
 * `deploy/v2/dry-run.ts` does the same as a command and writes the owner's transaction list.
 *
 * 1. Ethereum: the whole fresh stack incl. AgentRegistryV2 on the fresh FeeManagerV2; the new DAO's actions; all ok.
 * 2. Polygon: a run stopped after 5 transactions resumes from the chain's state alone, then all checks pass.
 * 3. Arbitrum: a proxy creation that would revert is never sent, so the proxy nonce stays free; the re-plan finishes it.
 * 4. Base: the whole run passes the check; a deployer already past the proxy nonce without the proxy is refused.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { encodeDeployData, encodeFunctionData, zeroAddress } from "viem";
import { mainnetChains, mainnetProfile, readLaunch } from "../../../deploy/v2/config.ts";
import { runChecks } from "../../../deploy/v2/check.ts";
import { ExecutionStopped } from "../../../deploy/v2/execute.ts";
import { daoActionsOnFork, dryRunChain, planOnFork, sendOnFork } from "../../../deploy/v2/forkRun.ts";
import { PlanRefused, type Plan } from "../../../deploy/v2/plan.ts";
import { loadRelease } from "../../../deploy/v2/release.ts";

const RUN = process.env.ZENLAND_FORK === "1";
const profile = mainnetProfile(readLaunch(new URL("../../../deploy/v2/mainnet-stand-ins.json", import.meta.url).pathname));
const CHAINS = mainnetChains(profile);
const { deployer: DEPLOYER, factoryProxy: FACTORY_PROXY, proxyNonce: FACTORY_PROXY_NONCE } = profile;
const release = loadRelease({ requireProduction: false, deployer: DEPLOYER });

const failures = (r: Awaited<ReturnType<typeof runChecks>>) => r.lines.filter((l) => l.status !== "ok").map((l) => `${l.status} ${l.what}: ${l.detail}`);

describe("deploy/v2 on forks (ZENLAND_FORK=1)", { skip: !RUN }, () => {
    it("Ethereum: the whole fresh stack with AgentRegistryV2, then the new DAO's actions, then every check passes", async () => {
        const conn: any = await hre.network.connect("ethereumFork");
        const r = await dryRunChain(conn, CHAINS.ethereum, release);
        assert.equal(r.sent.length, FACTORY_PROXY_NONCE + 1);
        assert.equal(r.sent.at(-1)!.tx.nonce, FACTORY_PROXY_NONCE);
        const lines = r.checks.lines.map((l) => l.what);
        for (const want of ["FeeManager code is this build's FeeManagerV2", "FeeManager renounceOwnership() from its owner reverts Fee__RenounceDisabled", "AgentRegistryV2 feeManager()", "AgentRegistryV2 daoToken()"]) {
            assert.ok(lines.includes(want), want);
        }
        assert.ok(r.checks.allOk, failures(r.checks).join("\n"));
    });

    it("Polygon: a run stopped half-way resumes from chain state, receiver and FeeManager are found, not redeployed", async () => {
        const conn: any = await hre.network.connect("polygonFork");
        const first = await planOnFork(conn, CHAINS.polygon, release);
        const start = first.startNonce;
        await sendOnFork(conn, first, { stopAfter: 5 }); // CreateX ×2, receiver, FeeManager, USDC
        const second = await planOnFork(conn, CHAINS.polygon, release);
        assert.equal(second.txs[0].nonce, start + 5);
        assert.match(second.txs[0].label, /USDT0/);
        assert.equal(second.addresses.receiver, first.addresses.receiver);
        assert.equal(second.addresses.feeManager, first.addresses.feeManager);
        assert.ok(!second.txs.some((t) => t.kind === "createx"));
        await sendOnFork(conn, second);
        await daoActionsOnFork(conn, second);
        const checks = await runChecks(await conn.viem.getPublicClient(), CHAINS.polygon, release);
        assert.ok(checks.allOk, failures(checks).join("\n"));
    });

    it("Arbitrum: a reverting proxy creation is not sent and the proxy nonce stays free", async () => {
        const conn: any = await hre.network.connect("arbitrumFork");
        const pc = await conn.viem.getPublicClient();
        const plan = await planOnFork(conn, CHAINS.arbitrum, release);
        // initializeFresh with owner 0 reverts (Factory__OwnerIsZeroAddress).
        const badInit = encodeFunctionData({
            abi: release.EscrowFactoryV2.abi,
            functionName: "initializeFresh",
            args: [plan.addresses.feeManager, zeroAddress, plan.addresses.escrowV2, 7n * 86400n],
        });
        const bad: Plan = {
            ...plan,
            txs: plan.txs.map((t) =>
                t.kind === "proxy"
                    ? { ...t, data: encodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, args: [plan.addresses.factoryImpl, badInit] }) }
                    : t,
            ),
        };
        await assert.rejects(sendOnFork(conn, bad), (e: Error) => e instanceof ExecutionStopped && /would revert, not sent/.test(e.message));
        assert.equal(await pc.getTransactionCount({ address: DEPLOYER }), FACTORY_PROXY_NONCE);
        assert.equal(await pc.getCode({ address: FACTORY_PROXY }), undefined);

        const retry = await planOnFork(conn, CHAINS.arbitrum, release);
        assert.deepEqual(retry.txs.map((t) => t.kind), ["proxy"]);
        await sendOnFork(conn, retry);
        await daoActionsOnFork(conn, retry);
        const checks = await runChecks(pc, CHAINS.arbitrum, release);
        assert.ok(checks.allOk, failures(checks).join("\n"));
    });

    it("Base: full run passes; a deployer already past the proxy nonce without the proxy is refused", async () => {
        const conn: any = await hre.network.connect("baseFork");
        const r = await dryRunChain(conn, CHAINS.base, release);
        assert.ok(r.checks.allOk, failures(r.checks).join("\n"));
        assert.equal(r.sent.at(-1)!.tx.nonce, FACTORY_PROXY_NONCE);

        const other: any = await hre.network.connect("baseFork");
        await other.networkHelpers.setNonce(DEPLOYER, FACTORY_PROXY_NONCE + 1);
        await assert.rejects(planOnFork(other, CHAINS.base, release), (e: Error) => e instanceof PlanRefused && /address is lost/.test(e.message));
    });
});
