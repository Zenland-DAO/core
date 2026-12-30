#!/usr/bin/env node
/**
 * @fileoverview Sends the step-9 proposal's governor calls (v2-plan steps 9 and 12): propose and vote from the
 * deployer (it holds the ZEN), queue and execute from the deployer too (anyone may). Only with the owner's OK.
 * With `--chain sepolia`, the test DAO's copy of it (v2-plan T3, Z17): the run proposes and votes from test DAO 2's
 * voting key (config.ts TEST_VOTER), and queues and executes from the test key (T3's row allows the run's testnet
 * transactions).
 *
 *   node deploy/v2/proposal.ts --zip <n> [--chain sepolia]   writes deploy/v2/out/step9-proposal[.sepolia].json (read-only)
 *   node deploy/v2/govern.ts state [--chain sepolia]         read-only: the proposal's state and its next time
 *   DEPLOYER_KEY_FILE=<key file> node deploy/v2/govern.ts <propose|vote|queue|execute>
 *   TESTNET_VOTER_KEY_FILE=<voting key file> node deploy/v2/govern.ts <propose|vote> --chain sepolia
 *   TESTNET_KEY_FILE=<test key file> node deploy/v2/govern.ts <queue|execute> --chain sepolia
 *   node deploy/v2/govern.ts <command> [--chain sepolia] --dry-run --rpc http://127.0.0.1:<port>   (anvil fork, no key)
 *   node deploy/v2/govern.ts <command> --chain sepolia --file deploy/v2/out/t7b-proposal.sepolia.json   (T7b's vote, t7b.ts)
 *   node deploy/v2/govern.ts <command> --chain sepoliaF3 --file deploy/v2/out/f3-proposal.sepolia.json  (F3's L7 vote, f3.ts;
 *        propose and vote from TESTNET_VOTER_KEY_FILE = the F3 creator's key, config.ts F3_CREATOR)
 *
 * Rules this file encodes:
 * - The file's calls go only to the profile's governor (config.ts), on the chain's id, and only if the governor's own
 *   `hashProposal(targets, values, calldatas, descriptionHash)` equals the file's proposal id (an edited file sends
 *   nothing).
 * - Each call only in its state: propose when the proposal doesn't exist; vote when Active and not voted yet; queue
 *   when Succeeded; execute when Queued and its time has come. Every call is simulated (eth_call) before it is sent.
 * - Mainnet: the key must be the deployer's (send.ts `loadDeployerAccount`). Testnet: propose and vote only from the
 *   profile's proposer key (TEST_VOTER), queue and execute only from the test key, only on a testnet chain id.
 *   `--dry-run` only on a local anvil (it impersonates the sender).
 * - Nothing is sent without typing the command's name, except in `--dry-run`.
 */

import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, type Account, type Address, type Hex, type PublicClient } from "viem";
import { MAINNET_CHAIN_IDS, chainByName, type ChainConfig } from "./config.ts";
import { proposalPaths } from "./proposal.ts";
import { SendRefused, assertLocalRpc, loadDeployerAccount } from "./send.ts";
import { TEST_DEPLOYER } from "./testnet.ts";

const GOVERNOR_ABI = parseAbi([
    "function state(uint256 proposalId) view returns (uint8)",
    "function hashProposal(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) pure returns (uint256)",
    "function proposalSnapshot(uint256 proposalId) view returns (uint256)",
    "function proposalDeadline(uint256 proposalId) view returns (uint256)",
    "function proposalEta(uint256 proposalId) view returns (uint256)",
    "function hasVoted(uint256 proposalId, address account) view returns (bool)",
]);

/** OpenZeppelin Governor's ProposalState. */
export const STATE_NAMES = ["Pending", "Active", "Canceled", "Defeated", "Succeeded", "Queued", "Expired", "Executed"] as const;

export type Command = "propose" | "vote" | "queue" | "execute";
const CALL_KEY: Record<Command, "propose" | "voteFor" | "queue" | "execute"> = { propose: "propose", vote: "voteFor", queue: "queue", execute: "execute" };

/** What the proposal's state must be for each command; undefined = the proposal must not exist yet. */
export function allowedIn(cmd: Command, state: number | undefined, opts: { hasVoted?: boolean; etaPassed?: boolean } = {}): string | null {
    const name = state === undefined ? "not proposed" : STATE_NAMES[state];
    switch (cmd) {
        case "propose":
            return state === undefined ? null : `already proposed (${name})`;
        case "vote":
            if (state !== 1) return `voting is not open (${name})`;
            return opts.hasVoted ? "the deployer has already voted" : null;
        case "queue":
            return state === 4 ? null : `can be queued only after it succeeded (${name})`;
        case "execute":
            if (state !== 5) return `can be executed only once queued (${name})`;
            return opts.etaPassed ? null : "the timelock delay hasn't passed yet";
    }
}

export interface ProposalFile {
    proposalId: string;
    descriptionHash: Hex;
    executeValueWei: string;
    governor: { targets: Address[]; values: string[]; calldatas: Hex[] };
    calls: Record<"propose" | "voteFor" | "queue" | "execute", Hex>;
}

export function readProposalFile(path = fileURLToPath(proposalPaths("ethereum").json)): ProposalFile {
    if (!existsSync(path)) throw new SendRefused(`no ${path}: run node deploy/v2/proposal.ts --zip <n> first`);
    return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Who sends a command and the env var naming its key file: mainnet = the deployer for all four; testnet = the
 * profile's proposer (TEST_VOTER, the run's key since Z17) for propose and vote, the test key for queue and execute.
 */
export function senderFor(chain: ChainConfig, cmd: Command): { from: Address; keyEnv: string } {
    if (chain.profile.name === "mainnet") return { from: chain.profile.deployer, keyEnv: "DEPLOYER_KEY_FILE" };
    if (cmd === "propose" || cmd === "vote") return { from: chain.profile.proposer, keyEnv: "TESTNET_VOTER_KEY_FILE" };
    return { from: TEST_DEPLOYER, keyEnv: "TESTNET_KEY_FILE" };
}

let GOVERNOR: Address;

/** Gas sent = the estimate × this / 100 (see the send below). */
export const GAS_MARGIN_PERCENT = 150n;

async function readState(client: PublicClient, id: bigint): Promise<number | undefined> {
    try {
        return Number(await client.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: "state", args: [id] }));
    } catch {
        return undefined; // GovernorNonexistentProposal
    }
}

async function describe(client: PublicClient, id: bigint): Promise<string> {
    const s = await readState(client, id);
    if (s === undefined) return "not proposed yet";
    const at = (t: bigint) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");
    const read = (fn: "proposalSnapshot" | "proposalDeadline" | "proposalEta") =>
        client.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: fn, args: [id] }) as Promise<bigint>;
    const lines = [`state ${STATE_NAMES[s]}`, `voting opens ${at(await read("proposalSnapshot"))}, closes ${at(await read("proposalDeadline"))}`];
    const eta = await read("proposalEta");
    if (eta > 0n) lines.push(`executable from ${at(eta)}`);
    return lines.join("; ");
}

function parseArgs(argv: string[]) {
    const args = [...argv];
    const i = args.indexOf("--rpc");
    const rpc = i >= 0 ? args.splice(i, 2)[1] : undefined;
    const c = args.indexOf("--chain");
    const chainName = c >= 0 ? args.splice(c, 2)[1] : "ethereum";
    const f = args.indexOf("--file");
    const file = f >= 0 ? args.splice(f, 2)[1] : undefined;
    const j = args.indexOf("--dry-run");
    const dryRun = j >= 0;
    if (dryRun) args.splice(j, 1);
    const [cmd] = args;
    if (!cmd || !["state", "propose", "vote", "queue", "execute"].includes(cmd) || args.length > 1) {
        throw new SendRefused("usage: govern.ts <state|propose|vote|queue|execute> [--chain ethereum|sepolia|sepoliaF3] [--file <proposal json>] [--dry-run --rpc <anvil url>]");
    }
    return { cmd: cmd as Command | "state", rpc, dryRun, chainName, file };
}

async function main() {
    const { cmd, rpc: rpcFlag, dryRun, chainName, file } = parseArgs(process.argv.slice(2));
    const chain = chainByName(chainName);
    // The Ethereum-side chain has the governor: the upgrade path's (ethereum, sepolia) or a fresh stack's (sepoliaF3, F3).
    if (chain.mode !== "upgrade" && !chain.agentRegistry) throw new SendRefused(`${chain.name} has no governor of its own (ethereum, sepolia or sepoliaF3)`);
    GOVERNOR = chain.profile.governor;
    const proposer = chain.profile.proposer;
    let rpc = chain.rpc;
    if (dryRun || rpcFlag) {
        if (!rpcFlag) throw new SendRefused(`--dry-run needs --rpc http://127.0.0.1:<port> (an anvil fork of ${chain.name})`);
        assertLocalRpc(rpcFlag);
        rpc = rpcFlag;
    }

    // --file: another proposal of the same governor (T7b's: deploy/v2/out/t7b-proposal.sepolia.json, made by t7b.ts).
    const p = readProposalFile(file ?? fileURLToPath(proposalPaths(chain.name).json));
    const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await client.getChainId();
    if (chainId !== chain.chainId) throw new SendRefused(`${rpc} is chain ${chainId}, not ${chain.name}`);
    const id = BigInt(p.proposalId);
    const onChainId = await client.readContract({
        address: GOVERNOR,
        abi: GOVERNOR_ABI,
        functionName: "hashProposal",
        args: [p.governor.targets, p.governor.values.map(BigInt), p.governor.calldatas, p.descriptionHash],
    });
    if (onChainId !== id) throw new SendRefused(`the governor hashes this file to ${onChainId}, not ${id}: rebuild it with proposal.ts`);

    console.log(`proposal ${id}\n${await describe(client, id)}`);
    if (cmd === "state") return;

    const state = await readState(client, id);
    const hasVoted = state === 1 ? await client.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: "hasVoted", args: [id, proposer] }) : false;
    let etaPassed = false;
    if (state === 5) {
        const eta = await client.readContract({ address: GOVERNOR, abi: GOVERNOR_ABI, functionName: "proposalEta", args: [id] });
        etaPassed = (await client.getBlock()).timestamp >= eta;
    }
    const refusal = allowedIn(cmd, state, { hasVoted, etaPassed });
    if (refusal) throw new SendRefused(`${cmd}: ${refusal}`);

    const data = p.calls[CALL_KEY[cmd]];
    const value = cmd === "execute" ? BigInt(p.executeValueWei) : 0n;
    const { from, keyEnv } = senderFor(chain, cmd);
    try {
        await client.call({ account: from, to: GOVERNOR, data, value });
    } catch (e) {
        throw new SendRefused(`${cmd} would revert, not sent: ${(e as Error).message.split("\n")[0]}`);
    }

    let account: Account | Address = from;
    if (dryRun) {
        await client.request({ method: "anvil_impersonateAccount" as any, params: [from] as any }).catch(() => {
            throw new SendRefused(`${rpc} doesn't impersonate (not anvil?)`);
        });
        await client.request({ method: "anvil_setBalance" as any, params: [from, `0x${parseEther("10").toString(16)}`] as any });
    } else {
        const keyFile = process.env[keyEnv];
        if (!keyFile) throw new SendRefused(`set ${keyEnv} to the key file of ${from} (outside every repo)`);
        if (chain.profile.name === "mainnet") {
            account = loadDeployerAccount(keyFile);
        } else {
            if (MAINNET_CHAIN_IDS.has(chainId)) throw new SendRefused("a test key never signs on a mainnet chain");
            account = loadDeployerAccount(keyFile, from);
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ok = (await rl.question(`Type "${cmd}" to send it from ${from} to the governor ${GOVERNOR}: `)).trim() === cmd;
        rl.close();
        if (!ok) throw new SendRefused("not confirmed: nothing sent");
    }
    const wallet = createWalletClient({
        account,
        chain: { id: chain.chainId, name: chain.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } },
        transport: http(rpc),
    });
    // A wallet's own estimate is too low for an execute that sends a Base deposit: OptimismPortal burns gas for the
    // L2 gas it buys, so the estimate's last few % run out inside it (seen on the T3 fork rehearsal: out of gas at
    // 1.04 M). Half again on top; unused gas isn't paid for.
    const gas = ((await client.estimateGas({ account: from, to: GOVERNOR, data, value })) * GAS_MARGIN_PERCENT) / 100n;
    const hash = await wallet.sendTransaction({ account, chain: wallet.chain, to: GOVERNOR, data, value, gas } as any);
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new SendRefused(`${cmd} reverted in ${hash}`);
    console.log(`${cmd}: ${hash} (gas ${receipt.gasUsed})\n${await describe(client, id)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
