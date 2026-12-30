/**
 * @fileoverview The partner contracts' bytes and the transactions that deploy them on one chain (spec §8).
 *
 * Production artifacts only for anything that reaches a chain (the CreateX address follows the bytes, metadata
 * included, so the test build gives other addresses). Pure apart from reading artifacts/ and the chain's code.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { encodeDeployData, encodeFunctionData, parseAbi, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { CREATEX, type ChainConfig } from "../v2/config.ts";
import { PRODUCTION } from "../v2/release.ts";
import { CODES_CHAINS, PARTNERS_SALT_ID, unprotectedCreateXAddress, unprotectedSalt, type PartnersChainName } from "./config.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));

const PATHS = {
    PartnerCodes: "contracts/partners/PartnerCodes.sol/PartnerCodes.json",
    PartnerPayouts: "contracts/partners/PartnerPayouts.sol/PartnerPayouts.json",
} as const;

export interface PartnersArtifact {
    abi: Abi;
    bytecode: Hex;
    deployedBytecode: Hex;
    production: boolean;
}

export type PartnersRelease = Record<keyof typeof PATHS, PartnersArtifact>;

export function loadPartnersRelease(opts: { requireProduction?: boolean; artifactsDir?: string } = {}): PartnersRelease {
    const dir = opts.artifactsDir ?? `${CORE}artifacts`;
    const load = (path: string): PartnersArtifact => {
        const a = JSON.parse(readFileSync(`${dir}/${path}`, "utf8"));
        const info = JSON.parse(readFileSync(`${dir}/build-info/${a.buildInfoId}.json`, "utf8"));
        const s = info.input.settings;
        const production = s.optimizer?.runs === PRODUCTION.runs && !!s.viaIR && s.evmVersion === PRODUCTION.evmVersion && info.solcVersion === PRODUCTION.solc;
        return { abi: a.abi, bytecode: a.bytecode, deployedBytecode: a.deployedBytecode, production };
    };
    const r = { PartnerCodes: load(PATHS.PartnerCodes), PartnerPayouts: load(PATHS.PartnerPayouts) };
    if ((opts.requireProduction ?? true) && !(r.PartnerCodes.production && r.PartnerPayouts.production)) {
        throw new Error("artifacts are not the production build. Run: npx hardhat build --build-profile production");
    }
    return r;
}

export function payoutsInitCode(release: PartnersRelease, owner: Address): Hex {
    const a = release.PartnerPayouts;
    return encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args: [owner] });
}

export function codesAddress(release: PartnersRelease): Address {
    return unprotectedCreateXAddress(PARTNERS_SALT_ID.PartnerCodes, release.PartnerCodes.bytecode);
}

export function payoutsAddress(release: PartnersRelease, owner: Address): Address {
    return unprotectedCreateXAddress(PARTNERS_SALT_ID.PartnerPayouts, payoutsInitCode(release, owner));
}

const CREATEX_ABI = parseAbi(["function deployCreate2(bytes32 salt, bytes initCode) payable returns (address)"]);

export interface PartnersTx {
    label: string;
    to: Address;
    data: Hex;
    creates: Address;
}

export interface PartnersPlan {
    chain: string;
    chainId: number;
    owner: Address;
    /** Set on PartnerCodes' chains only. */
    codes?: Address;
    payouts: Address;
    /** Only what isn't deployed yet. */
    txs: PartnersTx[];
    done: string[];
}

/** Pure: the transactions for what doesn't exist yet. `exists` says which addresses already have code. */
export function buildPartnersPlan(
    chain: ChainConfig,
    owner: Address,
    release: PartnersRelease,
    exists: { codes: boolean; payouts: boolean },
): PartnersPlan {
    const plan: PartnersPlan = { chain: chain.name, chainId: chain.chainId, owner, payouts: payoutsAddress(release, owner), txs: [], done: [] };
    if (CODES_CHAINS.has(chain.name as PartnersChainName)) {
        plan.codes = codesAddress(release);
        if (exists.codes) plan.done.push(`PartnerCodes at ${plan.codes}`);
        else
            plan.txs.push({
                label: "PartnerCodes (CreateX, unprotected salt 1, no constructor arguments)",
                to: CREATEX,
                data: encodeFunctionData({ abi: CREATEX_ABI, functionName: "deployCreate2", args: [unprotectedSalt(PARTNERS_SALT_ID.PartnerCodes), release.PartnerCodes.bytecode] }),
                creates: plan.codes,
            });
    }
    if (exists.payouts) plan.done.push(`PartnerPayouts at ${plan.payouts}`);
    else
        plan.txs.push({
            label: `PartnerPayouts(owner ${owner}) (CreateX, unprotected salt 2)`,
            to: CREATEX,
            data: encodeFunctionData({ abi: CREATEX_ABI, functionName: "deployCreate2", args: [unprotectedSalt(PARTNERS_SALT_ID.PartnerPayouts), payoutsInitCode(release, owner)] }),
            creates: plan.payouts,
        });
    return plan;
}

/** Reads which of the two addresses already have code and plans the rest. */
export async function planPartners(client: PublicClient, chain: ChainConfig, owner: Address, release: PartnersRelease): Promise<PartnersPlan> {
    const has = async (a: Address) => {
        const c = await client.getCode({ address: a });
        return !!c && c !== "0x";
    };
    const onCodesChain = CODES_CHAINS.has(chain.name as PartnersChainName);
    return buildPartnersPlan(chain, owner, release, {
        codes: onCodesChain ? await has(codesAddress(release)) : false,
        payouts: await has(payoutsAddress(release, owner)),
    });
}

export function formatPartnersPlan(plan: PartnersPlan): string {
    return [
        `${plan.chain} (${plan.chainId}): PartnerPayouts owner ${plan.owner}`,
        ...plan.done.map((d) => `  done  ${d}`),
        ...plan.txs.map((t) => `  todo  ${t.label} → ${t.creates}`),
    ].join("\n");
}
