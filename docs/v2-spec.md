# Zenland v2 specification

How the v2 contracts behave, and why. Live on Ethereum, Arbitrum and Base since 2026-12-30; Polygon is planned.
Addresses are in the [README](../README.md#deployments).

Zenland is a non-custodial escrow protocol. A buyer's money sits in a contract made for that one deal. It leaves only
by the rules below: no admin, upgrade or DAO vote can move it.

**Contents:** [1 Overview](#1-overview) · [2 Addresses](#2-escrow-addresses) · [3 Offers](#3-seller-offers) ·
[4 Orders](#4-buyer-orders) · [5 Escrow](#5-the-escrow) · [6 Factory](#6-the-factory) · [7 Events](#7-events) ·
[8 Terms document](#8-the-terms-document) · [9 Frozen selectors](#9-frozen-selectors) · [10 Storage](#10-storage-and-upgrades) ·
[11 Same address on every chain](#11-the-same-address-on-every-chain) · [12 Agent registry](#12-the-agent-registry) ·
[13 Governance across chains](#13-governance-across-chains) · [14 Tests](#14-tests)

## 1. Overview

| Word | Meaning |
|---|---|
| **Offer** | A deal the seller proposes. The seller signs it off-chain or approves it on-chain; a buyer pays it. |
| **Order** | A deal the buyer funds first. It names a seller, or stays open for sellers to apply. |
| **Agent** | The address both sides named to decide a dispute. Optional. |
| **Committed** | The seller is bound: the offer was paid, the order was accepted, or the seller was assigned. |
| **bps** | Basis points: 100 bps = 1 %. |

| Contract | Role |
|---|---|
| `EscrowFactoryV2` | Checks the terms, creates and funds escrows. Upgradeable (UUPS), owned by the DAO. |
| `EscrowImplementationV2` | One deal. Each escrow is an immutable minimal clone (EIP-1167) of it. |
| `FeeManagerV2` | One per chain: token whitelist, minimum amounts, protocol fee, treasury. |
| `AgentRegistryV2` | Ethereum only: agents' stakes and profiles. No escrow ever calls it. |
| `Erc6492Deployer` | A stateless helper that deploys a seller's smart wallet (§3.4). |
| `FxGovernanceReceiver` | Polygon only: runs the DAO's messages there (§13.3). Not deployed yet. |

The rules that everything else rests on:

1. **An escrow never calls the factory, the registry or any admin contract.** Its terms are copied into it when it is
   made. An upgrade or a compromised owner can't reach a running deal.
2. **The factory never makes a state-changing call to an address a user supplied,** apart from the whitelisted token
   and the escrows it creates. Buyers' token allowances point at the factory, so an arbitrary call from it could spend them.
3. **One offer makes one escrow.** The escrow's address follows from the offer, so a second payment of the same offer
   reverts.
4. **Who receives money never depends on a function's arguments** the way v1's shared `release()` did: the buyer's
   `release()` and the seller's `sellerClaim()` are separate functions.
5. **Everything an app needs is in the events.** No Zenland server or database is required.

**v1 deals** stay on their own factory (`0xba2c…0129`, Ethereum) and finish there. v2 is a separate set of contracts
and changes nothing for them.

## 2. Escrow addresses

```solidity
ROLE_OFFER = keccak256("zenland.v2.offer")   // creator = seller
ROLE_ORDER = keccak256("zenland.v2.order")   // creator = buyer

finalSalt = keccak256(abi.encode(role, userSalt, creator));
escrow    = Clones.predictDeterministicAddress(escrowImplementations[version], finalSalt, factory);
```

- The role is part of the salt, so an offer and an order by the same person can't collide.
- `predictEscrow(role, userSalt, creator, version)` returns the address before the escrow exists. It reverts for an
  unknown role or version. `EscrowCreatedV2` also emits `finalSalt`.
- The factory and the escrow implementation have the same address on every chain. The same creator, salt and version
  therefore give the **same escrow address on every chain**. Always show an escrow as *chain + address*.

## 3. Seller offers

### 3.1 The signed `Offer`

```solidity
struct Offer {
    address seller;
    address buyer;                 // 0 = whoever has the link, or anyone on the open market
    address token;
    uint256 amount;                // what the seller receives on release
    address agent;                 // 0 = no agent
    uint256 agentAssignmentFeeBps; // paid by the buyer to the agent at accept; ≤ 1000; 0 without an agent
    uint256 agentDisputeFeeBps;    // taken from `amount` when the agent decides; ≤ 1000; 0 without an agent
    uint256 buyerProtectionTime;   // 1 to 365 days
    bytes32 termsHash;             // hash of the terms document (§8)
    string title;                  // ≤ 120 bytes; signed and emitted, never stored
    bytes32 salt;                  // random per offer
    uint256 validUntil;            // unix seconds
    uint256 version;               // escrow implementation version (2)
    bool openMarket;               // true = listed; false = private
}
```

- **EIP-712 type:**
  `Offer(address seller,address buyer,address token,uint256 amount,address agent,uint256 agentAssignmentFeeBps,uint256 agentDisputeFeeBps,uint256 buyerProtectionTime,bytes32 termsHash,string title,bytes32 salt,uint256 validUntil,uint256 version,bool openMarket)`
- **Domain:** name `Zenland`, version `2`, the chain id, and the factory proxy as verifying contract. The factory
  implements ERC-5267 (`eip712Domain()`).
- **`offerHash`** (view `hashOffer`) is the full EIP-712 digest. It includes the chain and the factory, so an
  authorisation for one chain is worthless on another.
- **The title is signed** because a link or a listing shows it. Unsigned, anyone could change what the deal seems to be.
- **The protocol fee is not in the offer.** It is the chain's fee when the buyer pays. The buyer approves exactly
  `amount + protocol fee + assignment fee`, so if the fee rises in between, the payment reverts instead of costing more.

### 3.2 Two ways to authorise an offer

| Path | For | How |
|---|---|---|
| Signature | EOAs, deployed smart wallets (ERC-1271), wallets not deployed yet (ERC-6492) | `signTypedData` of the offer; the link carries the signature |
| On-chain approval | smart wallets that can't or don't want to sign messages | `approveOffer(offerHash)` from the seller's address; the signature stays empty |

`offerStatus[seller][offerHash]` is `NONE`, `APPROVED` or `REVOKED`. It is keyed by the caller, so nobody can approve
or revoke for someone else. `revokeOffer` works for both paths and is final: a revoked offer can't be approved again.

### 3.3 Checking the authorisation

In this order:

1. A signature longer than 8192 bytes is refused, even for an approved offer: `publishOffer` emits the signature, and
   everyone who reads the market downloads it.
2. `REVOKED` → refused. `APPROVED` → accepted, and the signature is ignored.
3. An empty signature is refused.
4. **ERC-6492 signature** (ends with the standard's 32-byte magic value): if the seller has no code yet, the wallet is
   deployed through `Erc6492Deployer` (§3.4). Then the inner signature is checked with ERC-1271.
5. **Any other signature:** accepted if it recovers to the seller's address; otherwise, if the seller has code,
   checked with ERC-1271. The key comes first because an EIP-7702 account has code while its key still controls it.

Some smart wallets, such as Kernel, wrap `offerHash` in their own EIP-712 domain before signing. Ask the wallet for
`signTypedData` of the offer and use the bytes it returns; don't build the wrapping yourself.

### 3.4 `Erc6492Deployer`

An ERC-6492 signature asks the verifier to make an arbitrary call, meant to deploy the wallet. If the factory made that
call, a malicious link could say "deploy" by calling the token's `transferFrom` and drain every buyer who has an open
allowance. A separate helper with no allowances, balance or role makes the call instead.

Anyone can make any call from the helper, so it must never hold a role in a deal. The factory refuses it as seller,
buyer or agent (`Factory__SigDeployerIsParty`). It can still call `applyToOrder` on an open order, so apps should hide
it as an applicant (the SDK does).

### 3.5 Paying: `acceptOffer(Offer, bytes signature)`

Checks, each with its own error:

1. The offer hasn't expired, and the caller is the named buyer if there is one.
2. Buyer, seller and agent are three different addresses, none of them the helper.
3. The token is whitelisted and the amount is at least its minimum. The protection time is 1 to 365 days, each agent
   fee is at most 10 % and zero without an agent, and the title fits.
4. The version is registered.
5. The seller authorised the offer (§3.3).

Then the factory creates the escrow, moves the protocol fee to the treasury, the assignment fee to the agent and
`amount` to the escrow, all from the caller. The escrow starts **ACTIVE**.

- `acceptOfferWithPermit` does the same with an ERC-2612 permit. If the permit fails, an existing allowance is used.
- `quoteOffer(Offer, signature)` returns the address, hash, fees, total, status and whether it is authorised. For a
  wallet that isn't deployed yet it says "not authorised", because a view can't deploy it; paying still works.

### 3.6 Publishing: `publishOffer(Offer, bytes signature, string termsText)`

Emits the whole offer with its signature, so that anyone can rebuild the payment from the chain alone. It makes the
same checks as paying, as far as they apply without a buyer: an offer nobody could pay is refused.

- **Listed offers** (`openMarket` true) can be published by anyone who has the signed offer, so someone else can pay
  the gas. **Private offers only by the seller**: otherwise anyone who received the link could make the deal public.
- With an empty signature from the seller, publishing also approves the offer: one call instead of two.
- **`termsText`** is the text of the terms document (§8), at most 10,000 UTF-8 bytes. It is emitted as
  `OfferTermsText`, never stored, and **not checked on-chain**. Readers must rebuild the document and drop a text that
  doesn't match `termsHash`. A stranger can emit a wrong text, but it changes nothing in the signed deal.
- **`openMarket` is only a flag for readers.** A published private offer is still public data: anyone who knows the
  escrow address, or scans the logs, can find it. For private deals zen.land publishes an encrypted text whose key
  exists only in the link.
- Publishing again only emits again. Readers keep one entry per `offerHash`, with the shortest valid signature.
- **When a listing ends:** it is taken when an escrow exists at its address, withdrawn on `OfferRevoked`, and expired
  after `validUntil`.

## 4. Buyer orders

### 4.1 `createOrder(OrderParams, string termsText)`

```solidity
struct OrderParams {
    bytes32 salt;
    address seller;                // 0 = open order; set = named seller
    address token;
    uint256 amount;
    address agent;
    uint256 agentAssignmentFeeBps; // ≤ 1000; 0 without an agent
    uint256 agentDisputeFeeBps;    // ≤ 1000; 0 without an agent
    uint256 buyerProtectionTime;   // 1 to 365 days
    bytes32 termsHash;
    string title;                  // ≤ 120 bytes; emitted, never stored
    uint256 version;               // 2
    address expectedEscrow;        // 0 = don't check
    bool openMarket;               // listed; emitted only
}
```

- The terms and party checks are the same as for offers.
- **One transfer** moves `amount + protocol fee + assignment fee` from the buyer into the escrow, which holds the fees
  until a seller commits (§4.3).
- **With a named seller** the order starts **PENDING**, with a deadline set by the factory's `sellerAcceptTime`.
  **Without one** it starts **OPEN**.
- `OrderTermsText` follows for every listed order, even with an empty text, because it also carries the salt and the
  fee bps that the terms document needs. For a private order it follows only if there is a text.
- `createOrderWithPermit` and `quoteOrder(OrderParams, buyer)` work as for offers.

### 4.2 Open orders

| Function | Who | What it does |
|---|---|---|
| `applyToOrder(string note)` | anyone but the buyer and the agent | records the application; the note (≤ 280 bytes) is only emitted |
| `withdrawApplication()` | an applicant | removes it |
| `assignSeller(address)` | buyer | picks someone who applied: pays the held fees, and the deal is **ACTIVE** |
| `cancelOrder()` | buyer | returns everything, fees included; **REFUNDED** |

Applying is the seller's consent, so there is no separate accept step. If the seller withdraws first, `assignSeller`
reverts. An open order has no expiry: the buyer can cancel whenever no seller is assigned.

### 4.3 Held fees

An order's fees are paid out only when the seller commits (`accept` or `assignSeller`). If the order is declined,
expires or is cancelled, the buyer gets `amount` and all fees back.

> **Invariant:** until a deal ends, the escrow holds at least `amount + held protocol fee + held assignment fee`. This
> is checked when the escrow is created, so a token that takes a fee on transfer can't start a deal.

## 5. The escrow

### 5.1 States

`PENDING 0, ACTIVE 1, FULFILLED 2, RELEASED 3, DISPUTED 4, AGENT_INVITED 5, AGENT_RESOLVED 6, REFUNDED 7, SPLIT 8,
OPEN 9`. Final states: RELEASED, AGENT_RESOLVED, REFUNDED, SPLIT.

```
offer ── acceptOffer ──► ACTIVE
order, named seller ──► PENDING ── accept ──► ACTIVE            (fees paid out)
                           └── decline / cancelExpired ──► REFUNDED   (all back)
order, open ──────────► OPEN ── assignSeller ──► ACTIVE         (fees paid out)
                           └── cancelOrder ──► REFUNDED         (all back)

ACTIVE ── confirmFulfillment ──► FULFILLED ── sellerClaim, after the protection time ──► RELEASED
ACTIVE / FULFILLED ── openDispute ──► DISPUTED ── inviteAgent ──► AGENT_INVITED
AGENT_INVITED ── agentResolve, before the deadline ──► AGENT_RESOLVED
AGENT_INVITED ── claimAgentTimeout, after the deadline ──► DISPUTED (without an agent)

any committed, unfinished state:  release (buyer) ──► RELEASED
                                  sellerRefund (seller) ──► REFUNDED
                                  proposeSplit + approveSplit (one party each) ──► SPLIT
```

### 5.2 Functions

| Function | Caller | When |
|---|---|---|
| `accept()`, `decline()` | seller | PENDING |
| `cancelExpired()` | buyer | PENDING, after the accept deadline |
| `confirmFulfillment()` | seller | ACTIVE |
| `release()` | buyer | committed and unfinished |
| `sellerClaim()` | seller | FULFILLED, once `buyerProtectionTime` has passed since delivery |
| `sellerRefund()` | seller | committed and unfinished |
| `openDispute()` | buyer | ACTIVE or FULFILLED |
| `inviteAgent()` | buyer or seller | DISPUTED, and the deal has an agent |
| `agentResolve(buyerBps, sellerBps)` | agent | AGENT_INVITED, before the agent's deadline |
| `claimAgentTimeout()` | buyer or seller | AGENT_INVITED, from the deadline on |
| `proposeSplit(buyerBps, sellerBps)` | buyer or seller | committed and unfinished |
| `approveSplit(buyerBps, sellerBps)` | the other party | the same split is still proposed |

The four order functions are in §4.2.

- **Agent decisions:** the two shares must add up to 100 %. The agent's fee comes off `amount` first and the rest is
  shared. The agent can only divide the money between the buyer and the seller.
- **`approveSplit` repeats the numbers** the caller saw. If the proposal changed in between, it reverts.
- **Without an agent**, or after the agent missed the deadline, a disputed deal ends by `release`, `sellerRefund` or a
  split. Nobody outside the deal can decide it.

### 5.3 Agents

- **Any address can be the agent.** Escrows don't ask the registry. Apps read it on Ethereum and show whether an agent
  is registered.
- **Both agent fees are part of the terms**, so an agent can't change them later. The factory caps each at 10 %.
- **An agent's power ends in time:** `agentResolve` reverts from `agentInvitedAt + agentResponseTime` on. The factory
  sets this time (7 days, always between 1 and 30) and each escrow keeps the value it started with.
- **One agent address counts on every chain.** An agent that is a smart wallet must control that address on every
  chain: whoever controls it on a chain decides the disputes there.

### 5.4 Escrow storage

Every value has a public getter: the parties, `token`, `amount`, `buyerProtectionTime`, `termsHash`,
`agentDisputeFeeBps`, `role`, the timestamps and deadlines, the held fees, the split proposal, and `applied[address]`.
`escrowApiVersion()` returns 2. The implementation has no constructor arguments or immutables, so its bytecode and
address are the same on every chain.

## 6. The factory

### 6.1 Admin functions (owner only)

| Function | Limit | Why |
|---|---|---|
| `registerImplementation(version, impl)` | never overwrites a version; the implementation must report API 2 | an offer signs a version number, so a number must always mean the same code |
| `setAgentResponseTime` | 1 to 30 days | see §5.3 and §12.3 |
| `setSellerAcceptTime` | 1 hour to 30 days | without a deadline, a silent seller would lock the buyer's money for good |
| `setFeeManager`, `setImplementationSemver` | — | |
| upgrade (`upgradeToAndCall`) | — | reaches new deals only |
| `renounceOwnership` | always reverts | nothing could give the factory an owner again |

`transferOwnership` takes effect in one step: on the other chains, a second "accept" step would need another
cross-chain vote. The proposal builder refuses the known wrong addresses instead (§13.4).

Changes apply to new escrows. Running ones keep the values they were created with.

### 6.2 Initialising

`initializeFresh(feeManager, owner, escrowV2, sellerAcceptTime)` runs inside the proxy's deployment transaction, so
nobody can run it first. It sets the owner and fee manager, a 7-day agent response time and the seller's accept time,
and registers version 2. It can't run twice, on the implementation itself, or on a proxy that already has an owner.

The seller's accept time is 1 hour on Ethereum and 7 days on Arbitrum and Base.

### 6.3 Errors

Errors are declared in `EscrowErrors`, `EscrowErrorsV2` and `EscrowFactoryV2`. Two are declared but never raised:
`Factory__OfferNotOpenMarket` and `Factory__NotApi1`.

## 7. Events

**Factory:**

```solidity
event EscrowCreatedV2(address indexed escrow, address indexed buyer, address indexed seller, EscrowCreatedV2Terms terms);
event OfferApproved(address indexed seller, bytes32 indexed offerHash);
event OfferRevoked(address indexed seller, bytes32 indexed offerHash);
event OfferPublished(bytes32 indexed offerHash, address indexed seller, address indexed token, Offer offer, bytes signature);
event OfferAccepted(bytes32 indexed offerHash, address indexed escrow, address indexed buyer);
event OfferTermsText(bytes32 indexed offerHash, string termsText);
event OrderTermsText(address indexed escrow, address indexed buyer, bytes32 salt, uint256 agentAssignmentFeeBps, string termsText);
```

`EscrowCreatedV2Terms` holds every fixed term: `role, finalSalt, version, initialState, agent, token, amount,
protocolFee, agentAssignmentFee, agentDisputeFeeBps, buyerProtectionTime, termsHash, sellerAcceptDeadline, openMarket,
title`. `seller` is 0 for an open order. For orders the two fees are the amounts held; for offers they are already
paid, with `ProtocolFeePaid` and `AgentAssignmentFeePaid` next to them.

**Escrow:** v1's events (`SellerAccepted`, `FulfillmentConfirmed`, `FundsReleased`, `DisputeOpened`, `AgentResolved`,
and so on) and:

```solidity
event SellerApplied(address indexed seller, string note);
event ApplicationWithdrawn(address indexed seller);
event SellerAssigned(address indexed seller);
event OrderCancelled(address indexed buyer, uint256 refunded);
event FeesPaid(address indexed treasury, uint256 protocolFee, address indexed agent, uint256 assignmentFee);
event SellerClaimed(address indexed seller, uint256 amount);   // followed by FundsReleased
```

**Rebuilding the open market from the logs:**

- Offers: `OfferPublished` with `openMarket`, minus those taken, revoked or expired.
- Orders: `EscrowCreatedV2` with `openMarket`, while the escrow is OPEN.
- Texts: keep a text only if the terms document rebuilt with it hashes to `termsHash`. A text that starts with `zl1.` is
  encrypted: only someone with the link's key can open and check it.

[`@zenland/sdk`](https://github.com/Zenland-DAO/sdk) does all of this from any RPC endpoint.

## 8. The terms document

`termsHash` is the keccak256 of a JSON text with sorted keys and no whitespace:

```
{schema: "zenland.terms.v2", kind, chainId, factory, escrow, terms, offer | order: {…}}
```

- `offer` or `order` holds every field of the struct except `termsHash`. An order also leaves out `expectedEscrow` and
  adds its `buyer`.
- `escrow` is the predicted address and `terms` the agreed text. Addresses are checksummed, integers are decimal
  strings, and line ends are LF.
- The SDK builds it (`src/v2/terms.ts`).

A buyer's browser can rebuild this from a link and compare the hash without a server. A PDF's bytes depend on the
program that made them, so the PDF is not what is hashed: it carries this document as an attachment. (In v1 the hash was
of the PDF. Some v2 code comments still say "PDF"; this section is what applies.)

## 9. Frozen selectors

Wallets and integrations decide by function selector what a transaction does, so the selectors of v2's state-changing
functions don't change. The machine-readable list is [v2-spec/selectors.json](v2-spec/selectors.json), and a test
compares it with the compiled contracts.

The list also suggests how a wallet that supports session keys can treat each call:

| Mode | Meaning | Functions |
|---|---|---|
| `silent` | can't send the user's money to someone else | `accept`, `decline`, `cancelExpired`, `confirmFulfillment`, `openDispute`, `inviteAgent`, `claimAgentTimeout`, `sellerClaim`, `applyToOrder`, `withdrawApplication`, `cancelOrder`, `approveOffer`, `revokeOffer`, `publishOffer` |
| `approver` | pays, or decides who is paid: ask the user | `release`, `sellerRefund`, `proposeSplit`, `approveSplit`, `agentResolve`, `assignSeller`, `acceptOffer`, `createOrder`, and the token's `approve` for the factory |
| `none` | for EOAs only | the two `…WithPermit` functions |

## 10. Storage and upgrades

- Slots 0–8 of the factory keep the order of the v1 factory. Slots 2 and 3 are unused placeholders. This lets a test
  network's proxy that began with v1 storage take the same code; on mainnet they are always 0.
- Everything new is in one ERC-7201 namespace, `zenland.storage.EscrowFactoryV2`: only `offerStatus`.
- A new version must not inherit a contract that declares ordinary state variables. OpenZeppelin's `EIP712` is one,
  so the factory computes its domain separator itself. Keep OpenZeppelin's upgradeable contracts on 5.x and the parent
  order unchanged.
- `test/typescript/v2/StorageLayout.test.ts` checks the layout.
  [v2-spec/check-v1-bytecode.mjs](v2-spec/check-v1-bytecode.mjs) checks that this repository's v1 source is what runs
  on Ethereum.

## 11. The same address on every chain

| Contract | How it is deployed | Same address? |
|---|---|---|
| Factory proxy | `CREATE` from one deploy key at the same nonce (10) on every chain | yes |
| `EscrowImplementationV2` | CREATE2 through [CreateX](https://github.com/pcaversaccio/createx) | yes, required: escrow addresses depend on it |
| `Erc6492Deployer` | CREATE2 through CreateX | yes |
| Fee manager, factory implementation | `CREATE` | not required |

A CREATE2 address depends on the exact bytecode, and the compiler puts a hash of the source into it, comments included.
**Editing even a comment in a file `EscrowImplementationV2` is built from changes its address.** Build with the
`production` profile to get the deployed bytes.

## 12. The agent registry

`AgentRegistryV2` is on Ethereum only and serves deals on every chain. It says which agents have money at stake; it has
no power over any deal.

### 12.1 Stake and profile

- An agent stakes one whitelisted stablecoin and the DAO's token. The minimums are parameters: $1 and 100 tokens at
  launch. The DAO can change them.
- **Maximum arbitrable value** (MAV) = stablecoin stake × 20 by default: how much an agent's open deals should add up
  to. Apps apply it across all chains; no contract enforces it.
- The profile has a description (≤ 150 bytes), a contact (≤ 50 bytes) and two fees (≤ 10 % each). The fees are what the
  agent asks for; a deal is bound only by the fees in its own terms.
- `isEligible(agent)` is true if the agent is registered, available, not frozen and not leaving, both stakes meet
  today's minimums, and the stablecoin is still whitelisted.

### 12.2 Leaving, slashing, freezing

- **Leaving:** `requestUnstake()`, wait for the cooldown (30 days by default, always 14 to 180), then `withdraw()`.
  `cancelUnstake()` stops it. A later change of the cooldown doesn't move a date already set. While leaving, the agent
  can't add stake or become available.
- **Slashing:** the DAO can take part or all of a stake until it is withdrawn, also while the agent waits or is frozen,
  and names the recipient and a reason.
- **Freezing:** a frozen agent can't withdraw.
- Ownership moves in two steps and can't be renounced. The registry always holds exactly the sum of the recorded stakes.

### 12.3 What the cooldown covers

A DAO vote takes about 6 days: 1 day before voting, 3 days of voting, 2 days in the timelock. An agent has 7 days to
decide a dispute. With a 30-day wait, the DAO can act on a bad decision made around the time an agent asks to leave. If the
DAO raises `agentResponseTime`, it should raise the cooldown too.

**It doesn't cover later decisions.** Escrows don't ask the registry, so an agent who has left still decides disputes in
deals that name them, with nothing at stake. Apps should show the agent's current status before anyone pays or invites
them; the parties can always settle by a split instead.

## 13. Governance across chains

The Zenland DAO on Ethereum owns every contract on every chain, through its timelock (2-day delay). It reaches the other
chains through each chain's own official bridge. There is no guardian, multisig or other admin key.

### 13.1 Who owns what

| Chain | Owner of the factory and fee manager | How a message travels |
|---|---|---|
| Ethereum | the timelock `0x9f1B5742e1B21747015B9d022C1A62ab287E9a66` | direct call |
| Arbitrum | the timelock's alias `0xB02c5742E1b21747015B9d022c1a62aB287eaB77` | `Inbox.createRetryableTicket` |
| Base | the same alias | `OptimismPortal.depositTransaction` |
| Polygon (planned) | `FxGovernanceReceiver` | `FxRoot.sendMessageToChild` |

The alias is the timelock's address plus `0x1111000000000000000000000000000000001111`. Arbitrum and Base show this
sender when a contract on Ethereum sends them a message. Nobody has a key for it. It also receives the protocol fees on
those chains, which the DAO can move with further messages.

### 13.2 When a message fails

| | Arbitrum | Base | Polygon |
|---|---|---|---|
| Usual delay | 10–15 min | 1–3 min | 7–30 min |
| ETH attached on Ethereum | yes, for gas on Arbitrum; the unused part goes to the alias | none | none |
| Calls per message | one | one | many: all succeed or none |
| If the call fails | anyone can run the ticket again for 7 days, and can extend that time | lost: the DAO must propose it again | stored; anyone can retry it for 7 days |

- A proposal for several chains isn't atomic: one chain can succeed while another fails. Check every message after
  executing a proposal.
- **An old failed message can undo a newer decision** if someone runs it later. Run a failed Arbitrum ticket at once, or
  cancel it in the next proposal, and never have two open proposals that change the same setting. The Polygon receiver
  enforces this itself (§13.3).

### 13.3 `FxGovernanceReceiver` (Polygon)

Polygon's bridge calls a fixed function on one address, so a small contract receives the messages and owns the others.

1. It accepts messages only from Polygon's `FxChild`, and only if the timelock sent them on Ethereum. Both addresses are
   immutable.
2. A message is a list of calls that run in order, all or none. A call to an address without code fails the batch.
3. A failed batch is recorded, not reverted. Anyone can `retry` it with the same data for 7 days.
4. Once a newer message has run, an older failed one can't be retried. The DAO can also cancel a failure with a message.
5. It has no owner, no upgrade and no other entry point. To replace it, the DAO moves the ownership of its contracts.

### 13.4 Building a proposal

[`deploy/governance`](../deploy/governance) turns "call X on chain Y" into the timelock's calls:

```
node deploy/governance/build-proposal.ts <proposal.json> [--out <file>]
```

It returns the arguments for the governor, the ETH the executor must attach (about 0.0017 ETH per Arbitrum call, mostly
refunded to the alias) and what to check on each chain afterwards. It refuses mistakes that can't be undone:

- renouncing ownership, or any zero address as an argument;
- an owner address that belongs to another chain, such as the timelock itself on an L2, also when it is hidden inside
  nested calldata;
- a direct call to a bridge contract instead of an action on that chain;
- more than 20,000,000 gas for all Base actions together, which is the portal's limit per block.

## 14. Tests

| Area | File |
|---|---|
| Escrow: every state, held fees, deadlines, fuzzed conservation of money | `test/solidity/EscrowImplementationV2.t.sol` |
| Offers, orders, signatures, admin, the ERC-6492 attack of §3.4 | `test/solidity/EscrowFactoryV2.t.sol`, `OfferChecksV2.t.sol`, `FactoryBoundsV2.t.sol` |
| Initialising and registering versions, fuzzed | `test/solidity/FreshOnlyFactoryV2.t.sol` |
| Terms texts | `test/solidity/TermsTextV2.t.sol` |
| Fee manager, agent registry, Polygon receiver | `test/solidity/FeeManagerV2.t.sol`, `AgentRegistryV2.t.sol`, `FxGovernanceReceiver.t.sol` |
| A real Kernel smart wallet with a passkey as seller (Base fork) | `test/solidity/fork/KernelSellerFork.t.sol` |
| EIP-712 as a wallet signs it, selectors, storage layout | `test/typescript/v2/OfferEip712.test.ts`, `Selectors.test.ts`, `StorageLayout.test.ts` |
| Proposals and the bridges, end to end on forks | `test/typescript/v2/CrossChainGovernance.test.ts`, `CrossChainGovernanceFork.test.ts` |

How to run them: [README](../README.md#tests). Security review: [v2-security-review.md](v2-security-review.md).
