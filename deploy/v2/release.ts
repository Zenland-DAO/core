/**
 * @fileoverview The bytecode step 2c deploys: Hardhat artifacts of the `production` build profile (spec §10: one
 * build, the same bytes on every chain), plus the address math (CREATE, CreateX CREATE2) and code comparison.
 *
 * Pure apart from reading `artifacts/` from disk. Refuses artifacts that weren't built with the production settings
 * (`npx hardhat build --build-profile production`), because the default profile (runs 1, for tests) gives different
 * bytes and so a different escrow v2 address.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
    concatHex,
    getContractAddress,
    keccak256,
    numberToHex,
    encodeAbiParameters,
    getAddress,
    type Abi,
    type Address,
    type Hex,
} from "viem";
import { CREATEX, DEPLOYER, SALT_ID } from "./config.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));

export const ARTIFACT_PATHS = {
    Erc6492Deployer: "contracts/utils/Erc6492Deployer.sol/Erc6492Deployer.json",
    EscrowImplementationV2: "contracts/escrow/EscrowImplementationV2.sol/EscrowImplementationV2.json",
    EscrowFactoryV2: "contracts/core/EscrowFactoryV2.sol/EscrowFactoryV2.json",
    FeeManager: "contracts/core/FeeManager.sol/FeeManager.json",
    FeeManagerV2: "contracts/core/FeeManagerV2.sol/FeeManagerV2.json",
    FxGovernanceReceiver: "contracts/governance/FxGovernanceReceiver.sol/FxGovernanceReceiver.json",
    AgentRegistryV2: "contracts/core/AgentRegistryV2.sol/AgentRegistryV2.json",
    ERC1967Proxy: "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol/ERC1967Proxy.json",
} as const;

export type ContractName = keyof typeof ARTIFACT_PATHS;

export interface Artifact {
    name: ContractName;
    abi: Abi;
    bytecode: Hex;
    deployedBytecode: Hex;
    immutableReferences: Record<string, { start: number; length: number }[]>;
    /** solc settings this artifact was built with (from its build-info). */
    settings: { runs: number; viaIR: boolean; evmVersion: string; solc: string };
}

export type Release = Record<ContractName, Artifact> & {
    /** "production" when every artifact matches hardhat.config.ts's production profile. */
    profile: "production" | "other";
    /** The deployer whose CreateX salt gives `sigDeployer` and `escrowV2` (config.ts Profile.deployer). */
    deployer: Address;
    sigDeployer: Address;
    escrowV2: Address;
};

/** The production profile of hardhat.config.ts. Keep in sync with it. */
export const PRODUCTION = { runs: 200, viaIR: true, evmVersion: "cancun", solc: "0.8.28" } as const;

function loadArtifact(name: ContractName, artifactsDir: string): Artifact {
    const a = JSON.parse(readFileSync(`${artifactsDir}/${ARTIFACT_PATHS[name]}`, "utf8"));
    const info = JSON.parse(readFileSync(`${artifactsDir}/build-info/${a.buildInfoId}.json`, "utf8"));
    const s = info.input.settings;
    return {
        name,
        abi: a.abi,
        bytecode: a.bytecode,
        deployedBytecode: a.deployedBytecode,
        immutableReferences: a.immutableReferences ?? {},
        settings: { runs: s.optimizer?.runs, viaIR: !!s.viaIR, evmVersion: s.evmVersion, solc: info.solcVersion },
    };
}

function isProduction(a: Artifact): boolean {
    const s = a.settings;
    return s.runs === PRODUCTION.runs && s.viaIR && s.evmVersion === PRODUCTION.evmVersion && s.solc === PRODUCTION.solc;
}

/**
 * Loads the artifacts. `requireProduction` (default true) refuses anything else: the CLIs and the dry run use it;
 * the fork test passes false because `hardhat test` builds the default profile (addresses differ, the logic doesn't).
 */
export function loadRelease(opts: { requireProduction?: boolean; artifactsDir?: string; deployer?: Address } = {}): Release {
    const deployer = getAddress(opts.deployer ?? DEPLOYER);
    const dir = opts.artifactsDir ?? `${CORE}artifacts`;
    const names = Object.keys(ARTIFACT_PATHS) as ContractName[];
    const arts = Object.fromEntries(names.map((n) => [n, loadArtifact(n, dir)])) as Record<ContractName, Artifact>;
    const notProd = names.filter((n) => !isProduction(arts[n]));
    if ((opts.requireProduction ?? true) && notProd.length > 0) {
        throw new Error(
            `artifacts are not the production build (${notProd.join(", ")}). Run: npx hardhat build --build-profile production`,
        );
    }
    return {
        ...arts,
        profile: notProd.length === 0 ? "production" : "other",
        deployer,
        sigDeployer: createXAddress(SALT_ID.Erc6492Deployer, arts.Erc6492Deployer.bytecode, deployer),
        escrowV2: createXAddress(SALT_ID.EscrowImplementationV2, arts.EscrowImplementationV2.bytecode, deployer),
    };
}

/** Plans and checks refuse a release made for another deployer: its CreateX addresses would be wrong. */
export function assertReleaseFor(release: Release, deployer: Address): void {
    if (getAddress(release.deployer) !== getAddress(deployer)) {
        throw new Error(`release was loaded for deployer ${release.deployer}, the chain's profile deploys from ${deployer}: loadRelease({ deployer })`);
    }
}

// ─────────────────────────────── addresses ───────────────────────────────

/** Address of the deployer's plain CREATE at `nonce` (depends on nothing else, not even the code). */
export function createAddress(nonce: number | bigint, from: Address = DEPLOYER): Address {
    return getContractAddress({ from, nonce: BigInt(nonce) });
}

/**
 * CreateX permissioned, cross-chain salt: DEPLOYER (20 bytes) ‖ 0x00 (no chain id in the salt) ‖ id (11 bytes).
 * Only DEPLOYER can use it; the result is the same on every chain.
 */
export function createXSalt(id: bigint, deployer: Address = DEPLOYER): Hex {
    if (id <= 0n || id >= 2n ** 88n) throw new Error("salt id out of range");
    return concatHex([deployer.toLowerCase() as Hex, "0x00", numberToHex(id, { size: 11 })]);
}

/** CreateX `_guard` for a salt whose first 20 bytes are msg.sender and byte 21 is 0x00: keccak256(sender ‖ salt). */
export function createXGuardedSalt(salt: Hex, sender: Address = DEPLOYER): Hex {
    return keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [sender, salt]));
}

/** `deployer` other than DEPLOYER: the testnet stack (testnet.ts), same id → same address on every testnet. */
export function createXAddress(id: bigint, initCode: Hex, deployer: Address = DEPLOYER): Address {
    return getContractAddress({
        opcode: "CREATE2",
        from: CREATEX,
        salt: createXGuardedSalt(createXSalt(id, deployer), deployer),
        bytecodeHash: keccak256(initCode),
    });
}

// ─────────────────────────────── code comparison ───────────────────────────────

/**
 * True when `onChain` is exactly `a`'s runtime code, except the bytes of its immutables (which hold constructor
 * values, e.g. the factory's SIG_DEPLOYER). The metadata hash is compared too: it must be this very build.
 * Callers check the immutables' values through the contract's getters.
 */
export function sameRuntime(a: Artifact, onChain: Hex | undefined): boolean {
    if (!onChain || onChain === "0x") return false;
    const local = a.deployedBytecode.toLowerCase();
    const chain = onChain.toLowerCase();
    if (local.length !== chain.length) return false;
    const mask = (hex: string) => {
        let out = hex.slice(2);
        for (const ranges of Object.values(a.immutableReferences)) {
            for (const { start, length } of ranges) {
                out = out.slice(0, start * 2) + "00".repeat(length) + out.slice((start + length) * 2);
            }
        }
        return out;
    };
    return mask(local) === mask(chain);
}

export function checksum(a: string): Address {
    return getAddress(a);
}
