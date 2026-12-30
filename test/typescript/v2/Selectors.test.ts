/**
 * @fileoverview The frozen selector list (docs/v2-spec/selectors.json).
 *
 * Wallets decide by selector which calls they allow (NYKNYC's gas and session policy does), so:
 * - every selector in selectors.json must exist on the compiled contract with exactly that value;
 * - every state-changing function a user can call must be in selectors.json. A new one fails here until it is
 *   added to the spec, to selectors.json and to the wallets' policies. Owner-only (DAO) functions are listed
 *   below instead: users' wallets never call them.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import { toFunctionSelector, toFunctionSignature, keccak256, toHex, type AbiFunction } from "viem";

type Entry = { selector: string; signature: string; versions?: number[]; mode: string };
const frozen = JSON.parse(readFileSync(new URL("../../../docs/v2-spec/selectors.json", import.meta.url), "utf8")) as {
    escrow: Entry[];
    factory: Entry[];
    constants: Record<string, string>;
};

/** Factory functions only the owner (DAO timelock) or the deploy transaction can call. */
const FACTORY_ADMIN = new Set([
    "initializeFresh(address,address,address,uint256)",
    "registerImplementation(uint256,address)",
    "setFeeManager(address)",
    "setAgentResponseTime(uint256)",
    "setSellerAcceptTime(uint256)",
    "setImplementationSemver(uint256,string)",
    "upgradeToAndCall(address,bytes)",
    "transferOwnership(address)",
    "renounceOwnership()",
]);
/** The v1 path (escrows made through createEscrow) is gone from v2. None of these may come back without a spec change. */
const FACTORY_REMOVED = [
    "createEscrow((bytes32,address,address,address,uint256,uint256,bytes32,uint256,address))",
    "createEscrowWithPermit((bytes32,address,address,address,uint256,uint256,bytes32,uint256,address),(uint256,uint8,bytes32,bytes32))",
    "predictAddress(bytes32,address,uint256)",
    "quoteCreateEscrow(bytes32,address,address,uint256,uint256)",
    "quoteCreateEscrowWithAgent(bytes32,address,address,address,uint256,uint256)",
    "migrateToV2(address)",
    "setDefaultVersion(uint256)",
    "setAgentRegistry(address)",
    "defaultVersion()",
    "agentRegistry()",
];
/** Escrow functions only the factory calls, in the clone's creation transaction. */
const ESCROW_FACTORY_ONLY = new Set([
    "initialize((bytes32,address,address,address,address,uint256,uint256,bytes32,uint256,uint256,uint256,address,uint256,uint256))",
]);

async function writableFunctions(name: string): Promise<Map<string, string>> {
    const artifact = await hre.artifacts.readArtifact(name);
    const out = new Map<string, string>();
    for (const item of artifact.abi as AbiFunction[]) {
        if (item.type !== "function") continue;
        if (item.stateMutability === "view" || item.stateMutability === "pure") continue;
        const sig = toFunctionSignature(item);
        out.set(sig, toFunctionSelector(sig));
    }
    return out;
}

async function allSelectors(name: string): Promise<Set<string>> {
    const artifact = await hre.artifacts.readArtifact(name);
    return new Set(
        (artifact.abi as AbiFunction[]).filter((i) => i.type === "function").map((i) => toFunctionSelector(i)),
    );
}

describe("v2 frozen selectors", function () {
    it("selectors.json is self-consistent (selector = keccak of signature)", function () {
        for (const e of [...frozen.escrow, ...frozen.factory]) {
            assert.equal(toFunctionSelector(e.signature), e.selector, e.signature);
        }
        assert.equal(frozen.constants.ROLE_OFFER, keccak256(toHex("zenland.v2.offer")));
        assert.equal(frozen.constants.ROLE_ORDER, keccak256(toHex("zenland.v2.order")));
    });

    it("every escrow v2 selector in the list exists on EscrowImplementationV2", async function () {
        const have = await allSelectors("EscrowImplementationV2");
        for (const e of frozen.escrow.filter((x) => x.versions?.includes(2))) {
            assert.ok(have.has(e.selector), `missing ${e.signature} ${e.selector}`);
        }
    });

    it("every v1+v2 escrow selector also exists on the v1 EscrowImplementation", async function () {
        const have = await allSelectors("EscrowImplementation");
        for (const e of frozen.escrow.filter((x) => x.versions?.includes(1))) {
            assert.ok(have.has(e.selector), `missing on v1: ${e.signature}`);
        }
    });

    it("every factory selector in the list exists on EscrowFactoryV2", async function () {
        const have = await allSelectors("EscrowFactoryV2");
        for (const e of frozen.factory) {
            assert.ok(have.has(e.selector), `missing ${e.signature} ${e.selector}`);
        }
    });

    it("no state-changing escrow v2 function is missing from the list", async function () {
        const listed = new Set(frozen.escrow.map((e) => e.signature));
        for (const [sig] of await writableFunctions("EscrowImplementationV2")) {
            if (ESCROW_FACTORY_ONLY.has(sig)) continue;
            assert.ok(listed.has(sig), `new escrow selector ${sig}: add it to docs/v2-spec.md, selectors.json and the wallets' policies`);
        }
    });

    it("no state-changing user-facing factory function is missing from the list", async function () {
        const listed = new Set(frozen.factory.map((e) => e.signature));
        for (const [sig] of await writableFunctions("EscrowFactoryV2")) {
            if (FACTORY_ADMIN.has(sig)) continue;
            assert.ok(listed.has(sig), `new factory selector ${sig}: add it to docs/v2-spec.md, selectors.json and the wallets' policies`);
        }
    });

    it("the v1 path's functions are gone from EscrowFactoryV2", async function () {
        const have = await allSelectors("EscrowFactoryV2");
        for (const sig of FACTORY_REMOVED) {
            assert.ok(!have.has(toFunctionSelector(sig)), `${sig} is back`);
        }
    });

    it("on-chain constants match selectors.json", async function () {
        const { viem } = await hre.network.connect();
        const deployer = await viem.deployContract("Erc6492Deployer");
        const impl = await viem.deployContract("EscrowFactoryV2", [deployer.address]);
        assert.equal(await impl.read.ROLE_OFFER(), frozen.constants.ROLE_OFFER);
        assert.equal(await impl.read.ROLE_ORDER(), frozen.constants.ROLE_ORDER);
        assert.equal(await impl.read.OFFER_TYPEHASH(), frozen.constants.OFFER_TYPEHASH);
        assert.equal(await impl.read.FACTORY_V2_STORAGE_SLOT(), frozen.constants.FACTORY_V2_STORAGE_SLOT);
    });
});
