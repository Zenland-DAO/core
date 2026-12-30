/**
 * @fileoverview UUPS storage-layout check (docs/v2-spec.md §9, check 1).
 *
 * The testnet factory proxies hold v1's nine variables in slots 0–8 (v1's layout, read on-chain for Ethereum:
 * docs/v2-spec/factory-layout.md). EscrowFactoryV2 keeps every slot's position, offset and type, and adds nothing
 * outside its ERC-7201 namespace, so those proxies can still take it by upgrade. D23 removed the v1 path: slots 2 and 3
 * are now unused placeholders (only their names differ from v1). v1's EscrowFactory.sol is the file deployed at
 * 38d9e87 (checked below), so comparing with it compares with what is on-chain.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import hre from "hardhat";
import { keccak256, toHex, encodeAbiParameters, hexToBigInt, numberToHex } from "viem";

type Slot = { label: string; slot: string; offset: number; type: string };
type Layout = { storage: Slot[]; types: Record<string, { label: string }> | null };

async function layoutOf(fqn: string): Promise<Slot[]> {
    const artifact = (await hre.artifacts.readArtifact(fqn)) as unknown as { buildInfoId: string; inputSourceName: string; contractName: string };
    const outputPath = await hre.artifacts.getBuildInfoOutputPath(artifact.buildInfoId);
    assert.ok(outputPath, `no build info for ${fqn}`);
    const out = JSON.parse(readFileSync(outputPath, "utf8"));
    const contracts = (out.output ?? out).contracts;
    const layout: Layout | undefined = contracts[artifact.inputSourceName]?.[artifact.contractName]?.storageLayout;
    assert.ok(layout, `no storageLayout for ${fqn}: is outputSelection storageLayout set in hardhat.config.ts?`);
    // Type ids embed AST ids; compare by the human type label instead.
    return layout.storage.map((s) => ({
        label: s.label,
        slot: s.slot,
        offset: s.offset,
        type: layout.types?.[s.type]?.label ?? s.type,
    }));
}

describe("v2 factory storage layout (spec §9)", function () {
    it("the v1 factory source is the one deployed (unchanged since 38d9e87)", function () {
        // throws (non-zero exit) if the file differs from the deployed commit
        execFileSync("git", ["diff", "--quiet", "38d9e87", "--", "contracts/core/EscrowFactory.sol"]);
    });

    it("EscrowFactoryV2 keeps v1 slots 0–8 (2 and 3 as placeholders) and adds nothing outside the namespace", async function () {
        const v1 = await layoutOf("contracts/core/EscrowFactory.sol:EscrowFactory");
        const v2 = await layoutOf("contracts/core/EscrowFactoryV2.sol:EscrowFactoryV2");

        assert.deepEqual(
            v1.map((s) => s.label),
            [
                "escrowImplementations",
                "latestVersion",
                "defaultVersion",
                "agentRegistry",
                "feeManager",
                "isEscrow",
                "agentResponseTime",
                "sellerAcceptTime",
                "_implementationSemver",
            ],
            "v1 layout as read on-chain (factory-layout.md)",
        );
        // D23: slots 2 and 3 keep v1's slot, offset and type under placeholder names.
        const renamed: Record<string, string> = { defaultVersion: "__unusedSlot2", agentRegistry: "__unusedSlot3" };
        assert.deepEqual(v2, v1.map((s) => ({ ...s, label: renamed[s.label] ?? s.label })));
        assert.equal(v2.at(-1)!.slot, "8");
    });

    it("the namespace slot is the ERC-7201 formula for zenland.storage.EscrowFactoryV2", function () {
        const inner = hexToBigInt(keccak256(toHex("zenland.storage.EscrowFactoryV2"))) - 1n;
        const outer = hexToBigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [inner])));
        const slot = numberToHex(outer & ~0xffn, { size: 32 });
        assert.equal(slot, "0x881fe7a388264216ef202e24b4866c0cc8f70c5866298c39402cf3135ee12400");
    });
});
