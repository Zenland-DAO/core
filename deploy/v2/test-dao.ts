#!/usr/bin/env node
/**
 * @fileoverview The test Zenland DAO on Ethereum Sepolia (v2-plan steps T1 and T1b, decisions Z16, Z17): a copy of
 * mainnet's Zenland DAO as it is today, for the testnet launch. The DAO's app plays its votes against
 * it and the v2 upgrade vote (step T3) runs on it.
 *
 * Three copies exist (`--dao 1|2|3`, default 3). Test DAO 1 (T1) gave mainnet's 10 M share to the same
 * address as on mainnet, so no test key can vote with it (Z17); it is left as it is. Test DAO 2 (T1b) gives that share to TEST_VOTER, a test
 * key; left as it is too (Z18). Test DAO 3 (T1c, Z18) is test DAO 2 with the **fast timing profile**
 * (FAST_TIMINGS: 60 s voting delay, 300 s period, 60 s timelock) so a vote takes minutes, not days; every other value
 * is still mainnet's. It is the one the testnet launch uses (config.ts TEST_DAO).
 *
 *   node deploy/v2/test-dao.ts plan  [--dao 3]                                read-only: mainnet's values, what is left
 *   TESTNET_KEY_FILE=<key json> node deploy/v2/test-dao.ts send [--dao 3] [--rpc <anvil fork of Sepolia>]
 *   node deploy/v2/test-dao.ts check [--dao 1|2|3] [--rpc <url>]              read-only: every value against mainnet
 *
 * Rules this file encodes:
 * - Token, governor and timelock are EIP-1167 clones of **the implementations mainnet's clones point at**, read from
 *   mainnet's clone bytecode; the same addresses carry the same code on Sepolia (checked before anything is sent).
 *   Each clone is made and initialised in one transaction (CreateX `deployCreateClone`), so nobody can initialise it
 *   first.
 * - Every setting is read live from mainnet: voting delay and period, proposal threshold, quorum, timelock delay,
 *   manager, the holders' balances. Only a copy with a timing profile (test DAO 3) replaces the three timings, and
 *   `check` then compares those three with the profile and everything else with mainnet. Mainnet's DAO has no veto and a 1 % quorum today; the O17 rules (veto, 8 %,
 *   2 days) arrive by the hub's vote 1, as they will on mainnet (Z16).
 * - Roles end as on mainnet: the governor is the only proposer and canceller, anyone executes, the timelock is its own
 *   admin. The test key renounces its admin role last and keeps only the supply mainnet's listed holders don't hold
 *   (test ZEN for test agents' stakes): far below the proposal threshold, no role.
 * - Only Sepolia; the test key never signs on a mainnet chain. `send` is resumable: it reads what exists and sends
 *   only what is missing. Addresses go to the copy's file in deploy/deployments/ (not for a --rpc dry run).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    createPublicClient,
    createWalletClient,
    decodeEventLog,
    encodeFunctionData,
    formatUnits,
    getAddress,
    http,
    keccak256,
    parseAbi,
    toBytes,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { CREATEX, LARGEST_V1_HOLDER, TEST_VOTER } from "./config.ts";
import { TEST_DEPLOYER, readTestKey } from "./testnet.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));

/** The three timings a fast copy uses instead of mainnet's (owner 2026-12-18, Z18). Everything else stays mainnet's. */
export interface Timings {
    votingDelay: bigint;
    votingPeriod: bigint;
    minDelay: bigint;
}
export const FAST_TIMINGS: Timings = { votingDelay: 60n, votingPeriod: 300n, minDelay: 60n };

/** The Sepolia copies: where each is recorded, who holds mainnet's LARGEST_V1_HOLDER share, and a timing profile. */
export const TEST_DAOS = {
    1: { file: `${CORE}deploy/deployments/sepolia-test-dao.json`, voter: LARGEST_V1_HOLDER, timings: undefined },
    2: { file: `${CORE}deploy/deployments/sepolia-test-dao-2.json`, voter: TEST_VOTER, timings: undefined },
    3: { file: `${CORE}deploy/deployments/sepolia-test-dao-3.json`, voter: TEST_VOTER, timings: FAST_TIMINGS },
} as const satisfies Record<number, { file: string; voter: Address; timings: Timings | undefined }>;
export type TestDaoNumber = keyof typeof TEST_DAOS;
/** The only copy `send` may still write to; older copies stay as they are (Z17, Z18). */
export const SENDABLE_TEST_DAO: TestDaoNumber = 3;

/** Mainnet's settings with a copy's timing profile in place of the three timings (none: unchanged). */
export function withTimings(m: DaoSettings, timings: Timings | undefined): DaoSettings {
    return timings ? { ...m, ...timings } : m;
}

/** Who holds a copied mainnet holder's share on Sepolia: the copy's voter takes the largest holder's place. */
export function holderOnTestnet(mainnetHolder: Address, voter: Address): Address {
    return getAddress(mainnetHolder) === getAddress(LARGEST_V1_HOLDER) ? getAddress(voter) : getAddress(mainnetHolder);
}
const SEPOLIA_ID = 11155111;
const MAINNET_CHAIN_IDS = new Set([1, 42161, 8453, 137]);
const SEPOLIA_RPC = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const ETHEREUM_RPC = process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com";

/** Mainnet's Zenland DAO (CreateDAO clones). */
export const MAINNET_DAO = {
    token: "0xa6bE5AE3bC634cF44439845365a01c2Cd705F32D",
    governor: "0x21D329b01BE3669e2501F1c6c964EB5464d36DB6",
    timelock: "0xA9790aC657BD38C8Ef2568c1642b02d2B96F20dD",
} as const satisfies Record<string, Address>;

/** The holders whose mainnet balances are copied (owner, 2026-12-17, Z16). The timelock's is copied too. */
export const COPIED_HOLDERS: Address[] = [
    LARGEST_V1_HOLDER, // from test DAO 2 on, TEST_VOTER holds its share
    "0x51E130E2d07aeC292ab381a2C3de8204EAA672ad",
    "0x2dEed2ebE9c1F177a541744C45c500F872D3aD8a", // the v1 deployer and manager
];

export const TEST_NAMES = { token: "ZEN Token (test)", symbol: "tZEN", governor: "Zenland DAO (test)" } as const;

const ROLES = {
    admin: "0x0000000000000000000000000000000000000000000000000000000000000000" as Hex,
    proposer: keccak256(toBytes("PROPOSER_ROLE")),
    canceller: keccak256(toBytes("CANCELLER_ROLE")),
    executor: keccak256(toBytes("EXECUTOR_ROLE")),
};

const ABI = parseAbi([
    "function initialize(string name, string symbol, uint256 totalSupply, address mintTo)",
    "function initialize(uint256 minDelay, address admin)",
    "function initialize(string name, address token, address timelock, uint48 votingDelay, uint32 votingPeriod, uint256 proposalThreshold, address initialManager)",
    "function deployCreateClone(address implementation, bytes data) payable returns (address)",
    "event ContractCreation(address indexed newContract)",
    "function totalSupply() view returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function delegates(address) view returns (address)",
    "function getVotes(address) view returns (uint256)",
    "function transfer(address to, uint256 amount) returns (bool)",
    "function name() view returns (string)",
    "function symbol() view returns (string)",
    "function votingDelay() view returns (uint256)",
    "function votingPeriod() view returns (uint256)",
    "function proposalThreshold() view returns (uint256)",
    "function quorumNumerator() view returns (uint256)",
    "function manager() view returns (address)",
    "function timelock() view returns (address)",
    "function token() view returns (address)",
    "function CLOCK_MODE() view returns (string)",
    "function daoVersion() view returns (string)",
    "function getMinDelay() view returns (uint256)",
    "function hasRole(bytes32 role, address account) view returns (bool)",
    "function grantRole(bytes32 role, address account)",
    "function renounceRole(bytes32 role, address account)",
]);

// ─────────────────────────────── mainnet's values ───────────────────────────────

export interface DaoSettings {
    implementations: { token: Address; governor: Address; timelock: Address };
    totalSupply: bigint;
    votingDelay: bigint;
    votingPeriod: bigint;
    proposalThreshold: bigint;
    quorumNumerator: bigint;
    minDelay: bigint;
    manager: Address;
    /** Copied holders and the timelock, with mainnet's balances. */
    shares: { holder: Address | "timelock"; amount: bigint }[];
}

/** The implementation an EIP-1167 clone delegates to, or throws if the code is not a minimal proxy. */
export function cloneTarget(code: Hex | undefined): Address {
    const m = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code ?? "");
    if (!m) throw new Error("not an EIP-1167 clone");
    return getAddress(`0x${m[1]}`);
}

/** What the test key keeps: the supply the copied holders and the timelock don't hold on mainnet. */
export function testKeyRemainder(totalSupply: bigint, shares: DaoSettings["shares"]): bigint {
    const sum = shares.reduce((s, x) => s + x.amount, 0n);
    if (sum > totalSupply) throw new Error(`shares ${sum} exceed the supply ${totalSupply}`);
    return totalSupply - sum;
}

export async function readMainnet(eth: PublicClient): Promise<DaoSettings> {
    if ((await eth.getChainId()) !== 1) throw new Error("the mainnet RPC is not on chain 1");
    const r = (address: Address, functionName: any, args: any[] = []) => eth.readContract({ address, abi: ABI, functionName, args } as any) as Promise<any>;
    const impl = async (a: Address) => cloneTarget(await eth.getCode({ address: a }));
    const { token, governor, timelock } = MAINNET_DAO;
    const shares: DaoSettings["shares"] = [];
    for (const h of COPIED_HOLDERS) shares.push({ holder: h, amount: await r(token, "balanceOf", [h]) });
    shares.push({ holder: "timelock", amount: await r(token, "balanceOf", [timelock]) });
    return {
        implementations: { token: await impl(token), governor: await impl(governor), timelock: await impl(timelock) },
        totalSupply: await r(token, "totalSupply"),
        votingDelay: await r(governor, "votingDelay"),
        votingPeriod: await r(governor, "votingPeriod"),
        proposalThreshold: await r(governor, "proposalThreshold"),
        quorumNumerator: await r(governor, "quorumNumerator"),
        minDelay: await r(timelock, "getMinDelay"),
        manager: getAddress(await r(governor, "manager")),
        shares,
    };
}

// ─────────────────────────────── the Sepolia copy ───────────────────────────────

export interface TestDao {
    chainId: number;
    token?: Address;
    governor?: Address;
    timelock?: Address;
    /** Block of the first clone (the hub's and SDK's start block). */
    startBlock?: string;
    txs: { label: string; hash: Hex }[];
    mainnetCopiedAt?: string;
}

interface Clients {
    pub: PublicClient;
    wallet: ReturnType<typeof createWalletClient>;
    account: PrivateKeyAccount;
}

async function send(c: Clients, label: string, to: Address, data: Hex, log: (s: string) => void) {
    await c.pub.call({ account: c.account.address, to, data }).catch((e: Error) => {
        throw new Error(`${label} would revert, not sent: ${e.message.split("\n")[0]}`);
    });
    const gas = ((await c.pub.estimateGas({ account: c.account.address, to, data })) * 125n) / 100n;
    const hash = await c.wallet.sendTransaction({ account: c.account, chain: c.wallet.chain, to, data, gas } as any);
    const receipt = await c.pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${label} reverted in ${hash}`);
    log(`  sent: ${label} (gas ${receipt.gasUsed}) ${hash}`);
    return receipt;
}

async function clone(c: Clients, dao: TestDao, label: string, implementation: Address, init: Hex, save: () => void, log: (s: string) => void) {
    const data = encodeFunctionData({ abi: ABI, functionName: "deployCreateClone", args: [implementation, init] });
    const receipt = await send(c, label, CREATEX, data, log);
    const created = receipt.logs
        .filter((l) => getAddress(l.address) === CREATEX)
        .map((l) => decodeEventLog({ abi: ABI, ...l }))
        .find((e) => e.eventName === "ContractCreation");
    if (!created) throw new Error(`${label}: no ContractCreation event in ${receipt.transactionHash}`);
    dao.txs.push({ label, hash: receipt.transactionHash });
    dao.startBlock ??= receipt.blockNumber.toString();
    const address = getAddress((created.args as { newContract: Address }).newContract);
    log(`    → ${address}`);
    return address;
}

/** Sends what is missing. `save` is called after every transaction so a stopped run resumes where it was. */
export async function deployTestDao(c: Clients, m: DaoSettings, dao: TestDao, voter: Address, save: () => void, log = console.log) {
    const me = c.account.address;
    for (const [k, a] of Object.entries(m.implementations)) {
        const [mainCode, sepCode] = await Promise.all([
            createPublicClient({ transport: http(ETHEREUM_RPC) }).getCode({ address: a }),
            c.pub.getCode({ address: a }),
        ]);
        if (!sepCode || keccak256(sepCode) !== keccak256(mainCode!)) throw new Error(`${k} implementation ${a} differs on Sepolia: refused`);
    }
    const r = (address: Address, functionName: any, args: any[] = []) => c.pub.readContract({ address, abi: ABI, functionName, args } as any) as Promise<any>;
    const call = async (label: string, to: Address, functionName: any, args: any[]) => {
        const receipt = await send(c, label, to, encodeFunctionData({ abi: ABI, functionName, args } as any), log);
        dao.txs.push({ label, hash: receipt.transactionHash });
        save();
    };

    if (!dao.timelock) {
        const init = encodeFunctionData({ abi: ABI, functionName: "initialize", args: [m.minDelay, me] });
        dao.timelock = await clone(c, dao, `timelock clone, initialize(${m.minDelay} s, test key)`, m.implementations.timelock, init, save, log);
        save();
    }
    if (!dao.token) {
        const init = encodeFunctionData({ abi: ABI, functionName: "initialize", args: [TEST_NAMES.token, TEST_NAMES.symbol, m.totalSupply, me] });
        dao.token = await clone(c, dao, `token clone, initialize("${TEST_NAMES.token}", ${TEST_NAMES.symbol}, ${formatUnits(m.totalSupply, 18)} to the test key)`, m.implementations.token, init, save, log);
        save();
    }
    if (!dao.governor) {
        const init = encodeFunctionData({
            abi: ABI,
            functionName: "initialize",
            args: [TEST_NAMES.governor, dao.token, dao.timelock, Number(m.votingDelay), Number(m.votingPeriod), m.proposalThreshold, m.manager],
        });
        dao.governor = await clone(c, dao, `governor clone, initialize("${TEST_NAMES.governor}", delay ${m.votingDelay} s, period ${m.votingPeriod} s, threshold ${formatUnits(m.proposalThreshold, 18)}, manager ${m.manager})`, m.implementations.governor, init, save, log);
        save();
    }
    // Public RPCs can lag a block behind the receipt: wait until each clone is visible before reading it.
    for (const a of [dao.timelock, dao.token, dao.governor]) {
        for (let i = 0; !(await c.pub.getCode({ address: a })); i++) {
            if (i > 30) throw new Error(`${a} still has no code on the RPC`);
            await new Promise((ok) => setTimeout(ok, 2000));
        }
    }
    if (!(await r(dao.timelock, "hasRole", [ROLES.proposer, dao.governor]))) await call("timelock.grantRole(PROPOSER, governor)", dao.timelock, "grantRole", [ROLES.proposer, dao.governor]);
    if (!(await r(dao.timelock, "hasRole", [ROLES.canceller, dao.governor]))) await call("timelock.grantRole(CANCELLER, governor)", dao.timelock, "grantRole", [ROLES.canceller, dao.governor]);
    for (const s of m.shares) {
        const to = s.holder === "timelock" ? dao.timelock : holderOnTestnet(s.holder, voter);
        const has: bigint = await r(dao.token, "balanceOf", [to]);
        if (has >= s.amount) continue;
        await call(`transfer ${formatUnits(s.amount - has, 18)} ${TEST_NAMES.symbol} → ${s.holder === "timelock" ? "timelock" : to}`, dao.token, "transfer", [to, s.amount - has]);
    }
    if (await r(dao.timelock, "hasRole", [ROLES.admin, me])) await call("timelock.renounceRole(DEFAULT_ADMIN, test key)", dao.timelock, "renounceRole", [ROLES.admin, me]);
}

// ─────────────────────────────── check ───────────────────────────────

/**
 * Reads the copy back. `m` is mainnet's settings as read; `timings` is the copy's profile: those three values are then
 * compared with the profile, all others still with mainnet.
 */
export async function checkTestDao(pub: PublicClient, m: DaoSettings, dao: TestDao, voter: Address, timings?: Timings) {
    const lines: { what: string; ok: boolean; detail?: string }[] = [];
    const expect = (what: string, got: unknown, want: unknown) => {
        const ok = String(got).toLowerCase() === String(want).toLowerCase();
        lines.push({ what, ok, detail: ok ? String(got) : `got ${got}, want ${want}` });
    };
    if (!dao.token || !dao.governor || !dao.timelock) {
        lines.push({ what: "test DAO deployed", ok: false, detail: "addresses missing" });
        return { lines, failed: 1, allOk: false };
    }
    const r = (address: Address, functionName: any, args: any[] = []) => pub.readContract({ address, abi: ABI, functionName, args } as any) as Promise<any>;
    const { token, governor, timelock } = dao;
    expect("token is a clone of mainnet's token implementation", cloneTarget(await pub.getCode({ address: token })), m.implementations.token);
    expect("governor is a clone of mainnet's governor implementation", cloneTarget(await pub.getCode({ address: governor })), m.implementations.governor);
    expect("timelock is a clone of mainnet's timelock implementation", cloneTarget(await pub.getCode({ address: timelock })), m.implementations.timelock);
    expect("token name", await r(token, "name"), TEST_NAMES.token);
    expect("token symbol", await r(token, "symbol"), TEST_NAMES.symbol);
    expect("token totalSupply", await r(token, "totalSupply"), m.totalSupply);
    expect("governor name", await r(governor, "name"), TEST_NAMES.governor);
    expect("governor token", await r(governor, "token"), token);
    expect("governor timelock", await r(governor, "timelock"), timelock);
    expect("governor CLOCK_MODE", await r(governor, "CLOCK_MODE"), "mode=timestamp");
    expect("governor daoVersion", await r(governor, "daoVersion"), "1.0.0");
    const t = timings ? { want: timings, from: "fast profile" } : { want: m, from: "mainnet" };
    expect(`votingDelay = ${t.from}`, await r(governor, "votingDelay"), t.want.votingDelay);
    expect(`votingPeriod = ${t.from}`, await r(governor, "votingPeriod"), t.want.votingPeriod);
    expect("proposalThreshold = mainnet", await r(governor, "proposalThreshold"), m.proposalThreshold);
    expect("quorumNumerator = mainnet", await r(governor, "quorumNumerator"), m.quorumNumerator);
    expect("manager = mainnet", await r(governor, "manager"), m.manager);
    expect(`timelock delay = ${t.from}`, await r(timelock, "getMinDelay"), t.want.minDelay);
    const role = (name: keyof typeof ROLES, who: Address) => r(timelock, "hasRole", [ROLES[name], who]);
    expect("governor is proposer", await role("proposer", governor), true);
    expect("governor is canceller", await role("canceller", governor), true);
    expect("anyone executes", await role("executor", "0x0000000000000000000000000000000000000000"), true);
    expect("timelock is its own admin", await role("admin", timelock), true);
    for (const name of ["admin", "proposer", "canceller", "executor"] as const) expect(`test key has no ${name} role`, await role(name, TEST_DEPLOYER), false);
    for (const h of COPIED_HOLDERS) {
        const who = holderOnTestnet(h, voter);
        expect(`no veto yet: ${who} not canceller (O17 comes by the hub's vote 1)`, await role("canceller", who), false);
    }
    if (getAddress(voter) !== getAddress(LARGEST_V1_HOLDER)) expect(`${LARGEST_V1_HOLDER} holds no tZEN here`, await r(token, "balanceOf", [LARGEST_V1_HOLDER]), 0n);
    for (const s of m.shares) {
        const who = s.holder === "timelock" ? timelock : holderOnTestnet(s.holder, voter);
        const label = s.holder === "timelock" ? "timelock" : s.holder === who ? who : `${who} (mainnet ${s.holder}'s share)`;
        expect(`balance ${label} = mainnet`, await r(token, "balanceOf", [who]), s.amount);
        expect(`${label} delegates to itself`, await r(token, "delegates", [who]), who);
    }
    expect("test key keeps the rest", await r(token, "balanceOf", [TEST_DEPLOYER]), testKeyRemainder(m.totalSupply, m.shares));
    const failed = lines.filter((l) => !l.ok).length;
    return { lines, failed, allOk: failed === 0 };
}

// ─────────────────────────────── CLI ───────────────────────────────

async function main() {
    const args = process.argv.slice(2);
    const rpcFlag = args.indexOf("--rpc");
    const rpcOverride = rpcFlag >= 0 ? args.splice(rpcFlag, 2)[1] : undefined;
    const daoFlag = args.indexOf("--dao");
    const daoNumber = Number(daoFlag >= 0 ? args.splice(daoFlag, 2)[1] : SENDABLE_TEST_DAO) as TestDaoNumber;
    if (!TEST_DAOS[daoNumber]) throw new Error(`--dao must be one of ${Object.keys(TEST_DAOS).join(", ")}`);
    const { file: TEST_DAO_FILE, voter, timings } = TEST_DAOS[daoNumber];
    const [cmd = "plan"] = args;
    const rpc = rpcOverride ?? SEPOLIA_RPC;
    const pub = createPublicClient({ transport: http(rpc) }) as PublicClient;
    const chainId = await pub.getChainId();
    if (MAINNET_CHAIN_IDS.has(chainId) || chainId !== SEPOLIA_ID) throw new Error(`RPC is on chain ${chainId}, not Sepolia: refused`);

    const m = await readMainnet(createPublicClient({ transport: http(ETHEREUM_RPC) }) as PublicClient);
    const dryRun = !!rpcOverride;
    const dao: TestDao = !dryRun && existsSync(TEST_DAO_FILE) ? JSON.parse(readFileSync(TEST_DAO_FILE, "utf8")) : { chainId, txs: [] };
    dao.mainnetCopiedAt ??= new Date().toISOString();
    const save = () => {
        if (!dryRun) writeFileSync(TEST_DAO_FILE, JSON.stringify(dao, null, 2) + "\n");
    };

    console.log(`mainnet Zenland DAO (read live): delay ${m.votingDelay} s, period ${m.votingPeriod} s, threshold ${formatUnits(m.proposalThreshold, 18)}, quorum ${m.quorumNumerator} %, timelock ${m.minDelay} s, manager ${m.manager}`);
    for (const s of m.shares) console.log(`  ${s.holder}: ${formatUnits(s.amount, 18)}`);
    console.log(`  test key keeps ${formatUnits(testKeyRemainder(m.totalSupply, m.shares), 18)}`);
    console.log(`  (test DAO ${daoNumber}: ${LARGEST_V1_HOLDER}'s share goes to ${voter})`);
    if (timings) console.log(`  (test DAO ${daoNumber} uses the fast profile: delay ${timings.votingDelay} s, period ${timings.votingPeriod} s, timelock ${timings.minDelay} s)`);
    console.log(`Sepolia via ${dryRun ? "a local RPC (dry run, nothing written)" : "its public RPC"}; test DAO ${daoNumber} so far: ${dao.timelock ? `timelock ${dao.timelock}, token ${dao.token}, governor ${dao.governor}` : "none"}`);

    if (cmd === "send") {
        const keyFile = process.env.TESTNET_KEY_FILE;
        if (!keyFile || !existsSync(keyFile)) throw new Error("set TESTNET_KEY_FILE to the test key's JSON file (outside every repo)");
        const account = privateKeyToAccount(readTestKey(keyFile));
        if (getAddress(account.address) !== getAddress(TEST_DEPLOYER)) throw new Error(`key file is for ${account.address}, not the test key`);
        const chain = { id: SEPOLIA_ID, name: "sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
        const wallet = createWalletClient({ account, chain, transport: http(rpc) });
        if (daoNumber !== SENDABLE_TEST_DAO) throw new Error(`only test DAO ${SENDABLE_TEST_DAO} is sent to (older copies stay as they are, Z17, Z18)`);
        await deployTestDao({ pub, wallet, account }, withTimings(m, timings), dao, voter, save);
    }
    if (cmd === "send" || cmd === "check") {
        const r = await checkTestDao(pub, m, dao, voter, timings);
        for (const l of r.lines) console.log(`  ${l.ok ? "ok  " : "FAIL"}  ${l.what}${l.detail ? `: ${l.detail}` : ""}`);
        console.log(`test DAO ${daoNumber}: ${r.failed} failed, ${r.lines.length - r.failed} ok`);
        process.exit(r.allOk ? 0 : 1);
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
