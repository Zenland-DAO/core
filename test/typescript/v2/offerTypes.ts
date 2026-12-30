/** The EIP-712 `Offer` type exactly as docs/v2-spec.md §3.1 (and the SDK, step 3) define it. */
export const OFFER_TYPES = {
    Offer: [
        { name: "seller", type: "address" },
        { name: "buyer", type: "address" },
        { name: "token", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "agent", type: "address" },
        { name: "agentAssignmentFeeBps", type: "uint256" },
        { name: "agentDisputeFeeBps", type: "uint256" },
        { name: "buyerProtectionTime", type: "uint256" },
        { name: "termsHash", type: "bytes32" },
        { name: "title", type: "string" },
        { name: "salt", type: "bytes32" },
        { name: "validUntil", type: "uint256" },
        { name: "version", type: "uint256" },
        { name: "openMarket", type: "bool" },
    ],
} as const;
