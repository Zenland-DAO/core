/**
 * @fileoverview What the monthly script reads from the chain, as human-readable ABI (no build needed to run it).
 *
 * The four paying functions must keep the frozen selectors of docs/v2-spec/selectors.json, and the events the
 * signatures the contracts emit; test/typescript/partners/PartnerDecode.test.ts checks both against the build.
 */

import { keccak256, encodeAbiParameters, parseAbi, type Address, type Hex } from "viem";

export const PAYING_ABI = parseAbi([
    "struct Offer { address seller; address buyer; address token; uint256 amount; address agent; uint256 agentAssignmentFeeBps; uint256 agentDisputeFeeBps; uint256 buyerProtectionTime; bytes32 termsHash; string title; bytes32 salt; uint256 validUntil; uint256 version; bool openMarket; }",
    "struct OrderParams { bytes32 salt; address seller; address token; uint256 amount; address agent; uint256 agentAssignmentFeeBps; uint256 agentDisputeFeeBps; uint256 buyerProtectionTime; bytes32 termsHash; string title; uint256 version; address expectedEscrow; bool openMarket; }",
    "struct PermitParams { uint256 deadline; uint8 v; bytes32 r; bytes32 s; }",
    "function acceptOffer(Offer o, bytes signature) returns (address escrow)",
    "function acceptOfferWithPermit(Offer o, bytes signature, PermitParams permit) returns (address escrow)",
    "function createOrder(OrderParams p, string termsText) returns (address escrow)",
    "function createOrderWithPermit(OrderParams p, string termsText, PermitParams permit) returns (address escrow)",
]);

export const FACTORY_EVENTS_ABI = parseAbi([
    "struct EscrowCreatedV2Terms { bytes32 role; bytes32 finalSalt; uint256 version; uint8 initialState; address agent; address token; uint256 amount; uint256 protocolFee; uint256 agentAssignmentFee; uint256 agentDisputeFeeBps; uint256 buyerProtectionTime; bytes32 termsHash; uint256 sellerAcceptDeadline; bool openMarket; string title; }",
    "event EscrowCreatedV2(address indexed escrow, address indexed buyer, address indexed seller, EscrowCreatedV2Terms terms)",
    "event ProtocolFeePaid(address indexed payer, address indexed token, uint256 feeAmount)",
]);

export const ESCROW_EVENTS_ABI = parseAbi([
    "event FeesPaid(address indexed treasury, uint256 protocolFee, address indexed agent, uint256 assignmentFee)",
    "event SellerAssigned(address indexed seller)",
    "event Refunded(address indexed buyer, uint256 amount)",
]);

export const CODES_ABI = parseAbi([
    "event CodeRegistered(bytes32 indexed codeHash, address indexed owner, string code)",
    "event PayoutSet(bytes32 indexed codeHash, address indexed payout, string code)",
]);

export const PAYOUTS_ABI = parseAbi([
    "function root() view returns (bytes32)",
    "function currentCycle() view returns (uint256)",
    "function claimed(address account, address token) view returns (uint256)",
    "function setRoot(uint256 cycle, bytes32 root, string treeUri)",
]);

export const ERC20_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/** The factory's roles (docs/v2-spec.md §2). */
export const ROLE_OFFER: Hex = keccak256(new TextEncoder().encode("zenland.v2.offer"));
export const ROLE_ORDER: Hex = keccak256(new TextEncoder().encode("zenland.v2.order"));

/** The factory's `finalSaltFor(role, userSalt, creator)` = keccak256(abi.encode(role, salt, creator)). */
export function finalSalt(role: Hex, salt: Hex, creator: Address): Hex {
    return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }], [role, salt, creator]));
}

/** EntryPoints whose `handleOps` the decoder reads (spec §3.2 step 3b): v0.7 (NYKNYC's Kernel 3.3) and v0.8. */
export const ENTRY_POINTS: readonly Address[] = [
    "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
    "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
];
