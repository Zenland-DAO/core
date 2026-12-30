/**
 * @fileoverview Reads what the deployer has already put on a chain (read-only). plan.ts plans only what is missing, so a
 * run that stopped half-way resumes from the deployer's live nonce with no state file.
 *
 * How things are found:
 * - CreateX contracts (Erc6492Deployer, escrow v2): at their fixed addresses, code must be this release's runtime.
 * - Plain CREATE contracts (FeeManager, factory implementation, Polygon receiver, Ethereum's AgentRegistryV2): the
 *   deployer's CREATE address at every nonce from `scanFromNonce` up to its live nonce; a contract counts only if its
 *   code is this release's runtime AND its constructor values are the expected ones (read through getters).
 * - The factory proxy: the profile's `factoryProxy`; its implementation from the ERC-1967 slot.
 * Deployer, timelock and Ethereum's kept contracts come from `chain.profile` (mainnet or a testnet launch).
 */

import { getAddress, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { CREATEX, CREATEX_CODEHASH, deploysRegistry, type ChainConfig } from "./config.ts";
import { assertReleaseFor, createAddress, sameRuntime, type Release } from "./release.ts";

export const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** OpenZeppelin Initializable's ERC-7201 slot; `_initialized` is its low 8 bytes. */
export const INITIALIZABLE_SLOT: Hex = "0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00";

export const READ_ABI = parseAbi([
    "function owner() view returns (address)",
    "function treasury() view returns (address)",
    "function getWhitelistedTokens() view returns (address[])",
    "function getTokenConfig(address) view returns ((bool isWhitelisted, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee))",
    "function FX_CHILD() view returns (address)",
    "function ROOT_OWNER() view returns (address)",
    "function SIG_DEPLOYER() view returns (address)",
    "function daoToken() view returns (address)",
    "function feeManager() view returns (address)",
    "function escrowImplementations(uint256) view returns (address)",
]);

export interface Found {
    address: Address;
    /** Deployer nonce of its CREATE; undefined for CreateX contracts. */
    nonce?: number;
}

export interface ChainState {
    chainId: number;
    /** Deployer's nonce (latest block). */
    nonce: number;
    createXCodeHash: Hex | undefined;
    sigDeployer?: Found;
    escrowV2?: Found;
    receiver?: Found;
    feeManager?: Found & { owner: Address; treasury: Address; tokens: Address[] };
    factoryImpl?: Found;
    registryV2?: Found;
    /** `version2`: the proxy's escrowImplementations(2) (zero address = none registered). */
    proxy: { hasCode: boolean; implementation?: Address; initialized?: bigint; version2?: Address };
    /** Code at a deployer CREATE address that isn't one of ours (reported, never used). */
    unknown: Found[];
}

async function code(client: PublicClient, address: Address): Promise<Hex | undefined> {
    const c = await client.getCode({ address });
    return c && c !== "0x" ? c : undefined;
}

async function read<T>(client: PublicClient, address: Address, functionName: string, args: unknown[] = []): Promise<T | undefined> {
    try {
        return (await client.readContract({ address, abi: READ_ABI, functionName: functionName as any, args: args as any })) as T;
    } catch {
        return undefined;
    }
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The fee treasury and owner on this chain, once known (Polygon: the receiver, if it exists yet). */
export function resolvedOwner(chain: ChainConfig, receiver?: Found): Address | undefined {
    if (chain.owner !== "fx-receiver") return chain.owner;
    return receiver?.address;
}

export async function readChainState(client: PublicClient, chain: ChainConfig, release: Release): Promise<ChainState> {
    const { deployer: DEPLOYER, factoryProxy: FACTORY_PROXY, timelock: TIMELOCK, proxyNonce: FACTORY_PROXY_NONCE } = chain.profile;
    const ETHEREUM_EXISTING = chain.profile.ethereum!; // "upgrade" chains only
    assertReleaseFor(release, DEPLOYER);
    const feeManagerArtifact = release[chain.profile.feeManager];
    const chainId = await client.getChainId();
    const nonce = await client.getTransactionCount({ address: DEPLOYER, blockTag: "latest" });
    const createX = await code(client, CREATEX);
    const state: ChainState = {
        chainId,
        nonce,
        createXCodeHash: createX ? keccak256(createX) : undefined,
        proxy: { hasCode: false },
        unknown: [],
    };

    if (sameRuntime(release.Erc6492Deployer, await code(client, release.sigDeployer))) {
        state.sigDeployer = { address: release.sigDeployer };
    }
    if (sameRuntime(release.EscrowImplementationV2, await code(client, release.escrowV2))) {
        state.escrowV2 = { address: release.escrowV2 };
    }

    // Plain CREATE contracts, in nonce order. On a new chain the scan stops below the proxy nonce.
    const scanTo = chain.mode === "fresh" ? Math.min(nonce, FACTORY_PROXY_NONCE) : nonce;
    const found: { nonce: number; address: Address; code: Hex }[] = [];
    for (let n = chain.scanFromNonce; n < scanTo; n++) {
        const address = createAddress(n, DEPLOYER);
        const c = await code(client, address);
        if (c) found.push({ nonce: n, address, code: c });
    }

    for (const f of found) {
        const item = { address: f.address, nonce: f.nonce };
        if (sameRuntime(release.FxGovernanceReceiver, f.code) && chain.fxChild && !state.receiver) {
            const ok =
                same(await read(client, f.address, "FX_CHILD"), chain.fxChild) &&
                same(await read(client, f.address, "ROOT_OWNER"), TIMELOCK);
            if (ok) {
                state.receiver = item;
                continue;
            }
        }
        if (sameRuntime(release.EscrowFactoryV2, f.code) && !state.factoryImpl) {
            if (same(await read(client, f.address, "SIG_DEPLOYER"), release.sigDeployer)) {
                state.factoryImpl = item;
                continue;
            }
        }
        if (sameRuntime(release.AgentRegistryV2, f.code) && deploysRegistry(chain) && !state.registryV2) {
            // Its FeeManager: the kept one ("upgrade"), or the one found at a lower nonce ("fresh").
            const fm = chain.mode === "upgrade" ? ETHEREUM_EXISTING.feeManager : state.feeManager?.address;
            const ok =
                same(await read(client, f.address, "owner"), TIMELOCK) &&
                same(await read(client, f.address, "daoToken"), chain.profile.daoToken) &&
                same(await read(client, f.address, "feeManager"), fm);
            if (ok) {
                state.registryV2 = item;
                continue;
            }
        }
        if (sameRuntime(feeManagerArtifact, f.code) && chain.mode === "fresh" && !state.feeManager) {
            // Counts only with the right treasury and an owner that is still the deployer or already the DAO's.
            const treasury = await read<Address>(client, f.address, "treasury");
            const owner = await read<Address>(client, f.address, "owner");
            const want = resolvedOwner(chain, state.receiver);
            if (same(treasury, want) && (same(owner, DEPLOYER) || same(owner, want))) {
                const tokens = (await read<Address[]>(client, f.address, "getWhitelistedTokens")) ?? [];
                state.feeManager = { ...item, owner: getAddress(owner!), treasury: getAddress(treasury!), tokens };
                continue;
            }
        }
        state.unknown.push(item);
    }

    if (chain.mode === "upgrade") {
        const fm = ETHEREUM_EXISTING.feeManager;
        state.feeManager = {
            address: fm,
            owner: getAddress((await read<Address>(client, fm, "owner"))!),
            treasury: getAddress((await read<Address>(client, fm, "treasury"))!),
            tokens: (await read<Address[]>(client, fm, "getWhitelistedTokens")) ?? [],
        };
    }

    const proxyCode = await code(client, FACTORY_PROXY);
    if (proxyCode) {
        const slot = await client.getStorageAt({ address: FACTORY_PROXY, slot: IMPLEMENTATION_SLOT });
        const init = await client.getStorageAt({ address: FACTORY_PROXY, slot: INITIALIZABLE_SLOT });
        state.proxy = {
            hasCode: true,
            implementation: slot ? getAddress(`0x${slot.slice(-40)}`) : undefined,
            initialized: init ? BigInt(init) & 0xffffffffffffffffn : undefined,
            version2: await read<Address>(client, FACTORY_PROXY, "escrowImplementations", [2n]),
        };
    }
    return state;
}

export function createXOk(state: ChainState): boolean {
    return state.createXCodeHash === CREATEX_CODEHASH;
}
