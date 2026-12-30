/**
 * @fileoverview deploy/partners (spec §8) without a network: CreateX unprotected salts and addresses, the plan
 * (PartnerCodes on Base chains only, nothing twice, the exact CreateX call), the keys that must not send, and the
 * owner rule (the factory's owner, checked against the profile).
 * Runs with `node --test test/typescript/partners/DeployPartners.test.ts` on any build; the fork dry run
 * (deploy/partners/dry-run.ts) sends the plans for real on forks and checks CreateX agrees with these addresses.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeDeployData, decodeFunctionData, encodeAbiParameters, getAddress, keccak256, parseAbi, size, sliceHex, type Address, type Hex } from "viem";
import { CHAINS, CREATEX, DEPLOYER, TESTNET_CHAINS, TESTNET, readLaunch, type ChainConfig } from "../../../deploy/v2/config.ts";
import {
    CODES_CHAINS,
    PARTNERS_SALT_ID,
    MAINNET_SEND_CHAIN_IDS,
    assertMainnetSend,
    assertSenderAllowed,
    resolvePayoutsOwner,
    unprotectedCreateXAddress,
    unprotectedGuardedSalt,
    unprotectedSalt,
} from "../../../deploy/partners/config.ts";
import { partnersRecord, sendAccount } from "../../../deploy/partners/deploy.ts";
import { executePartnersPlan } from "../../../deploy/partners/execute.ts";
import { buildPartnersPlan, codesAddress, loadPartnersRelease, payoutsAddress, payoutsInitCode } from "../../../deploy/partners/plan.ts";

const release = loadPartnersRelease({ requireProduction: false });
const CREATEX_ABI = parseAbi(["function deployCreate2(bytes32 salt, bytes initCode) payable returns (address)"]);
const A: Address = "0x00000000000000000000000000000000000000a1";
const B: Address = "0x00000000000000000000000000000000000000b2";

/** A client that answers getCode and readContract from tables, and fails on anything else. */
function fakeClient(code: Record<string, Hex>, reads: Record<string, Address>) {
    return {
        getCode: async ({ address }: { address: Address }) => code[getAddress(address)] ?? "0x",
        readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
            const v = reads[`${getAddress(address)}.${functionName}`];
            if (!v) throw new Error(`unexpected read ${functionName}`);
            return v;
        },
    } as any;
}

describe("deploy/partners (partners spec §8)", function () {
    it("salt: 20 zero bytes, 0x00, the id; guarded = keccak(abi.encode(salt)); address follows the bytes", function () {
        const s = unprotectedSalt(PARTNERS_SALT_ID.PartnerPayouts);
        assert.equal(size(s), 32);
        assert.equal(sliceHex(s, 0, 21), "0x" + "00".repeat(21));
        assert.equal(BigInt(sliceHex(s, 21)), 2n);
        assert.equal(unprotectedGuardedSalt(s), keccak256(encodeAbiParameters([{ type: "bytes32" }], [s])));
        assert.throws(() => unprotectedSalt(0n));
        assert.throws(() => unprotectedSalt(2n ** 88n));

        // the owner is in the init code: another owner, another address; the same owner, the same address
        assert.notEqual(payoutsAddress(release, A), payoutsAddress(release, B));
        assert.equal(payoutsAddress(release, A), unprotectedCreateXAddress(2n, payoutsInitCode(release, A)));
        assert.notEqual(codesAddress(release), payoutsAddress(release, A));
    });

    it("plan: PartnerCodes on Base and Base Sepolia only, the exact CreateX call, nothing twice", function () {
        assert.deepEqual([...CODES_CHAINS].sort(), ["base", "baseSepolia"]);
        const base = buildPartnersPlan(TESTNET_CHAINS.baseSepolia, A, release, { codes: false, payouts: false });
        assert.equal(base.txs.length, 2);
        for (const tx of base.txs) assert.equal(tx.to, CREATEX);
        const [codesCall, payoutsCall] = base.txs.map((t) => decodeFunctionData({ abi: CREATEX_ABI, data: t.data }));
        assert.equal(codesCall.args[0], unprotectedSalt(1n));
        assert.equal(codesCall.args[1], release.PartnerCodes.bytecode);
        assert.equal(payoutsCall.args[0], unprotectedSalt(2n));
        const { args } = decodeDeployData({ abi: release.PartnerPayouts.abi, bytecode: release.PartnerPayouts.bytecode, data: payoutsCall.args[1] });
        assert.deepEqual(args, [getAddress(A)]);
        assert.equal(base.txs[0].creates, codesAddress(release));
        assert.equal(base.txs[1].creates, payoutsAddress(release, A));

        const sepolia = buildPartnersPlan(TESTNET_CHAINS.sepolia, A, release, { codes: false, payouts: false });
        assert.equal(sepolia.codes, undefined);
        assert.deepEqual(sepolia.txs.map((t) => t.creates), [payoutsAddress(release, A)]);

        const done = buildPartnersPlan(TESTNET_CHAINS.baseSepolia, A, release, { codes: true, payouts: true });
        assert.equal(done.txs.length, 0);
        assert.equal(done.done.length, 2);
    });

    it("launch key: allowed on Ethereum, Arbitrum and Base; refused on Polygon and the testnets, whatever its case", function () {
        const launch = readLaunch().deployer!;
        assert.equal(launch, "0xfAD43DAe3D70C45872aD32CF5EF7F39f9Ee44e52");
        assert.deepEqual([...MAINNET_SEND_CHAIN_IDS].sort((a, b) => a - b), [1, 8453, 42161]);
        for (const id of [1, 8453, 42161]) {
            assertSenderAllowed(launch, id);
            assertMainnetSend(launch, id);
            assert.throws(() => assertMainnetSend(A, id), /not the v2 launch key/);
        }
        for (const id of [137, 10, 56, 11155111, 84532, 421614]) {
            assert.throws(() => assertSenderAllowed(launch, id), /must not send on chain/);
            assert.throws(() => assertSenderAllowed(launch.toLowerCase() as Address, id), /must not send on chain/);
            assert.throws(() => assertMainnetSend(launch, id), /refused/);
        }
        assertSenderAllowed(A, 84532);
    });

    it("v1 deployer: refused on every chain", function () {
        for (const id of [1, 8453, 42161, 137, 11155111, 84532, 421614]) {
            assert.throws(() => assertSenderAllowed(DEPLOYER, id), /must not send anything/);
            assert.throws(() => assertSenderAllowed(DEPLOYER.toLowerCase() as Address, id), /must not send anything/);
            assert.throws(() => assertMainnetSend(DEPLOYER, id), /refused/);
        }
    });

    it("send: Polygon refused before the key file is read; mainnet refuses any key but the launch key", function () {
        const dir = mkdtempSync(join(tmpdir(), "partners-key-"));
        try {
            const file = join(dir, "throwaway.json");
            writeFileSync(file, JSON.stringify({ privateKey: "0x" + "11".repeat(32) }));
            const env = { DEPLOYER_KEY_FILE: file, TESTNET_KEY_FILE: file };
            assert.throws(() => sendAccount(CHAINS.polygon, env), /not sent there/);
            for (const c of [CHAINS.ethereum, CHAINS.arbitrum, CHAINS.base]) {
                assert.throws(() => sendAccount(c, env), /not the v2 launch key/);
                assert.throws(() => sendAccount(c, { TESTNET_KEY_FILE: file }), /set DEPLOYER_KEY_FILE/);
            }
            assert.throws(() => sendAccount(TESTNET_CHAINS.baseSepolia, { DEPLOYER_KEY_FILE: file }), /set TESTNET_KEY_FILE/);
            assert.ok(sendAccount(TESTNET_CHAINS.baseSepolia, env).address);
        } finally {
            rmSync(dir, { recursive: true });
        }
    });

    it("executing a Polygon plan from the launch key throws before any call", async function () {
        const plan = buildPartnersPlan(CHAINS.polygon, A, release, { codes: false, payouts: false });
        const never = new Proxy({}, { get: (_, p) => { throw new Error(`touched ${String(p)}`); } }) as any;
        await assert.rejects(executePartnersPlan(plan, { publicClient: never, walletClient: never, sender: readLaunch().deployer! }), /must not send on chain 137/);
    });

    it("record: start blocks and PartnerCodes' deploy time, also when a cut send was resumed", function () {
        const plan = buildPartnersPlan(CHAINS.base, A, release, { codes: false, payouts: false });
        const row = (i: number) => ({ tx: plan.txs[i], hash: `0x0${i}` as Hex, block: BigInt(100 + i), time: `2026-12-30T00:00:0${i}Z` });
        const first = partnersRecord(CHAINS.base, plan, [row(0)]);
        assert.equal(first.partnerPayoutsStartBlock, undefined);
        const both = partnersRecord(CHAINS.base, plan, [row(1)], first);
        assert.deepEqual(both, partnersRecord(CHAINS.base, plan, [row(0), row(1)]));
        assert.equal(both.partnerCodesStartBlock, "100");
        assert.equal(both.partnerCodesDeployedAt, "2026-12-30T00:00:00Z");
        assert.equal(both.partnerPayoutsStartBlock, "101");
    });

    it("owner: the factory's owner when it is the profile's; refused without a factory or with another owner", async function () {
        const chain = TESTNET_CHAINS.arbitrumSepolia;
        const f = getAddress(TESTNET.factoryProxy);
        const ok = fakeClient({ [f]: "0x01" }, { [`${f}.owner`]: TESTNET.timelockAlias });
        assert.equal(await resolvePayoutsOwner(ok, chain), getAddress(TESTNET.timelockAlias));
        await assert.rejects(resolvePayoutsOwner(fakeClient({}, {}), chain), /no v2 factory/);
        await assert.rejects(resolvePayoutsOwner(fakeClient({ [f]: "0x01" }, { [`${f}.owner`]: A }), chain), /owned by/);
    });

    it("owner on Polygon: the Fx receiver, only if its root owner is the DAO timelock and its FxChild the bridge's", async function () {
        const polygon: ChainConfig = { ...CHAINS.polygon, profile: { ...CHAINS.polygon.profile, timelock: B, missing: undefined } };
        const f = getAddress(polygon.profile.factoryProxy);
        const receiver = getAddress(A);
        const reads = (root: Address, child: Address) => ({ [`${f}.owner`]: receiver, [`${receiver}.ROOT_OWNER`]: root, [`${receiver}.FX_CHILD`]: child });
        const code = { [f]: "0x01" as Hex, [receiver]: "0x02" as Hex };
        assert.equal(await resolvePayoutsOwner(fakeClient(code, reads(B, polygon.fxChild!)), polygon), receiver);
        await assert.rejects(resolvePayoutsOwner(fakeClient(code, reads(A, polygon.fxChild!)), polygon), /not the DAO timelock/);
        await assert.rejects(resolvePayoutsOwner(fakeClient(code, reads(B, A)), polygon), /not the DAO timelock/);
        await assert.rejects(resolvePayoutsOwner(fakeClient({ [f]: "0x01" }, reads(B, polygon.fxChild!)), polygon), /not a contract/);
    });
});
