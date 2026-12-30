/**
 * @fileoverview The v1 → v2 upgrade proposal on an Ethereum fork: the DAO proposal built by deploy/v2/proposal.ts goes
 * through a real governor and timelock, the first Zenland DAO's (propose → vote → queue → execute), then every check
 * passes. The mainnet v1 factory is never upgraded; it is used here because its state and its DAO are real.
 *
 * Runs only with ZENLAND_FORK=1 (public RPC; everything happens in a local fork, nothing is sent to a chain), on the
 * production build (the test build's factory is past 24 KB; the fork keeps the real size limit):
 *   ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/UpgradeProposalFork.test.ts
 *
 * If the deployer's part is already on the forked chain, the test uses it as it is; otherwise it sends it first on the
 * fork, as the impersonated deployer.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseEther, type Address, type Hex } from "viem";
import { V1_CHAINS, DEPLOYER, FACTORY_PROXY, GOVERNOR, REGISTRY_V2_LAUNCH, TIMELOCK } from "../../../deploy/v2/config.ts";
import { runChecks } from "../../../deploy/v2/check.ts";
import { planOnFork, sendOnFork } from "../../../deploy/v2/forkRun.ts";
import { DEFAULT_URLS, GOVERNOR_ABI, buildUpgradeProposal, upgradeProposalMarkdown, UpgradeProposalRefused } from "../../../deploy/v2/proposal.ts";
import { loadRelease } from "../../../deploy/v2/release.ts";

const RUN = process.env.ZENLAND_FORK === "1";
const release = loadRelease({ requireProduction: false });
const OPTS = { zip: 3, ...DEFAULT_URLS };

/** OpenZeppelin Governor's ProposalState. */
const STATE = { Pending: 0, Active: 1, Defeated: 3, Succeeded: 4, Queued: 5, Executed: 7 } as const;

describe("the upgrade proposal on an Ethereum fork, through the real governor (ZENLAND_FORK=1)", { skip: !RUN }, () => {
    it("propose → vote → queue → execute; then every check passes and the v1 values stay", async () => {
        const conn: any = await hre.network.connect("ethereumFork");
        const { networkHelpers } = conn;
        const pc = await conn.viem.getPublicClient();
        const [stranger] = await conn.viem.getWalletClients();

        // 0. The proposal needs the deployer's 4 transactions on chain first (the implementation is a CREATE address).
        const plan = await planOnFork(conn, V1_CHAINS.ethereum, release);
        if (plan.txs.length > 0) {
            await assert.rejects(buildUpgradeProposal(pc, release, OPTS), (e: Error) => e instanceof UpgradeProposalRefused && /deployer's part/.test(e.message));
            await sendOnFork(conn, plan);
        }
        const s = await buildUpgradeProposal(pc, release, OPTS);
        assert.equal(s.proposal.governor.targets.length, 4); // upgrade, registerImplementation(2), semver, registry
        // The text as it would be proposed today (deploy/v2/out is not committed).
        mkdirSync(new URL("../../../deploy/v2/out/", import.meta.url), { recursive: true });
        writeFileSync(new URL("../../../deploy/v2/out/upgrade-proposal.fork.md", import.meta.url), upgradeProposalMarkdown(s));
        const before = await runChecks(pc, V1_CHAINS.ethereum, release);
        assert.equal(before.failed, 0, before.lines.filter((l) => l.status === "FAIL").map((l) => `${l.what}: ${l.detail}`).join("\n"));
        assert.equal(before.pending, 2, "factory upgrade + registry minimum");

        const gov = (fn: string, args: unknown[] = []) => pc.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: fn as any, args: args as any });
        const state = async () => Number(await gov("state", [s.proposalId]));
        const send = async (from: Address, data: Hex, value = 0n) => {
            const wallet = from === DEPLOYER ? await conn.viem.getWalletClient(DEPLOYER) : stranger;
            const hash = await wallet.sendTransaction({ account: from, chain: wallet.chain, to: GOVERNOR, data, value } as any);
            const r = await pc.waitForTransactionReceipt({ hash });
            assert.equal(r.status, "success");
            return r;
        };

        // 1. Propose and vote with the deployer's self-delegated ZEN (≥ threshold and quorum, 1 % each).
        await networkHelpers.impersonateAccount(DEPLOYER);
        await networkHelpers.setBalance(DEPLOYER, parseEther("1"));
        await send(DEPLOYER, s.calls.propose);
        assert.equal(await state(), STATE.Pending);
        await networkHelpers.time.increase(Number(s.timing.votingDelay) + 1);
        assert.equal(await state(), STATE.Active);
        await send(DEPLOYER, s.calls.voteFor);
        await networkHelpers.stopImpersonatingAccount(DEPLOYER);

        // 2. Too early to queue while voting runs; after it, anyone queues, waits the timelock delay, anyone executes.
        await assert.rejects(send(stranger.account.address, s.calls.queue));
        await networkHelpers.time.increase(Number(s.timing.votingPeriod) + 1);
        assert.equal(await state(), STATE.Succeeded);
        await send(stranger.account.address, s.calls.queue);
        assert.equal(await state(), STATE.Queued);
        await assert.rejects(send(stranger.account.address, s.calls.execute, s.proposal.executeValueWei));
        await networkHelpers.time.increase(Number(s.timing.timelockDelay) + 1);
        const r = await send(stranger.account.address, s.calls.execute, s.proposal.executeValueWei);
        assert.equal(await state(), STATE.Executed);
        console.log(`  execute used ${r.gasUsed} gas`);

        // 3. Every value reads back: v2 implementation, version 2, semver, registry minimum, and the v1 values kept.
        const after = await runChecks(pc, V1_CHAINS.ethereum, release);
        assert.ok(after.allOk, after.lines.filter((l) => l.status !== "ok").map((l) => `${l.status} ${l.what}: ${l.detail}`).join("\n"));
        const registry = s.plan.addresses.registryV2!;
        const read = (address: Address, sig: string) =>
            pc.readContract({ address, abi: [{ type: "function", name: sig, stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }], functionName: sig });
        assert.equal(await read(registry, "minStablecoinStake"), REGISTRY_V2_LAUNCH.minStablecoinStake);
        assert.equal(await read(FACTORY_PROXY, "sellerAcceptTime"), 3600n);

        // 4. Nothing else changed hands, and the same proposal can't be built (or run) twice.
        const owner = await pc.readContract({ address: FACTORY_PROXY, abi: [{ type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }], functionName: "owner" });
        assert.equal((owner as string).toLowerCase(), TIMELOCK.toLowerCase());
        await assert.rejects(buildUpgradeProposal(pc, release, OPTS), /not v1 .*already upgraded/);
        await assert.rejects(send(stranger.account.address, s.calls.execute));
    });
});
