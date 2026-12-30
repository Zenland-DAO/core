/**
 * @fileoverview Builds a DAO proposal that calls contracts on Ethereum, Arbitrum, Base and Polygon
 * (docs/v2-spec.md §15.4). Reads a proposal JSON, writes the governor's propose() arguments, the ETH the executor
 * must attach, and what to check on each chain afterwards. Sends nothing, needs no network.
 *
 *   node deploy/governance/build-proposal.ts deploy/governance/examples/seller-accept-time.json [--out out.json]
 */

import { readFileSync, writeFileSync } from "node:fs";
import { formatEther } from "viem";
import { buildProposal, proposalToJson, type ProposalInput } from "./crossChain.ts";

const [file, flag, out] = process.argv.slice(2);
if (!file || (flag !== undefined && (flag !== "--out" || !out))) {
    console.error("usage: node deploy/governance/build-proposal.ts <proposal.json> [--out <file>]");
    process.exit(2);
}

let proposal;
try {
    proposal = buildProposal(JSON.parse(readFileSync(file, "utf8")) as ProposalInput);
} catch (e) {
    console.error(`refused: ${(e as Error).message}`);
    process.exit(1);
}

const json = proposalToJson(proposal);
if (out) writeFileSync(out, json + "\n");
else console.log(json);

console.error(`\n${proposal.messages.length} timelock call(s). The executor attaches ${formatEther(proposal.executeValueWei)} ETH ` +
    `(${proposal.executeValueWei} wei) to governor.execute(...).`);
console.error("After execution, check:");
for (const m of proposal.messages) console.error(`- ${m.check}`);
