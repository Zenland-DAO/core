/**
 * @fileoverview PartnerPayouts with trees made the way the monthly script makes them (docs/partners-spec.md §6.2):
 * `deploy/partners/tree.ts` builds an OpenZeppelin StandardMerkleTree, the contract verifies its proofs.
 *
 * - Every leaf of a 37-leaf tree (odd size, two tokens, accounts with both) claims with the library's proof, and the
 *   contract ends empty when it was funded with exactly the tree's total.
 * - The tree file round-trips: what zen.land loads from the URL in RootSet (dump → load) has the same root and proofs.
 * - Two cycles: cumulative top-up pays only the difference; the RootSet event carries the tree's URL.
 * - A tree for another chain id or another contract address doesn't verify.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { getAddress } from "viem";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";

import { buildPayoutTree, findClaim, type PayoutEntry, type PayoutLeaf } from "../../../deploy/partners/tree.ts";

async function setup() {
    const { viem } = await hre.network.connect();
    const [dao, payer] = await viem.getWalletClients();
    const publicClient = await viem.getPublicClient();
    const chainId = await publicClient.getChainId();
    const payouts = await viem.deployContract("PartnerPayouts", [dao.account.address]);
    const usdc = await viem.deployContract("MockERC20", ["USD Coin", "USDC", 6]);
    const usdt = await viem.deployContract("MockERC20", ["Tether", "USDT", 6]);
    return { viem, dao, payer, publicClient, chainId, payouts, usdc, usdt };
}

function account(i: number): `0x${string}` {
    return getAddress(`0x${(0xa11ce000 + i).toString(16).padStart(40, "0")}`);
}

describe("PartnerPayouts with StandardMerkleTree (partners spec §6)", function () {
    it("every leaf of an odd-sized two-token tree claims with the library's proof", async function () {
        const { dao, payer, chainId, payouts, usdc, usdt } = await setup();
        const entries: PayoutEntry[] = [];
        for (let i = 0; i < 25; i++) entries.push({ account: account(i), token: usdc.address, cumulative: BigInt(20_000_000 + i * 1_234_567) });
        for (let i = 20; i < 32; i++) entries.push({ account: account(i), token: usdt.address, cumulative: BigInt(25_000_000 + i) });
        assert.equal(entries.length, 37);

        const tree = buildPayoutTree(chainId, payouts.address, entries);
        const total = (token: string) => entries.filter((e) => e.token === token).reduce((s, e) => s + e.cumulative, 0n);
        await usdc.write.mint([payouts.address, total(usdc.address)]);
        await usdt.write.mint([payouts.address, total(usdt.address)]);
        await payouts.write.setRoot([202704n, tree.root as `0x${string}`, "https://example.org/tree-base.json"], { account: dao.account });

        for (const e of entries) {
            const c = findClaim(tree, e.account, e.token);
            assert.ok(c);
            assert.equal(c.cumulative, e.cumulative);
            // anyone may send the claim; the account is paid
            await payouts.write.claim([e.account, e.token, c.cumulative, c.proof], { account: payer.account });
            assert.equal(await payouts.read.claimed([e.account, e.token]), e.cumulative);
        }
        for (let i = 0; i < 32; i++) {
            const owed = entries.filter((e) => e.account === account(i) && e.token === usdc.address)[0]?.cumulative ?? 0n;
            assert.equal(await usdc.read.balanceOf([account(i)]), owed);
        }
        assert.equal(await usdc.read.balanceOf([payouts.address]), 0n);
        assert.equal(await usdt.read.balanceOf([payouts.address]), 0n);
        assert.equal(findClaim(tree, account(99), usdc.address), undefined);
    });

    it("the tree file round-trips (dump → load) with the same root and proofs", async function () {
        const { dao, chainId, payouts, usdc } = await setup();
        const tree = buildPayoutTree(chainId, payouts.address, [
            { account: account(1), token: usdc.address, cumulative: 21_000_000n },
            { account: account(2), token: usdc.address, cumulative: 40_500_000n },
            { account: account(3), token: usdc.address, cumulative: 99_000_000n },
        ]);
        const file = JSON.stringify(tree.dump());
        const loaded = StandardMerkleTree.load<PayoutLeaf>(JSON.parse(file));
        assert.equal(loaded.root, tree.root);
        loaded.validate();

        await usdc.write.mint([payouts.address, 160_500_000n]);
        await payouts.write.setRoot([202704n, loaded.root as `0x${string}`, "uri"], { account: dao.account });
        const c = findClaim(loaded, account(2), usdc.address);
        assert.ok(c);
        await payouts.write.claim([account(2), usdc.address, c.cumulative, c.proof]);
        assert.equal(await usdc.read.balanceOf([account(2)]), 40_500_000n);
    });

    it("two cycles: the top-up pays the difference; RootSet carries the tree URL", async function () {
        const { dao, publicClient, chainId, payouts, usdc } = await setup();
        const a = account(7);
        const first = buildPayoutTree(chainId, payouts.address, [{ account: a, token: usdc.address, cumulative: 30_000_000n }]);
        await usdc.write.mint([payouts.address, 30_000_000n]);
        await payouts.write.setRoot([202704n, first.root as `0x${string}`, "https://example.org/2027-04/tree-base.json"], { account: dao.account });
        const c1 = findClaim(first, a, usdc.address)!;
        await payouts.write.claim([a, usdc.address, c1.cumulative, c1.proof]);

        const second = buildPayoutTree(chainId, payouts.address, [
            { account: a, token: usdc.address, cumulative: 75_000_000n },
            { account: account(8), token: usdc.address, cumulative: 20_000_000n },
        ]);
        await usdc.write.mint([payouts.address, 65_000_000n]); // 95 in the tree − 30 claimed − 0 balance
        await payouts.write.setRoot([202706n, second.root as `0x${string}`, "https://example.org/2027-06/tree-base.json"], { account: dao.account });
        const c2 = findClaim(second, a, usdc.address)!;
        await payouts.write.claim([a, usdc.address, c2.cumulative, c2.proof]);
        assert.equal(await usdc.read.balanceOf([a]), 75_000_000n);

        const roots = await publicClient.getContractEvents({ address: payouts.address, abi: payouts.abi, eventName: "RootSet", fromBlock: 0n });
        assert.deepEqual(
            roots.map((e) => [e.args.cycle, e.args.root, e.args.treeUri]),
            [
                [202704n, first.root, "https://example.org/2027-04/tree-base.json"],
                [202706n, second.root, "https://example.org/2027-06/tree-base.json"],
            ],
        );
        const claims = await publicClient.getContractEvents({ address: payouts.address, abi: payouts.abi, eventName: "Claimed", fromBlock: 0n });
        assert.deepEqual(
            claims.map((e) => [e.args.amount, e.args.cumulativeAmount, e.args.cycle]),
            [
                [30_000_000n, 30_000_000n, 202704n],
                [45_000_000n, 75_000_000n, 202706n],
            ],
        );
    });

    it("a tree made for another chain id or another contract doesn't verify", async function () {
        const { viem, dao, chainId, payouts, usdc } = await setup();
        const a = account(5);
        const entry = [{ account: a, token: usdc.address, cumulative: 50_000_000n }];
        await usdc.write.mint([payouts.address, 50_000_000n]);

        let cycle = 202704n;
        for (const tree of [
            buildPayoutTree(chainId + 1, payouts.address, entry),
            buildPayoutTree(chainId, account(0), entry),
        ]) {
            await payouts.write.setRoot([cycle++, tree.root as `0x${string}`, ""], { account: dao.account });
            const c = findClaim(tree, a, usdc.address)!;
            await viem.assertions.revertWithCustomError(
                payouts.write.claim([a, usdc.address, c.cumulative, c.proof]),
                payouts,
                "PartnerPayouts__InvalidProof",
            );
        }
        // and the right one does
        const right = buildPayoutTree(chainId, payouts.address, entry);
        await payouts.write.setRoot([cycle, right.root as `0x${string}`, ""], { account: dao.account });
        const c = findClaim(right, a, usdc.address)!;
        await payouts.write.claim([a, usdc.address, c.cumulative, c.proof]);
        assert.equal(await usdc.read.balanceOf([a]), 50_000_000n);
    });

    it("buildPayoutTree refuses duplicates, zero amounts and an empty tree", function () {
        const p = account(0);
        const t = account(1);
        assert.throws(() => buildPayoutTree(1, p, []), /at least one leaf/);
        assert.throws(() => buildPayoutTree(1, p, [{ account: account(2), token: t, cumulative: 0n }]), /zero amount/);
        assert.throws(
            () =>
                buildPayoutTree(1, p, [
                    { account: account(2), token: t, cumulative: 1n },
                    { account: account(2).toLowerCase() as `0x${string}`, token: t, cumulative: 2n },
                ]),
            /duplicate/,
        );
    });
});
