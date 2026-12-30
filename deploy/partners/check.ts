/**
 * @fileoverview Reads the partner contracts back on one chain (spec §8 `check`). Read-only.
 *
 * CreateX is the known one; each contract's runtime code is this build's (neither has immutables, so the whole code
 * is compared, metadata included); PartnerPayouts' owner is the factory's owner (resolvePayoutsOwner) and its
 * cycle is reported; renounceOwnership reverts; PartnerCodes refuses a reserved word, a brand word and a bad format
 * (static calls).
 */

import { getAddress, keccak256, parseAbi, type Address, type PublicClient } from "viem";
import { CREATEX, CREATEX_CODEHASH, type ChainConfig } from "../v2/config.ts";
import { CODES_CHAINS, resolvePayoutsOwner, type PartnersChainName } from "./config.ts";
import { codesAddress, payoutsAddress, type PartnersRelease } from "./plan.ts";

export interface PartnersCheckLine {
    what: string;
    ok: boolean;
    detail?: string;
}

const ABI = parseAbi([
    "function owner() view returns (address)",
    "function currentCycle() view returns (uint256)",
    "function root() view returns (bytes32)",
    "function renounceOwnership()",
    "function check(string code) view returns (uint8)",
]);

const STATUS = { Free: 0, Taken: 1, Reserved: 2, Invalid: 3 } as const;

export async function runPartnersChecks(client: PublicClient, chain: ChainConfig, release: PartnersRelease) {
    const lines: PartnersCheckLine[] = [];
    const line = (what: string, ok: boolean, detail?: string) => lines.push({ what, ok, detail });

    const chainId = await client.getChainId();
    line(`chain id ${chain.chainId}`, chainId === chain.chainId, chainId === chain.chainId ? undefined : `RPC is on ${chainId}`);
    const cx = await client.getCode({ address: CREATEX });
    line("CreateX code hash", !!cx && cx !== "0x" && keccak256(cx) === CREATEX_CODEHASH);

    let owner: Address | undefined;
    try {
        owner = await resolvePayoutsOwner(client, chain);
        line("v2 factory owned by the DAO", true, owner);
    } catch (e) {
        line("v2 factory owned by the DAO", false, (e as Error).message);
    }

    if (owner) {
        const payouts = payoutsAddress(release, owner);
        const code = await client.getCode({ address: payouts });
        const same = !!code && code.toLowerCase() === release.PartnerPayouts.deployedBytecode.toLowerCase();
        line(`PartnerPayouts at ${payouts} is this build`, same, code && code !== "0x" ? undefined : "no code");
        if (same) {
            const got = getAddress(await client.readContract({ address: payouts, abi: ABI, functionName: "owner" }));
            line("PartnerPayouts owner() = the factory's owner", got === owner, got);
            const cycle = await client.readContract({ address: payouts, abi: ABI, functionName: "currentCycle" });
            const root = await client.readContract({ address: payouts, abi: ABI, functionName: "root" });
            line("PartnerPayouts currentCycle() readable", true, cycle === 0n ? "0 (no root yet)" : `${cycle}, root ${root}`);
            let renounced = true;
            try {
                await client.simulateContract({ address: payouts, abi: ABI, functionName: "renounceOwnership", account: owner });
            } catch {
                renounced = false;
            }
            line("PartnerPayouts renounceOwnership() reverts, even for the owner", !renounced);
        }
    }

    if (CODES_CHAINS.has(chain.name as PartnersChainName)) {
        const codes = codesAddress(release);
        const code = await client.getCode({ address: codes });
        const same = !!code && code.toLowerCase() === release.PartnerCodes.deployedBytecode.toLowerCase();
        line(`PartnerCodes at ${codes} is this build`, same, code && code !== "0x" ? undefined : "no code");
        if (same) {
            const check = (c: string) => client.readContract({ address: codes, abi: ABI, functionName: "check", args: [c] });
            line('PartnerCodes check("admin") = Reserved', (await check("admin")) === STATUS.Reserved);
            line('PartnerCodes check("my-zenland") = Reserved', (await check("my-zenland")) === STATUS.Reserved);
            line('PartnerCodes check("Ab") = Invalid', (await check("Ab")) === STATUS.Invalid);
        }
    }

    const failed = lines.filter((l) => !l.ok).length;
    return { lines, failed, allOk: failed === 0 };
}

export function formatPartnersChecks(chain: string, r: Awaited<ReturnType<typeof runPartnersChecks>>): string {
    return [
        ...r.lines.map((l) => `  ${l.ok ? "ok  " : "FAIL"}  ${l.what}${l.detail ? `: ${l.detail}` : ""}`),
        `${chain}: ${r.failed} failed, ${r.lines.length - r.failed} ok`,
    ].join("\n");
}
