/**
 * @fileoverview Step 9: the Zenland DAO proposal that turns Ethereum's Zenland into v2 (v2-plan step 9, spec §6.4, §9,
 * §14). **Retired for mainnet by Z19 (owner 2026-12-19): the live factory is never upgraded; `--chain ethereum` is
 * refused. Kept for the testnet stacks (v1 copy + upgrade vote), default `--chain sepolia`.** Reads the chain's live state, refuses unless the deployer's part of step 2c is on chain and matches this build,
 * and writes the governor's `propose()` call with its plain-words description. Sends nothing.
 *
 *   npx hardhat build --build-profile production
 *   node deploy/v2/proposal.ts --zip <n> [--chain sepolia] [--rpc <url>] [--audit-url <url>] [--source-url <url>]
 *   npx hardhat build                                     # back to the test build
 *
 * `--chain sepolia` builds the same proposal for the testnet launch's test DAO (v2-plan T3, config.ts TESTNET profile):
 * same code path, the test DAO's governor and timelock, and two more actions: the "2.0.0" label of version 2 on
 * Arbitrum Sepolia and Base Sepolia through the bridges (T3's cross-chain proposal, in the same vote so the owner
 * proposes and votes once). Each L2 call is simulated from the timelock's alias on its L2 before anything is written.
 *
 * The proposal = the Ethereum plan's DAO actions (plan.ts): `upgradeToAndCall(factoryV2Impl, 0x)` + `registerImplementation(2, escrowV2)` (D23; Z19 retired this mainnet path),
 * `setImplementationSemver(2, "2.0.0")`, and the new registry's launch values (config.ts REGISTRY_V2_LAUNCH). Arbitrum,
 * Base and Polygon need nothing from the DAO at launch: 2c's deploy leaves them fully set, owned by the alias / the
 * Polygon receiver (their semver label can ride along with a later proposal).
 *
 * Refusals (exit 1, nothing written): the deployer's transactions aren't all on chain (the factory implementation's
 * address is a CREATE address, known only once it exists); the factory isn't on v1 any more; owners aren't the
 * timelock; the governor's timelock isn't the timelock; the v1 registry's live parameters moved away from
 * REGISTRY_V2_LAUNCH; the v1 storage the upgrade relies on (`_initialized` = 1) changed.
 *
 * Writes deploy/v2/out/step9-proposal.json (builder output + proposal id + propose/vote/queue/execute calldata) and
 * deploy/v2/out/step9-proposal.md (the description and how to submit); `--chain sepolia` writes
 * step9-proposal.sepolia.{json,md}. Fork rehearsal through the real governor:
 * `ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/Step9ProposalFork.test.ts`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import {
    createPublicClient,
    encodeAbiParameters,
    encodeFunctionData,
    formatUnits,
    http,
    keccak256,
    parseAbi,
    type Address,
    type PublicClient,
} from "viem";
import { buildProposal, proposalToJson, type Chain as BuilderChain, type ProposalInput, type Proposal } from "../governance/crossChain.ts";
import { V1_CHAINS, REGISTRY_V2_LAUNCH, TESTNET_CHAINS, chainByName, type ChainConfig, type ChainName } from "./config.ts";
import { buildPlan, type Plan } from "./plan.ts";
import { loadRelease, type Release } from "./release.ts";
import { readChainState } from "./state.ts";

export const GOVERNOR_ABI = parseAbi([
    "function propose(address[] targets, uint256[] values, bytes[] calldatas, string description) returns (uint256)",
    "function castVote(uint256 proposalId, uint8 support) returns (uint256)",
    "function queue(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) returns (uint256)",
    "function execute(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) payable returns (uint256)",
    "function hashProposal(address[] targets, uint256[] values, bytes[] calldatas, bytes32 descriptionHash) pure returns (uint256)",
    "function state(uint256 proposalId) view returns (uint8)",
    "function timelock() view returns (address)",
    "function votingDelay() view returns (uint256)",
    "function votingPeriod() view returns (uint256)",
    "function proposalThreshold() view returns (uint256)",
]);

const READ_ABI = parseAbi([
    "function owner() view returns (address)",
    "function getParameters() view returns (uint256, uint256, uint256, uint256, uint256, uint256)",
    "function getMinDelay() view returns (uint256)",
]);

/** OpenZeppelin Governor's id: keccak256(abi.encode(targets, values, calldatas, descriptionHash)). */
export function proposalId(p: Proposal): bigint {
    const g = p.governor;
    return BigInt(
        keccak256(
            encodeAbiParameters(
                [{ type: "address[]" }, { type: "uint256[]" }, { type: "bytes[]" }, { type: "bytes32" }],
                [g.targets, g.values, g.calldatas, p.descriptionHash],
            ),
        ),
    );
}

export interface Step9Options {
    /** The ZIP number in the title (ZIP-002 set Ethereum's seller accept time; check the governor for the next free one). */
    zip: number;
    /** Public part of the security review (audit/summary.md above "Owner only"), published before the proposal. */
    auditUrl: string;
    /** Where the deployed sources can be read (the `v2` branch or a tag of Zenland-DAO/core, pushed at launch). */
    sourceUrl: string;
}

export const DEFAULT_URLS = {
    auditUrl: "https://github.com/Zenland-DAO/core/blob/v2/docs/v2-security-review.md",
    sourceUrl: "https://github.com/Zenland-DAO/core/tree/v2",
} as const;

export class Step9Refused extends Error {}

const usd = (wad: bigint) => `$${formatUnits(wad, 18)}`;

/** The builder's chain for a config chain: a testnet plays its mainnet's part (same bridges' kind, sepolia network). */
export function builderChain(name: ChainName): BuilderChain {
    const map: Record<ChainName, BuilderChain> = {
        ethereum: "ethereum",
        sepolia: "ethereum",
        arbitrum: "arbitrum",
        arbitrumSepolia: "arbitrum",
        base: "base",
        baseSepolia: "base",
        polygon: "polygon",
        sepoliaF3: "ethereum",
        arbitrumSepoliaF3: "arbitrum",
        baseSepoliaF3: "base",
    };
    return map[name];
}

/** Words that differ between the mainnet proposal and the test DAO's. */
function wordsFor(chain: ChainConfig) {
    const test = chain.profile.name === "testnet";
    return {
        test,
        network: test ? "Sepolia" : "Ethereum",
        token: test ? "tZEN" : "ZEN",
        dao: test ? "this test DAO" : "this DAO",
    };
}

/** An L2 action that rides along with the upgrade (testnet: the version-2 label on each L2, T3's cross-chain part). */
export interface L2Action {
    chain: ChainConfig;
    target: Address;
    signature: string;
    args: unknown[];
}

/** The plain-words description (title + summary; the builder appends the call list). */
export function step9Text(plan: Plan, o: Step9Options, chain: ChainConfig = V1_CHAINS.ethereum, l2: L2Action[] = []): { title: string; summary: string } {
    const a = plan.addresses;
    const r = REGISTRY_V2_LAUNCH;
    const w = wordsFor(chain);
    const title = `ZIP-${String(o.zip).padStart(3, "0")}${w.test ? " (test)" : ""}: Zenland v2 on ${w.network}`;
    const intro = w.test
        ? [
              "Testnet launch: the test copy of the Zenland DAO votes the same upgrade the real DAO will vote on Ethereum, so every step (propose, vote, queue, execute, the checks after) is tried first. Test tokens only.",
              "",
          ]
        : [];
    const otherChains = w.test
        ? `On Arbitrum Sepolia and Base Sepolia Zenland v2 already runs at the same factory address ${chain.profile.factoryProxy}, owned by this timelock's L2 alias ${chain.profile.timelockAlias}. This proposal also labels version 2 there "2.0.0" through the official bridges (an Arbitrum retryable ticket and a Base deposit), the way the real DAO will change settings on Arbitrum and Base.`
        : `Zenland v2 also launches on Arbitrum and Base, and on Polygon about a week later, at the same factory address ${chain.profile.factoryProxy}. There the factory belongs to this DAO from the transaction that creates it, and the fee manager is handed over right after its tokens are listed: on Arbitrum and Base through this timelock's L2 alias, on Polygon through a receiver that obeys only this timelock via Polygon's official bridge. Fees there go to the same DAO-only addresses. Nothing in this proposal touches those chains.`;
    const summary = [
        ...intro,
        `Upgrades the Zenland escrow factory on ${w.network} to v2 and sets the rules of the new agent registry.`,
        "",
        "## What changes",
        "",
        "- **Seller offers.** A seller signs an offer (price, token, agent, terms). The buyer pays it in one transaction and the escrow starts at once. The escrow address is known before anyone pays.",
        "- **Buyer orders.** A buyer funds an order; sellers apply; the buyer picks one or cancels for a full refund while no seller is picked.",
        "- **Open market.** Offers and orders can be published on-chain, with their terms text, so zen.land can list them without a database.",
        "- **Smart wallets.** Offers signed by smart-contract wallets (ERC-1271), also before the wallet exists (ERC-6492), are accepted.",
        "- **Agents.** New escrows (version 2) don't call the agent registry: any address can be named as agent. zen.land shows whether it is a registered agent and whether its stake covers the deal. Agent fees are part of the signed terms.",
        "- **Fees** are taken when the seller commits; a cancelled, declined or expired order refunds everything.",
        `- **New agent registry.** An agent who wants to leave waits ${r.unstakeCooldown / 86_400n} days, and ${w.dao} can slash or freeze the stake until the agent withdraws. It starts with today's rules: at least ${usd(r.minStablecoinStake)} in a stablecoin and ${formatUnits(r.minDaoTokenStake, 18)} ${w.token}, agent fees up to ${Number(r.maxAssignmentFeeBps) / 100} %, maximum deal value ${r.mavMultiplier} × the stablecoin stake.${w.test ? "" : " The 11 agents of the old registry are asked to move."}`,
        "",
        "## What stays",
        "",
        `- The factory address, its owner (${w.dao}'s timelock), the fee manager, fees, tokens and the 1-hour seller accept time.`,
        "- Every existing escrow keeps its code and its agent registry. Version 1 escrows can still be created as before.",
        "- Storage: the nine v1 variables keep their slots; v2 state lives in its own ERC-7201 namespace. Checked on-chain before this proposal and in a fork rehearsal of this exact proposal through this governor.",
        "- Money in an escrow can't be moved by the DAO or by any upgrade: escrows never call the factory back.",
        "",
        "## Contracts",
        "",
        `Deployed by ${chain.profile.deployer}${w.test ? "" : " and verified on Etherscan"}. Source: ${o.sourceUrl}`,
        "",
        `- EscrowFactoryV2 implementation: ${a.factoryImpl}`,
        `- EscrowImplementationV2 (escrow version 2): ${a.escrowV2}`,
        `- Erc6492Deployer (smart-wallet signatures): ${a.sigDeployer}`,
        `- AgentRegistryV2 (owner: ${w.dao}'s timelock): ${a.registryV2}`,
        "",
        "## Review",
        "",
        `Security review summary: ${o.auditUrl}`,
        "",
        "## Other chains",
        "",
        otherChains,
    ].join("\n");
    return { title, summary };
}

/**
 * The proposal input from an Ethereum-side plan (Ethereum, or the testnet launch's Sepolia) whose deployer part is
 * done, plus any L2 actions (testnet only). Pure.
 */
export function step9Input(plan: Plan, o: Step9Options, chain: ChainConfig = V1_CHAINS.ethereum, l2: L2Action[] = []): ProposalInput {
    if (plan.chain !== chain.name || chain.mode !== "upgrade") {
        throw new Step9Refused(`step 9 is the proposal of an upgrade chain (ethereum, sepolia), not ${plan.chain}'s`);
    }
    for (const x of l2) {
        if (x.chain.profile !== chain.profile || x.chain.mode !== "fresh") throw new Step9Refused(`${x.chain.name} is not a new chain of ${chain.name}'s profile`);
    }
    if (plan.txs.length > 0) {
        throw new Step9Refused(
            `the deployer's part isn't on chain yet: ${plan.txs.length} transaction(s) left from nonce ${plan.startNonce} ` +
                `(node deploy/v2/print-plan.ts ethereum). The factory implementation's address is known only once it exists.`,
        );
    }
    if (!plan.addresses.registryV2) throw new Step9Refused("no AgentRegistryV2 found on Ethereum");
    if (!plan.daoActions.some((x) => x.signature.startsWith("upgradeToAndCall"))) throw new Step9Refused("no upgrade in the plan's DAO actions");
    const { title, summary } = step9Text(plan, o, chain, l2);
    const arg = (v: unknown) => (typeof v === "bigint" ? v.toString() : v);
    return {
        ...(chain.profile.name === "testnet" ? { network: "sepolia" as const, timelock: chain.profile.timelock } : {}),
        title,
        summary,
        actions: [
            ...plan.daoActions.map((x) => ({ chain: builderChain(chain.name), target: x.target, signature: x.signature, args: x.args.map(arg) })),
            ...l2.map((x) => ({ chain: builderChain(x.chain.name), target: x.target, signature: x.signature, args: x.args.map(arg) })),
        ],
    };
}

/**
 * The L2 actions that ride along with the testnet upgrade: each new chain's own DAO actions (the version-2 label),
 * once its stack is deployed and owned by the alias, each simulated from the alias on its L2 (a Base deposit that
 * fails is not replayable). Mainnet has none: its labels can come with a later proposal (spec §10).
 */
export async function l2LabelActions(chain: ChainConfig, release: Release, clients: Partial<Record<ChainName, PublicClient>> = {}): Promise<L2Action[]> {
    if (chain.profile.name !== "testnet") return [];
    const out: L2Action[] = [];
    for (const l2 of Object.values(TESTNET_CHAINS).filter((c) => c.mode === "fresh")) {
        const client = clients[l2.name] ?? (createPublicClient({ transport: http(l2.rpc) }) as PublicClient);
        const plan = buildPlan(await readChainState(client, l2, release), l2, release);
        if (plan.txs.length > 0) throw new Step9Refused(`${l2.name}: the deployer's part isn't on chain yet (${plan.txs.length} transaction(s) left)`);
        const owner = await client.readContract({ address: l2.profile.factoryProxy, abi: READ_ABI, functionName: "owner" });
        if (owner.toLowerCase() !== l2.profile.timelockAlias.toLowerCase()) throw new Step9Refused(`${l2.name}: factory owner is ${owner}, not the alias`);
        for (const x of plan.daoActions) {
            const data = encodeFunctionData({ abi: parseAbi([`function ${x.signature}`]), args: x.args as any });
            try {
                await client.call({ account: l2.profile.timelockAlias, to: x.target, data });
            } catch (e) {
                throw new Step9Refused(`${l2.name}: ${x.signature} from the alias would revert: ${(e as Error).message.split("\n")[0]}`);
            }
            out.push({ chain: l2, target: x.target, signature: x.signature, args: x.args });
        }
    }
    return out;
}

/**
 * Reads Ethereum (or Sepolia for the test DAO, or a fork of either), checks everything the proposal relies on, and
 * builds it. `l2Clients` overrides the L2 readers (testnet only; default: each chain's public RPC).
 */
export async function buildStep9(
    client: PublicClient,
    release: Release,
    o: Step9Options,
    chain: ChainConfig = V1_CHAINS.ethereum,
    l2Clients: Partial<Record<ChainName, PublicClient>> = {},
) {
    const { governor: GOVERNOR, timelock: TIMELOCK, factoryProxy: FACTORY_PROXY, ethereum: ETHEREUM_EXISTING } = chain.profile;
    const state = await readChainState(client, chain, release);
    const plan = buildPlan(state, chain, release);
    const l2 = await l2LabelActions(chain, release, l2Clients);
    const input = step9Input(plan, o, chain, l2);

    const read = <T>(address: Address, functionName: string, abi: readonly unknown[] = READ_ABI) =>
        client.readContract({ address, abi: abi as any, functionName: functionName as any }) as Promise<T>;
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

    if (!state.proxy.implementation || !same(state.proxy.implementation, ETHEREUM_EXISTING.factoryImplV1)) {
        throw new Step9Refused(`the factory's implementation is ${state.proxy.implementation}, not v1 ${ETHEREUM_EXISTING.factoryImplV1}: already upgraded?`);
    }
    if (state.proxy.initialized !== 1n) throw new Step9Refused(`factory _initialized is ${state.proxy.initialized}, not 1 (spec §9)`);
    for (const [what, address] of [["factory", FACTORY_PROXY], ["AgentRegistryV2", plan.addresses.registryV2!]] as const) {
        const owner = await read<Address>(address, "owner");
        if (!same(owner, TIMELOCK)) throw new Step9Refused(`${what} owner is ${owner}, not the timelock`);
    }
    const governorTimelock = await read<Address>(GOVERNOR, "timelock", GOVERNOR_ABI);
    if (!same(governorTimelock, TIMELOCK)) throw new Step9Refused(`governor ${GOVERNOR}'s timelock is ${governorTimelock}`);
    const v1 = await read<readonly bigint[]>(ETHEREUM_EXISTING.agentRegistryV1, "getParameters");
    const launch = Object.values(REGISTRY_V2_LAUNCH);
    if (v1.some((v, i) => v !== launch[i])) {
        throw new Step9Refused(`the v1 registry's parameters are now ${v1.join(", ")}, not ${launch.join(", ")}: update REGISTRY_V2_LAUNCH (config.ts)`);
    }

    // The profile's own timelock (it was checked against the governor above): the retired V1 profile's is the old DAO's,
    // which the builder no longer takes from the launch file (Z19); the CLI refuses --chain ethereum anyway.
    const proposal = buildProposal(input, { timelock: TIMELOCK });
    const id = proposalId(proposal);
    const hashed = (await client.readContract({
        address: GOVERNOR,
        abi: GOVERNOR_ABI,
        functionName: "hashProposal",
        args: [proposal.governor.targets, proposal.governor.values, proposal.governor.calldatas, proposal.descriptionHash],
    })) as bigint;
    if (hashed !== id) throw new Step9Refused(`governor's hashProposal ${hashed} ≠ local id ${id}`);

    const g = proposal.governor;
    const calls = {
        propose: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "propose", args: [g.targets, g.values, g.calldatas, g.description] }),
        voteFor: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "castVote", args: [id, 1] }),
        queue: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "queue", args: [g.targets, g.values, g.calldatas, proposal.descriptionHash] }),
        execute: encodeFunctionData({ abi: GOVERNOR_ABI, functionName: "execute", args: [g.targets, g.values, g.calldatas, proposal.descriptionHash] }),
    };
    const timing = {
        votingDelay: await read<bigint>(GOVERNOR, "votingDelay", GOVERNOR_ABI),
        votingPeriod: await read<bigint>(GOVERNOR, "votingPeriod", GOVERNOR_ABI),
        proposalThreshold: await read<bigint>(GOVERNOR, "proposalThreshold", GOVERNOR_ABI),
        timelockDelay: await read<bigint>(TIMELOCK, "getMinDelay"),
    };
    return { chain, plan, input, proposal, proposalId: id, calls, timing };
}

export type Step9 = Awaited<ReturnType<typeof buildStep9>>;

/** The page the owner (or step 12's runbook) reads: description, then how to submit. */
export function step9Markdown(s: Step9): string {
    const h = (sec: bigint) => `${Number(sec) / 3600} h`;
    const { governor: GOVERNOR, timelock: TIMELOCK, proposer } = s.chain.profile;
    const w = wordsFor(s.chain);
    const flag = w.test ? ` --chain ${s.chain.name}` : "";
    return [
        s.proposal.governor.description,
        "---",
        "",
        "## How to submit (not part of the description)",
        "",
        `Governor ${GOVERNOR} (timelock ${TIMELOCK}). Proposal id ${s.proposalId}.`,
        `Proposing needs ${formatUnits(s.timing.proposalThreshold, 18)} ${w.token} of votes; ${proposer} holds them, self-delegated.`,
        `Voting starts ${h(s.timing.votingDelay)} after proposing and lasts ${h(s.timing.votingPeriod)}; then queue, wait ${h(s.timing.timelockDelay)}, execute.`,
        `Execute attaches ${s.proposal.executeValueWei} wei (an Arbitrum ticket's gas; Ethereum and Base actions cost nothing extra). Anyone may queue and execute.`,
        "",
        "Before proposing: re-run `node docs/v2-spec/check-factory-layout.mjs` and the fork rehearsal",
        "(`ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/Step9ProposalFork.test.ts`),",
        "both against that day's chain.",
        "",
        "| Step | From | To | Calldata |",
        "|---|---|---|---|",
        `| 1. propose | ${proposer} | ${GOVERNOR} | \`${s.calls.propose}\` |`,
        `| 2. vote For (after the delay) | ${proposer} | ${GOVERNOR} | \`${s.calls.voteFor}\` |`,
        `| 3. queue (after the vote) | anyone | ${GOVERNOR} | \`${s.calls.queue}\` |`,
        `| 4. execute (after the timelock) | anyone | ${GOVERNOR} | \`${s.calls.execute}\` |`,
        "",
        `After execute: \`node deploy/v2/check-chain.ts ${s.chain.name}\` must show every line ok, none pending` +
            (w.test ? "; then `node deploy/v2/check-chain.ts arbitrumSepolia baseSepolia` (the labels, after the bridges deliver)." : "."),
        `Commands: \`node deploy/v2/govern.ts state${flag}\`, then \`… queue${flag}\` and \`… execute${flag}\`.`,
        "",
    ].join("\n");
}

/** Where proposal.ts writes and govern.ts reads a chain's proposal (mainnet keeps the runbook's step9-proposal.*). */
export function proposalPaths(chainName: ChainName): { json: URL; md: URL } {
    const base = chainName === "ethereum" ? "step9-proposal" : `step9-proposal.${chainName}`;
    return { json: new URL(`./out/${base}.json`, import.meta.url), md: new URL(`./out/${base}.md`, import.meta.url) };
}

async function main() {
    const args = process.argv.slice(2);
    const opt = (name: string) => {
        const i = args.indexOf(name);
        return i >= 0 ? args[i + 1] : undefined;
    };
    const zip = Number(opt("--zip"));
    if (!Number.isInteger(zip) || zip < 1) {
        console.error("usage: node deploy/v2/proposal.ts --zip <n> [--chain sepolia] [--rpc <url>] [--audit-url <url>] [--source-url <url>]");
        process.exit(2);
    }
    const chainName = opt("--chain") ?? "sepolia";
    // Z19: the live factory is never upgraded, so step 9's mainnet proposal is retired; this builds the testnet stacks' vote.
    if (chainName === "ethereum") throw new Error("Z19: step 9's mainnet upgrade is retired (the live factory is never upgraded); --chain sepolia only");
    const chain = chainByName(chainName);
    const rpc = opt("--rpc") ?? chain.rpc;
    const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
    let s: Step9;
    try {
        const urls = { auditUrl: opt("--audit-url") ?? DEFAULT_URLS.auditUrl, sourceUrl: opt("--source-url") ?? DEFAULT_URLS.sourceUrl };
        if ((await client.getChainId()) !== chain.chainId) throw new Step9Refused(`${rpc} is not ${chain.name}`);
        s = await buildStep9(client, loadRelease({ deployer: chain.profile.deployer }), { zip, ...urls }, chain);
    } catch (e) {
        console.error(`refused: ${(e as Error).message}`);
        process.exit(1);
    }
    const paths = proposalPaths(chain.name);
    mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
    const json = proposalToJson({ ...s.proposal, proposalId: s.proposalId, calls: s.calls, timing: s.timing } as unknown as Proposal);
    writeFileSync(paths.json, json + "\n");
    writeFileSync(paths.md, step9Markdown(s));
    console.log(s.proposal.governor.description);
    console.log(`proposal id ${s.proposalId}; ${s.proposal.messages.length} timelock calls; written to ${paths.json.pathname}, .md`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
