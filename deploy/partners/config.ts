/**
 * @fileoverview Where the partner program's two contracts go and who owns them (docs/partners-spec.md §8).
 *
 * - PartnerCodes: Base and Base Sepolia only, no owner, no constructor arguments.
 * - PartnerPayouts: one per chain, owned like the v2 factory on that chain (the DAO timelock on Ethereum-side chains,
 *   its alias on Arbitrum/Base, the Fx receiver on Polygon). The owner comes from the v2 profile (mainnet-launch.json
 *   for mainnet, the test DAO for testnets) and must equal the live factory's owner: no factory there, or another
 *   owner, and the planner refuses. So nothing can be planned on a chain without the v2 stack (Polygon today).
 * - Both through CreateX deployCreate2 with an unprotected salt: 20 zero bytes ‖ 0x00 ‖ id. Anyone may send it; the
 *   address depends only on the bytes (owner included), so a front-run deploys the very same contract.
 *
 * Keys (`assertSenderAllowed`, on the chain id): the v2 launch key may send on Ethereum, Arbitrum and Base, where its
 * factory proxy already exists, and nowhere else. On Polygon its next nonces still place the factory: one stray
 * transaction there and the factory can never have the same address as on the other chains. The v1 deployer
 * `0x2deed2…` sends nothing anywhere.
 */

import { concatHex, encodeAbiParameters, getAddress, getContractAddress, keccak256, numberToHex, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import {
    CHAINS,
    CREATEX,
    DEPLOYER,
    MAINNET_CHAIN_IDS,
    TESTNET_CHAINS,
    readLaunch,
    type ChainConfig,
    type MainnetChainName,
    type TestnetChainName,
} from "../v2/config.ts";

export type PartnersChainName = MainnetChainName | TestnetChainName;

/** Last 11 bytes of each unprotected CreateX salt. Changing one moves that contract on every chain. */
export const PARTNERS_SALT_ID = {
    PartnerCodes: 1n,
    PartnerPayouts: 2n,
} as const;

/** PartnerCodes lives on these chains only (spec §2). */
export const CODES_CHAINS: ReadonlySet<PartnersChainName> = new Set(["base", "baseSepolia"]);

export function partnersChains(): Record<PartnersChainName, ChainConfig> {
    return { ...CHAINS, ...TESTNET_CHAINS };
}

export function partnersChain(name: string, chains: Record<string, ChainConfig> = partnersChains()): ChainConfig {
    const c = chains[name];
    if (!c) throw new Error(`unknown chain "${name}" (one of: ${Object.keys(chains).join(", ")})`);
    return c;
}

export function isMainnet(chain: ChainConfig): boolean {
    return MAINNET_CHAIN_IDS.has(chain.chainId);
}

// ─────────────────────────────── addresses ───────────────────────────────

/** 20 zero bytes (anyone may use it) ‖ 0x00 (no chain id in the salt) ‖ id (11 bytes). */
export function unprotectedSalt(id: bigint): Hex {
    if (id <= 0n || id >= 2n ** 88n) throw new Error("salt id out of range");
    return concatHex(["0x0000000000000000000000000000000000000000", "0x00", numberToHex(id, { size: 11 })]);
}

/** CreateX `_guard` for a salt that names neither msg.sender nor a chain: keccak256(abi.encode(salt)). */
export function unprotectedGuardedSalt(salt: Hex): Hex {
    return keccak256(encodeAbiParameters([{ type: "bytes32" }], [salt]));
}

/** Where CreateX deployCreate2(unprotectedSalt(id), initCode) puts the contract, on any chain, from any sender. */
export function unprotectedCreateXAddress(id: bigint, initCode: Hex): Address {
    return getContractAddress({
        opcode: "CREATE2",
        from: CREATEX,
        salt: unprotectedGuardedSalt(unprotectedSalt(id)),
        bytecodeHash: keccak256(initCode),
    });
}

// ─────────────────────────────── keys ───────────────────────────────

/** Mainnet chains `deploy.ts send` works on: those where the v2 stack is live. Add Polygon only after its stack is. */
export const MAINNET_SEND_CHAIN_IDS: ReadonlySet<number> = new Set([CHAINS.ethereum.chainId, CHAINS.arbitrum.chainId, CHAINS.base.chainId]);

/** The v2 launch key (deploy/v2/mainnet-launch.json), the only key `deploy.ts send` takes on mainnet. */
export function launchKeyAddress(): Address | undefined {
    const launch = readLaunch().deployer;
    return launch ? getAddress(launch) : undefined;
}

/** Throws when `sender` must not send on `chainId` (the rule is in this file's header). Any other key is fine. */
export function assertSenderAllowed(sender: Address, chainId: number): void {
    const who = getAddress(sender);
    if (who === getAddress(DEPLOYER)) throw new Error(`${who} is the v1 deployer: it must not send anything`);
    if (who === launchKeyAddress() && !MAINNET_SEND_CHAIN_IDS.has(chainId)) {
        throw new Error(`${who} is the v2 launch key: it must not send on chain ${chainId} (only Ethereum, Arbitrum and Base)`);
    }
}

/** What `deploy.ts send` checks before anything else on a mainnet chain: a live chain, and exactly the launch key. */
export function assertMainnetSend(sender: Address, chainId: number): void {
    if (!MAINNET_SEND_CHAIN_IDS.has(chainId)) throw new Error(`chain ${chainId}: partner contracts are not sent there: refused`);
    if (getAddress(sender) !== launchKeyAddress()) throw new Error(`${sender} is not the v2 launch key: refused`);
}

// ─────────────────────────────── owner ───────────────────────────────

const OWNER_ABI = parseAbi([
    "function owner() view returns (address)",
    "function ROOT_OWNER() view returns (address)",
    "function FX_CHILD() view returns (address)",
]);

/**
 * PartnerPayouts' owner on `chain`: the v2 factory's owner there, checked against the profile. Throws when the DAO's
 * values aren't known yet, the factory doesn't exist, or its owner isn't the DAO's.
 */
export async function resolvePayoutsOwner(client: PublicClient, chain: ChainConfig): Promise<Address> {
    const p = chain.profile;
    if (p.missing?.includes("timelock")) {
        throw new Error(`${chain.name}: the DAO isn't in deploy/v2/mainnet-launch.json, so PartnerPayouts has no owner: refused`);
    }
    const factoryCode = await client.getCode({ address: p.factoryProxy });
    if (!factoryCode || factoryCode === "0x") {
        throw new Error(`${chain.name}: no v2 factory at ${p.factoryProxy} yet; PartnerPayouts comes after the v2 stack: refused`);
    }
    const factoryOwner = getAddress(await client.readContract({ address: p.factoryProxy, abi: OWNER_ABI, functionName: "owner" }));

    if (chain.owner === "fx-receiver") {
        const code = await client.getCode({ address: factoryOwner });
        if (!code || code === "0x") throw new Error(`${chain.name}: the factory's owner ${factoryOwner} is not a contract, not the Fx receiver: refused`);
        const [root, child] = await Promise.all([
            client.readContract({ address: factoryOwner, abi: OWNER_ABI, functionName: "ROOT_OWNER" }),
            client.readContract({ address: factoryOwner, abi: OWNER_ABI, functionName: "FX_CHILD" }),
        ]);
        if (getAddress(root) !== getAddress(p.timelock) || getAddress(child) !== getAddress(chain.fxChild!)) {
            throw new Error(`${chain.name}: the factory's owner ${factoryOwner} is a receiver for ${root} via ${child}, not the DAO timelock ${p.timelock}: refused`);
        }
        return factoryOwner;
    }
    if (factoryOwner !== getAddress(chain.owner)) {
        throw new Error(`${chain.name}: the factory is owned by ${factoryOwner}, the profile says ${chain.owner}: refused`);
    }
    return factoryOwner;
}
