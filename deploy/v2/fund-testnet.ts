#!/usr/bin/env node
/**
 * @fileoverview Sends test ETH from the test key (testnet.ts TEST_DEPLOYER) to another test key on one testnet:
 * the voting key and the deploy keys are funded from it.
 *
 *   TESTNET_KEY_FILE=<test key json> node deploy/v2/fund-testnet.ts <sepolia|arbitrumSepolia|baseSepolia> <to> <eth>
 *
 * Rules this file encodes:
 * - Only the testnet launch's chains (config.ts TESTNET_CHAINS); the RPC's chain id must match and must not be a mainnet.
 * - Only to a key of the testnet launch (the voting key, the testnet deploy key, the launch test's deploy key or DAO
 *   creator), at most 0.02 ETH per call, so a typo can't drain the test key.
 */

import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, getAddress, http, parseEther, type Address, type PublicClient } from "viem";
import { LAUNCH_TEST, LAUNCH_TEST_CREATOR, MAINNET_CHAIN_IDS, TESTNET_CHAINS, TESTNET_DEPLOYER, TEST_VOTER, type TestnetChainName } from "./config.ts";
import { loadDeployerAccount } from "./send.ts";
import { TEST_DEPLOYER } from "./testnet.ts";

/** The launch's voting key and deploy key, and the launch test's deploy key and DAO creator. */
export const FUNDABLE: Address[] = [TEST_VOTER, TESTNET_DEPLOYER, LAUNCH_TEST.deployer, LAUNCH_TEST_CREATOR];
export const MAX_PER_CALL = parseEther("0.02");

export function checkFunding(chainName: string, to: string, eth: string): { chain: (typeof TESTNET_CHAINS)[TestnetChainName]; to: Address; value: bigint } {
    const chain = (TESTNET_CHAINS as Record<string, (typeof TESTNET_CHAINS)[TestnetChainName]>)[chainName];
    if (!chain) throw new Error(`unknown testnet "${chainName}" (one of: ${Object.keys(TESTNET_CHAINS).join(", ")})`);
    const addr = getAddress(to);
    if (!FUNDABLE.includes(addr)) throw new Error(`${addr} is not a testnet launch key (${FUNDABLE.join(", ")})`);
    const value = parseEther(eth);
    if (value <= 0n || value > MAX_PER_CALL) throw new Error(`amount must be above 0 and at most ${formatEther(MAX_PER_CALL)} ETH`);
    return { chain, to: addr, value };
}

async function main() {
    const [chainName, to, eth] = process.argv.slice(2);
    if (!chainName || !to || !eth) throw new Error("usage: fund-testnet.ts <sepolia|arbitrumSepolia|baseSepolia> <to> <eth>");
    const { chain, to: addr, value } = checkFunding(chainName, to, eth);
    const keyFile = process.env.TESTNET_KEY_FILE;
    if (!keyFile) throw new Error("set TESTNET_KEY_FILE to the test key's file (outside every repo)");
    const account = loadDeployerAccount(keyFile, TEST_DEPLOYER);
    const pub = createPublicClient({ transport: http(chain.rpc) }) as PublicClient;
    const id = await pub.getChainId();
    if (id !== chain.chainId || MAINNET_CHAIN_IDS.has(id)) throw new Error(`${chain.rpc} is chain ${id}, not ${chain.name}`);
    const wallet = createWalletClient({
        account,
        chain: { id, name: chain.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [chain.rpc] } } },
        transport: http(chain.rpc),
    });
    const hash = await wallet.sendTransaction({ account, chain: wallet.chain, to: addr, value } as any);
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`reverted: ${hash}`);
    console.log(`${chain.name}: ${formatEther(value)} ETH ${TEST_DEPLOYER} → ${addr} ${hash}`);
    console.log(`  test key left ${formatEther(await pub.getBalance({ address: TEST_DEPLOYER }))}, ${addr} has ${formatEther(await pub.getBalance({ address: addr }))}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
