/**
 * @fileoverview Dry run of the fresh mainnet stack (Z19, Z21; was step 2c's): the whole deploy on local forks of
 * Ethereum, Arbitrum, Base and Polygon with the production build, as the impersonated deployer; then the DAO's actions
 * as the chain's owner; then the check. Nothing is sent to a real chain.
 *
 * Launch values: deploy/v2/mainnet-launch.json, each value it doesn't have yet taken from mainnet-stand-ins.json (said
 * in the report), so the plan's shape, gas and checks are known before the DAO exists; with the real deploy key filled
 * in (RUNBOOK L1) the escrow v2, Erc6492Deployer and factory proxy addresses printed are the real ones.
 *
 *   npx hardhat run --build-profile production deploy/v2/dry-run.ts
 *   CHAINS=base,polygon npx hardhat run --build-profile production deploy/v2/dry-run.ts
 *
 * Prints each chain's transaction list, gas used, an approximate cost at today's gas price (read from the public RPC;
 * L2 data fees aren't simulated by the fork, so treat L2 costs as a floor) and the check result. Writes the same to
 * deploy/v2/out/dry-run.md and each plan to deploy/v2/out/<chain>.plan.json (not committed). Exit code 1 on any FAIL.
 * Then rebuild for tests: `npx hardhat build` (the production build overwrites artifacts/).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import hre from "hardhat";
import { createPublicClient, formatEther, formatGwei, http } from "viem";
import { CHAINS, mainnetChains, mainnetProfile, readLaunch, type MainnetChainName } from "./config.ts";
import { formatChecks } from "./check.ts";
import { dryRunChain } from "./forkRun.ts";
import { formatPlan, summarisePlan, toJson } from "./plan.ts";
import { loadRelease } from "./release.ts";

const FORK_NETWORK: Record<MainnetChainName, string> = {
    ethereum: "ethereumFork",
    arbitrum: "arbitrumFork",
    base: "baseFork",
    polygon: "polygonFork",
};

const OUT = new URL("./out/", import.meta.url);
const names = (process.env.CHAINS?.split(",") ?? Object.keys(CHAINS)).map((s) => s.trim()) as MainnetChainName[];
const missing = CHAINS.ethereum.profile.missing ?? [];
const standIns = missing.length > 0;
const filled = readLaunch();
const standIn = readLaunch(new URL("./mainnet-stand-ins.json", import.meta.url).pathname);
const chains = standIns
    ? mainnetChains(mainnetProfile({
          deployer: filled.deployer ?? standIn.deployer,
          timelock: filled.timelock ?? standIn.timelock,
          governor: filled.governor ?? standIn.governor,
          daoToken: filled.daoToken ?? standIn.daoToken,
      }))
    : CHAINS;
const profile = chains.ethereum.profile;
const release = loadRelease({ deployer: profile.deployer });
const report: string[] = [
    `# Fresh mainnet stack dry run (Z19), ${new Date().toISOString().slice(0, 16)}Z (local forks, nothing sent)`,
    "",
    standIns
        ? `**Stand-ins for ${missing.join(", ")}** (not in mainnet-launch.json yet): deployer \`${profile.deployer}\`${filled.deployer ? " (real, W35)" : " (stand-in)"}, timelock \`${profile.timelock}\`, DAO token \`${profile.daoToken}\`. Every address below that depends on a stand-in changes with the real value.`
        : `Launch values from mainnet-launch.json: deployer \`${profile.deployer}\`, timelock \`${profile.timelock}\`, DAO token \`${profile.daoToken}\`.`,
    "",
    `Production build: escrow v2 \`${release.escrowV2}\`, Erc6492Deployer \`${release.sigDeployer}\`, factory proxy \`${profile.factoryProxy}\` (deployer nonce ${profile.proxyNonce} on every chain).`,
    "",
];
let failed = false;
mkdirSync(OUT, { recursive: true });

for (const name of names) {
    const chain = chains[name];
    if (!chain) throw new Error(`unknown chain ${name}`);
    console.log(`\n=== ${name} ===`);
    const conn = (await hre.network.connect(FORK_NETWORK[name])) as any;
    const r = await dryRunChain(conn, chain, release, { log: console.log });
    console.log(formatPlan(r.plan));
    if (r.checksBeforeDao) console.log("\nbefore the DAO actions:\n" + formatChecks(name, r.checksBeforeDao));
    console.log("\n" + formatChecks(name, r.checks));
    writeFileSync(new URL(`${name}.plan.json`, OUT), toJson(r.plan));

    const gas = r.sent.reduce((a, s) => a + s.gasUsed, 0n);
    const live = createPublicClient({ transport: http(chain.rpc) });
    const price = await live.getGasPrice();
    const cost = gas * price;
    console.log(`\n${name}: ${r.sent.length} transactions, ${gas} gas, ≈ ${formatEther(cost)} ${chain.nativeSymbol} at ${formatGwei(price)} gwei`);

    report.push(
        `## ${name} (chain ${chain.chainId}): ${r.sent.length} transactions from the deployer, nonce ${r.plan.startNonce} → ${r.plan.startNonce + r.sent.length}`,
        "",
        ...summarisePlan(r.plan).map((l) => `- ${l}`),
        "",
        `Gas ${gas}; ≈ ${formatEther(cost)} ${chain.nativeSymbol} at ${formatGwei(price)} gwei today.`,
        "",
        `Then the DAO (from ${r.plan.addresses.owner}): ${r.plan.daoActions.map((a) => a.signature.split("(")[0]).join(", ")}.`,
        "",
        `Check after the run: ${r.checks.failed} failed, ${r.checks.pending} pending, ${r.checks.lines.length - r.checks.failed - r.checks.pending} ok.`,
        "",
    );
    if (r.checks.failed > 0 || r.checks.pending > 0) failed = true;
}

writeFileSync(new URL("dry-run.md", OUT), report.join("\n"));
console.log(`\nreport: deploy/v2/out/dry-run.md`);
process.exit(failed ? 1 : 0);
