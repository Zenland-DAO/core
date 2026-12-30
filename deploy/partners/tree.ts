/**
 * @fileoverview The payout tree of one PartnerPayouts contract (docs/partners-spec.md §6.2), as the monthly script
 * writes it (`tree-<chain>.json`) and zen.land reads it back from the URL in `RootSet`.
 *
 * Leaf values: [chain id, PartnerPayouts address, account, token, cumulative amount], types below. The contract hashes
 * exactly these with OpenZeppelin's StandardMerkleTree leaf (double keccak of abi.encode), so a tree made here verifies
 * on-chain; tested in test/typescript/partners/PartnerPayouts.test.ts. Changing the types or their order means
 * changing the contract too.
 */

import { StandardMerkleTree } from "@openzeppelin/merkle-tree";

export const LEAF_TYPES = ["uint256", "address", "address", "address", "uint256"] as const;

/** One account's total for one token since the program began (not this month's amount). */
export interface PayoutEntry {
    account: `0x${string}`;
    token: `0x${string}`;
    cumulative: bigint;
}

export type PayoutLeaf = [string, string, string, string, string];

/** Builds the tree for one chain's PartnerPayouts. Refuses duplicates and zero amounts (spec §5.3 step 5). */
export function buildPayoutTree(
    chainId: number | bigint,
    payouts: `0x${string}`,
    entries: PayoutEntry[],
): StandardMerkleTree<PayoutLeaf> {
    const seen = new Set<string>();
    const values: PayoutLeaf[] = entries.map((e) => {
        if (e.cumulative <= 0n) throw new Error(`zero amount for ${e.account} ${e.token}`);
        const key = `${e.account.toLowerCase()}:${e.token.toLowerCase()}`;
        if (seen.has(key)) throw new Error(`duplicate leaf ${key}`);
        seen.add(key);
        return [
            BigInt(chainId).toString(),
            payouts.toLowerCase(),
            e.account.toLowerCase(),
            e.token.toLowerCase(),
            e.cumulative.toString(),
        ];
    });
    if (values.length === 0) throw new Error("a tree needs at least one leaf");
    return StandardMerkleTree.of(values, [...LEAF_TYPES]);
}

/** The leaf and proof for (account, token), or undefined when the tree doesn't owe it anything. */
export function findClaim(
    tree: StandardMerkleTree<PayoutLeaf>,
    account: string,
    token: string,
): { cumulative: bigint; proof: `0x${string}`[] } | undefined {
    for (const [i, v] of tree.entries()) {
        if (v[2].toLowerCase() === account.toLowerCase() && v[3].toLowerCase() === token.toLowerCase()) {
            return { cumulative: BigInt(v[4]), proof: tree.getProof(i) as `0x${string}`[] };
        }
    }
    return undefined;
}
