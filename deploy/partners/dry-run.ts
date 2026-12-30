/**
 * @fileoverview Dry run of the partner contracts on local forks (spec §8). Nothing is sent to a real chain.
 *
 *   npx hardhat build --build-profile production
 *   npx hardhat run --build-profile production deploy/partners/dry-run.ts                  # the 4 mainnet chains
 *   CHAINS=sepolia,arbitrumSepolia,baseSepolia npx hardhat run --build-profile production deploy/partners/dry-run.ts
 *   npx hardhat build
 *
 * Where the v2 stack is live (Ethereum, Arbitrum, Base, the testnets) the fork uses it as it is, with the DAO's real
 * addresses. Where it isn't (Polygon), v2's own dry run deploys it on the fork first (deploy/v2/forkRun.ts).
 *
 * Then per chain: plan → send → check → one month end to end. On Ethereum, Arbitrum and Base the sender is the v2
 * launch key, impersonated, with the balance and nonce it really has, so a key that can't pay fails here; elsewhere a
 * throwaway key (CreateX, unprotected salts: any key gives the same addresses). The month runs on the real tokens: the owner (impersonated timelock / alias / Fx receiver) sends each token from the
 * treasury to PartnerPayouts and sets a root made with deploy/partners/tree.ts; a stranger claims for two accounts;
 * a second claim reverts. Writes deploy/partners/out/dry-run.md (not committed). Exit code 1 on any failure.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import hre from "hardhat";
import { encodeAbiParameters, formatEther, keccak256, numberToHex, pad, parseAbi, parseEther, type Address, type Hex, type PublicClient } from "viem";
import type { ChainConfig } from "../v2/config.ts";
import { dryRunChain, type ForkConn } from "../v2/forkRun.ts";
import { loadRelease } from "../v2/release.ts";
import { isMainnet, launchKeyAddress, MAINNET_SEND_CHAIN_IDS, partnersChain, partnersChains, resolvePayoutsOwner, type PartnersChainName } from "./config.ts";
import { formatPartnersChecks, runPartnersChecks } from "./check.ts";
import { executePartnersPlan } from "./execute.ts";
import { formatPartnersPlan, loadPartnersRelease, planPartners } from "./plan.ts";
import { buildPayoutTree, findClaim } from "./tree.ts";

const FORK_NETWORK: Record<PartnersChainName, string> = {
    ethereum: "ethereumFork",
    arbitrum: "arbitrumFork",
    base: "baseFork",
    polygon: "polygonFork",
    sepolia: "sepoliaFork",
    arbitrumSepolia: "arbitrumSepoliaFork",
    baseSepolia: "baseSepoliaFork",
};

/** Sends the deployments where the launch key must not: any key works with CreateX; nobody has this one's private key. */
const THROWAWAY: Address = "0x0000000000000000000000000000000000ca11e7";
const STRANGER: Address = "0x000000000000000000000000000000000000beef";
const ACCOUNTS: Address[] = ["0x00000000000000000000000000000000000a11ce", "0x0000000000000000000000000000000000000b0b"];

const ERC20 = parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function transfer(address to, uint256 amount)", // no bool: Ethereum's USDT returns nothing
]);
const PAYOUTS = parseAbi([
    "function setRoot(uint256 cycle, bytes32 root, string treeUri)",
    "function claim(address account, address token, uint256 cumulativeAmount, bytes32[] proof)",
    "function claimed(address account, address token) view returns (uint256)",
]);

/**
 * Gives `holder` `amount` of `token` on the fork by writing its balance slot: the first of slots 0–100 (mapping at a
 * plain slot) or OpenZeppelin v5's namespaced ERC20 storage whose write shows up in balanceOf.
 */
async function setTokenBalance(conn: any, pc: PublicClient, token: Address, holder: Address, amount: bigint) {
    const OZ5_ERC20 = "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00" as Hex;
    const bases: Hex[] = [...Array.from({ length: 101 }, (_, i) => numberToHex(i, { size: 32 })), OZ5_ERC20];
    for (const base of bases) {
        const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [holder, base]));
        const old = (await pc.getStorageAt({ address: token, slot })) ?? pad("0x0");
        await conn.networkHelpers.setStorageAt(token, slot, pad(numberToHex(amount), { size: 32 }));
        if ((await pc.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [holder] })) === amount) return;
        await conn.networkHelpers.setStorageAt(token, slot, old);
    }
    throw new Error(`no balance slot found for ${token}`);
}

async function asAccount<T>(conn: any, who: Address, f: (wallet: any) => Promise<T>, opts: { realBalance?: boolean } = {}): Promise<T> {
    await conn.networkHelpers.impersonateAccount(who);
    if (!opts.realBalance) await conn.networkHelpers.setBalance(who, parseEther("10"));
    try {
        return await f(await conn.viem.getWalletClient(who));
    } finally {
        await conn.networkHelpers.stopImpersonatingAccount(who);
    }
}

async function send(pc: PublicClient, wallet: any, to: Address, abi: any, functionName: string, args: unknown[]) {
    const hash = await wallet.writeContract({ address: to, abi, functionName, args, chain: wallet.chain, account: wallet.account });
    const r = await pc.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
    return r;
}

/** One month on the real tokens: fund from the treasury, set a root, claim for two accounts, refuse a second claim. */
async function oneMonth(conn: any, pc: PublicClient, chain: ChainConfig, owner: Address, payouts: Address): Promise<string[]> {
    const out: string[] = [];
    const entries = chain.tokens.flatMap((t, i) => ACCOUNTS.map((a, j) => ({ account: a, token: t.address, cumulative: BigInt(20_000_000 + 1_000_000 * (i * 2 + j)) })));
    const tree = buildPayoutTree(chain.chainId, payouts, entries);
    await asAccount(conn, owner, async (w) => {
        for (const t of chain.tokens) {
            const total = entries.filter((e) => e.token === t.address).reduce((s, e) => s + e.cumulative, 0n);
            await setTokenBalance(conn, pc, t.address, owner, total);
            await send(pc, w, t.address, ERC20, "transfer", [payouts, total]);
        }
        await send(pc, w, payouts, PAYOUTS, "setRoot", [202701n, tree.root, "dry-run"]);
    });
    await asAccount(conn, STRANGER, async (w) => {
        for (const e of entries) {
            const c = findClaim(tree, e.account, e.token)!;
            const before = await pc.readContract({ address: e.token, abi: ERC20, functionName: "balanceOf", args: [e.account] });
            const r = await send(pc, w, payouts, PAYOUTS, "claim", [e.account, e.token, c.cumulative, c.proof]);
            const after = await pc.readContract({ address: e.token, abi: ERC20, functionName: "balanceOf", args: [e.account] });
            if (after - before !== e.cumulative) throw new Error(`claim paid ${after - before}, owed ${e.cumulative}`);
            const sym = chain.tokens.find((t) => t.address === e.token)!.symbol;
            out.push(`claim ${sym} for ${e.account.slice(0, 8)}…: ${e.cumulative} paid, gas ${r.gasUsed}`);
        }
        const again = findClaim(tree, entries[0].account, entries[0].token)!;
        let refused = false;
        try {
            await pc.simulateContract({ address: payouts, abi: PAYOUTS, functionName: "claim", args: [entries[0].account, entries[0].token, again.cumulative, again.proof], account: STRANGER });
        } catch {
            refused = true;
        }
        if (!refused) throw new Error("a second claim of the same leaf was not refused");
        out.push("second claim of the same leaf refused");
    });
    for (const t of chain.tokens) {
        const left = await pc.readContract({ address: t.address, abi: ERC20, functionName: "balanceOf", args: [payouts] });
        if (left !== 0n) throw new Error(`${left} ${t.symbol} left in PartnerPayouts`);
    }
    return out;
}

const all = partnersChains();
const names = (process.env.CHAINS?.split(",") ?? ["ethereum", "arbitrum", "base", "polygon"]).map((s) => s.trim()) as PartnersChainName[];
const release = loadPartnersRelease();
const report: string[] = [`# Partner contracts dry run, ${new Date().toISOString().slice(0, 16)}Z (local forks, nothing sent)`, ""];
let failed = false;

for (const name of names) {
    const chain = partnersChain(name, all);
    console.log(`\n=== ${name} ===`);
    const conn = (await hre.network.connect(FORK_NETWORK[name])) as any;
    const pc = (await conn.viem.getPublicClient()) as PublicClient;
    try {
        const live = ((await pc.getCode({ address: chain.profile.factoryProxy })) ?? "0x") !== "0x";
        if (isMainnet(chain) && !live) {
            const v2 = await dryRunChain(conn as ForkConn, chain, loadRelease({ deployer: chain.profile.deployer }));
            if (v2.checks.failed || v2.checks.pending) throw new Error(`v2 stack dry run: ${v2.checks.failed} failed, ${v2.checks.pending} pending`);
            console.log("no v2 stack on this chain yet: deployed on the fork first");
        }
        const owner = await resolvePayoutsOwner(pc, chain);
        const plan = await planPartners(pc, chain, owner, release);
        console.log(formatPartnersPlan(plan));
        const real = MAINNET_SEND_CHAIN_IDS.has(chain.chainId);
        const sender = real ? launchKeyAddress()! : THROWAWAY;
        const balance = await pc.getBalance({ address: sender });
        const sent = await asAccount(conn, sender, (w) => executePartnersPlan(plan, { publicClient: pc, walletClient: w, sender }, console.log), { realBalance: real });
        const paid = `sender ${sender}${real ? ` (the launch key, real balance ${formatEther(balance)} ETH)` : ""}, fees ${formatEther(sent.reduce((a, s) => a + s.feeWei, 0n))}`;
        console.log(`  ${paid}`);
        const checks = await runPartnersChecks(pc, chain, release);
        console.log(formatPartnersChecks(name, checks));
        const month = checks.allOk ? await oneMonth(conn, pc, chain, owner, plan.payouts) : [];
        month.forEach((l) => console.log(`  ${l}`));
        report.push(
            `## ${name} (chain ${chain.chainId})`,
            "",
            ...sent.map((s) => `- sent ${s.tx.label} → \`${s.tx.creates}\`, gas ${s.gasUsed}`),
            `- ${paid}`,
            `- PartnerPayouts owner \`${owner}\` (= the v2 factory's owner)`,
            `- check: ${checks.failed} failed, ${checks.lines.length - checks.failed} ok`,
            ...month.map((l) => `- ${l}`),
            "",
        );
        if (!checks.allOk) failed = true;
    } catch (e) {
        failed = true;
        console.log(`FAILED: ${(e as Error).message}`);
        report.push(`## ${name}`, "", `FAILED: ${(e as Error).message}`, "");
    }
}

mkdirSync(new URL("./out/", import.meta.url), { recursive: true });
writeFileSync(new URL("./out/dry-run.md", import.meta.url), report.join("\n"));
console.log(`\nreport: deploy/partners/out/dry-run.md`);
process.exit(failed ? 1 : 0);
