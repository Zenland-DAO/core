/**
 * @fileoverview PartnerCodes as zen.land and the monthly script will use it (docs/partners-spec.md §1–§2).
 *
 * - The two reserved lists in the spec text are exactly the ones the contract refuses: the contract's lists are
 *   constants written by hand, so a word added to one and not the other fails here.
 * - A one-line regular expression, the format check the SDK and zen.land can run before asking the chain, agrees
 *   with `check` on random strings (a third implementation next to the contract and the Solidity test's reference).
 * - The events decode with viem as the script will read them: codeHash = keccak256 of the code's bytes, payout
 *   history = the PayoutSet events in order.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import { keccak256, toHex } from "viem";

const Status = { Free: 0, Taken: 1, Reserved: 2, Invalid: 3 } as const;

/** The format of spec §1.1 in one line: 3–20 characters, words of a-z0-9 joined by single dashes. */
const CODE_FORMAT = /^(?=.{3,20}$)[a-z0-9]+(-[a-z0-9]+)*$/;

const spec = readFileSync(new URL("../../../docs/partners-spec.md", import.meta.url), "utf8");

/** The backticked words after a spec line's label, up to the end of its bullet. */
function wordsAfter(label: string): string[] {
    const start = spec.indexOf(label);
    assert.ok(start >= 0, `spec has no "${label}"`);
    // the bullet ends at the next bullet; examples in brackets are not part of the list
    const ends = [spec.indexOf("\n- ", start), spec.indexOf("(", start)].filter((i) => i > start);
    const end = Math.min(...ends);
    const words = spec.slice(start + label.length, end).match(/`([^`]+)`/g) ?? [];
    return words.flatMap((w) => w.slice(1, -1).split(/\s+/));
}

describe("PartnerCodes (partners spec §1–§2)", function () {
    it("refuses exactly the spec's reserved words, and the brand words anywhere", async function () {
        const { viem } = await hre.network.connect();
        const codes = await viem.deployContract("PartnerCodes");

        const exact = wordsAfter("Reserved, refused exactly:");
        const brands = wordsAfter("Reserved anywhere inside a code:");
        assert.equal(exact.length, 36, `spec lists ${exact.length} exact words`);
        assert.deepEqual(brands, ["zenland", "nyknyc", "daoland"]);

        for (const w of exact) {
            assert.ok(CODE_FORMAT.test(w), `${w} has a valid format`);
            assert.equal(await codes.read.check([w]), Status.Reserved, w);
            // exact only: one letter more is free
            assert.equal(await codes.read.check([`${w}x`]), Status.Free, `${w}x`);
        }
        for (const b of brands) {
            const dashed = `${b.slice(0, 3)}-${b.slice(3)}`; // zen-land, nyk-nyc, dao-land
            for (const code of [b, `my-${b}`, `${b}9`, `x${b}x`, dashed, `my-${dashed}-x`, b.split("").join("-")]) {
                assert.equal(await codes.read.check([code]), Status.Reserved, code);
            }
        }
    });

    it("the SDK's one-line format check agrees with check() on random strings", async function () {
        const { viem } = await hre.network.connect();
        const codes = await viem.deployContract("PartnerCodes");
        const exact = new Set(wordsAfter("Reserved, refused exactly:"));
        const brands = wordsAfter("Reserved anywhere inside a code:");

        let seed = 12345;
        const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
        let valid = 0;
        for (let i = 0; i < 400; i++) {
            // two in three from valid characters only, the rest with upper case, other ASCII and non-ASCII mixed in
            const alphabet = i % 3 === 2 ? "abz09-A_. é" : "abcz09-";
            const len = Math.floor(rand() * 24);
            let code = "";
            for (let j = 0; j < len; j++) code += alphabet[Math.floor(rand() * alphabet.length)];
            const expected = !CODE_FORMAT.test(code)
                ? Status.Invalid
                : exact.has(code) || brands.some((b) => code.replaceAll("-", "").includes(b))
                  ? Status.Reserved
                  : Status.Free;
            if (expected === Status.Free) valid++;
            assert.equal(await codes.read.check([code]), expected, JSON.stringify(code));
        }
        assert.ok(valid > 40, `only ${valid} valid strings drawn`);
    });

    it("events decode as the script reads them: codeHash, owner, payout history in order", async function () {
        const { viem } = await hre.network.connect();
        const [alice, bob, carol] = await viem.getWalletClients();
        const publicClient = await viem.getPublicClient();
        const codes = await viem.deployContract("PartnerCodes");

        await codes.write.register(["alice-deals"], { account: alice.account });
        await codes.write.setPayout(["alice-deals", bob.account.address], { account: alice.account });
        await codes.write.setPayout(["alice-deals", carol.account.address], { account: alice.account });

        const codeHash = keccak256(toHex("alice-deals"));
        const registered = await publicClient.getContractEvents({
            address: codes.address,
            abi: codes.abi,
            eventName: "CodeRegistered",
            args: { codeHash },
            fromBlock: 0n,
        });
        assert.equal(registered.length, 1);
        assert.equal(registered[0].args.owner?.toLowerCase(), alice.account.address.toLowerCase());
        assert.equal(registered[0].args.code, "alice-deals");

        const history = await publicClient.getContractEvents({
            address: codes.address,
            abi: codes.abi,
            eventName: "PayoutSet",
            args: { codeHash },
            fromBlock: 0n,
        });
        assert.deepEqual(
            history.map((e) => e.args.payout?.toLowerCase()),
            [alice, bob, carol].map((w) => w.account.address.toLowerCase()),
        );

        assert.equal((await codes.read.payoutOf(["alice-deals"])).toLowerCase(), carol.account.address.toLowerCase());
        assert.equal((await codes.read.ownerOf(["alice-deals"])).toLowerCase(), alice.account.address.toLowerCase());
        assert.equal(await codes.read.codeOf([alice.account.address]), "alice-deals");
        assert.equal(await codes.read.check(["alice-deals"]), Status.Taken);
    });
});
