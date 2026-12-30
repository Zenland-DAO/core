#!/usr/bin/env node
/**
 * @fileoverview A cycle's proposal.json → the file deploy/v2/govern.ts sends (proposal id and the four governor calls),
 * as f3.ts and t7b.ts write theirs. Read-only: it asks the governor's own `hashProposal` for the id and refuses a
 * mismatch. The output goes to deploy/partners/out/ (not committed: proposal.json in the cycle folder is the record).
 *
 *   node deploy/partners/govern-file.ts <YYYY-MM> --governor <address> [--dir <cycles folder>] [--rpc <url>]
 *   then: TESTNET_VOTER_KEY_FILE=… node deploy/v2/govern.ts propose --chain sepolia --file <written file>  (testnets)
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, encodeFunctionData, getAddress, http, parseAbi, type Address, type Hex } from "viem";
import { proposalId } from "../v2/proposal.ts";
import type { Proposal } from "../governance/crossChain.ts";

const GOVERNOR_ABI = parseAbi([
    "function propose(address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
    "function castVote(uint256 proposalId, uint8 support) returns (uint256)",
    "function queue(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) returns (uint256)",
    "function execute(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) payable returns (uint256)",
    "function hashProposal(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) pure returns (uint256)",
]);

const RPC = { sepolia: "https://ethereum-sepolia-rpc.publicnode.com", ethereum: "https://ethereum-rpc.publicnode.com" } as const;

function arg(args: string[], name: string): string | undefined {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}

async function main(args: string[]) {
    const cycle = args[0];
    if (!cycle || !/^\d{4}-\d{2}$/.test(cycle)) throw new Error("usage: govern-file.ts <YYYY-MM> --governor <address> [--dir <cycles folder>] [--rpc <url>]");
    const governor = getAddress(arg(args, "--governor") ?? "") as Address;
    const dir = arg(args, "--dir") ?? "deploy/partners/cycles";
    const input = JSON.parse(readFileSync(`${dir}/${cycle}/input.json`, "utf8")) as { governance: { network: "sepolia" | "ethereum" } };
    const network = input.governance.network;
    const raw = JSON.parse(readFileSync(`${dir}/${cycle}/proposal.json`, "utf8")) as {
        governor: { targets: Address[]; values: string[]; calldatas: Hex[]; description: string };
        descriptionHash: Hex;
        executeValueWei: string;
    };
    const g = { ...raw.governor, values: raw.governor.values.map(BigInt) };
    const id = proposalId({ governor: g, descriptionHash: raw.descriptionHash } as Proposal);
    const client = createPublicClient({ transport: http(arg(args, "--rpc") ?? RPC[network]) });
    const hashed = await client.readContract({ address: governor, abi: GOVERNOR_ABI, functionName: "hashProposal", args: [g.targets, g.values, g.calldatas, raw.descriptionHash] });
    if (hashed !== id) throw new Error(`the governor hashes this proposal to ${hashed}, not ${id}`);
    const calls = {
        propose: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "propose", args: [g.targets, g.values, g.calldatas, g.description] }),
        voteFor: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "castVote", args: [id, 1] }),
        queue: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "queue", args: [g.targets, g.values, g.calldatas, raw.descriptionHash] }),
        execute: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "execute", args: [g.targets, g.values, g.calldatas, raw.descriptionHash] }),
    };
    const out = new URL(`./out/${cycle}-govern.${network}.json`, import.meta.url);
    mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ ...raw, proposalId: id.toString(), calls }, null, 2)}\n`);
    console.log(`proposal id ${id}\nwritten ${out.pathname}`);
}

main(process.argv.slice(2)).catch((e) => {
    console.error(`refused: ${(e as Error).message}`);
    process.exit(1);
});
