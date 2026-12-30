# Zenland v2 contract spec

**Live on Ethereum, Arbitrum and Base since 2026-12-30**; Polygon follows. This is the design record: every rule with
the reasoning behind it, written from 2026-12-15 on while v2 was built, so some passages speak of steps that are now
done. D-numbers are this document's decisions (§0). Labels such as Z9, W10, T7b, "step 2" or MULTICHAIN point to the
project's internal notes; the rule itself is always written out here. Addresses: [README](../README.md#deployments).

NYKNYC, the wallet zen.land works with, checks calls by **selector** and escrow addresses by **CREATE2**, so this spec
freezes both (§8). Its requirements are R1–R9 (§11).

**Decisions taken after this spec was written (owner, 2026-12-15; applied in the NYKNYC O11 session):**
- **Chains (Z8, Z9):** Ethereum, Arbitrum, Base, Polygon; no BNB. Polygon about a week after the first three.
- **Tokens (Z10):** USDC on all 4 chains; USDT on Ethereum, Arbitrum (USD₮0) and Polygon (USDT0); Base USDC only;
  Polygon native USDC only. This is each chain's FeeManager whitelist. Ethereum USDT's approve-to-0-first rule is
  handled in the interface/SDK.
- **Agents (Z11):** W9 = yes, so escrow v2 calls no registry on any chain (D8, 5.4). MAV is an interface rule. A new
  AgentRegistry on Ethereum (30-day unstake wait, slashable meanwhile) is `v2-plan.md` step 2b, specced in §14.
- **`sellerAcceptTime` (Z13):** 7 days on the new chains (`initializeFresh`); Ethereum keeps 1 hour (ZIP-002).
- **§13 defaults (W12 → Z14): all yes.**
- **Signed title (D13, step 2, 2026-12-15):** `Offer` and `OrderParams` carry a `string title` (≤ 120 bytes), covered by
  the seller's signature and emitted, never stored. Why:
  with only `termsHash` on-chain, the market couldn't show what a deal is (Z2: no database), and the title in a private
  link wasn't signed, so anyone could change it. It changes `OFFER_TYPEHASH` and the five offer/order selectors (§8,
  `selectors.json`); NYKNYC's spec §3.2 must take the new values (no NYKNYC policy exists yet, N15).
- **Terms hash in v2 (D16, step 3b, 2026-12-15):** `Offer.termsHash` / `OrderParams.termsHash` = keccak256 of the
  *terms document*: JSON with keys sorted and no whitespace, `{schema: "zenland.terms.v2", kind, chainId, factory,
  escrow, terms, offer|order: {…every signed field but termsHash (and an order's expectedEscrow), with the order's
  buyer}}`; addresses EIP-55, integers as decimal strings, text with LF line endings. Builders: SDK `src/v2/terms.ts`
  and pdf-service `src/v2/terms-document.ts`, tested against the same vectors. Why not the PDF hash as in v1: a
  signed offer reaches the buyer as a link, never as a PDF, so the buyer must rebuild what the hash commits to; a
  PDF's bytes change with the print engine, the document's don't. The PDF carries the document as the attachment
  `zenland-terms.v2.json`, and the verify page checks and shows that file. The Solidity comments that say "hash of
  the terms PDF" stay (editing them would move the escrow v2 address); this note overrides them for v2.
- **NYKNYC launches without sessions** (NYKNYC PLAN N15). Every NYKNYC wallet call is a Face ID approval, and NYKNYC
  sellers sign the EIP-712 `Offer` with their passkey (ERC-1271, or ERC-6492 before deployment). `approveOffer` and
  the frozen selector list (§8, R9) stay: any smart-wallet seller can use `approveOffer`, and NYKNYC sessions may come
  back later (NYKNYC spec §11.1). Nothing in this spec changes because of it.

Files next to this one:
- [v2-spec/factory-layout.md](v2-spec/factory-layout.md): the deployed factory's storage, read on-chain today
  (script [v2-spec/check-factory-layout.mjs](v2-spec/check-factory-layout.mjs), read-only).
- [v2-spec/selectors.json](v2-spec/selectors.json): the frozen selector list (§8), machine-readable for tests on both
  sides.

Words: **offer** = a deal the seller proposes (Z1). **Order** = a deal the buyer funds first (Z3). **Creator** = the
seller of an offer or the buyer of an order. **Commits** = the moment the seller is bound: signing/approving an offer,
`accept()` of a named order, or being assigned to an open order.

## 0. Decisions in this spec

| # | Decision | § |
|---|---|---|
| D1 | **One factory upgrade + one new escrow implementation (API 2).** Old v1 escrows keep their code; the v1 `createEscrow` path stays unchanged for implementation version 1. **Superseded by D23:** a fresh factory on every chain, no v1 path. | 1, 6 |
| D2 | **Role-tagged salts:** `finalSalt = keccak256(abi.encode(ROLE, userSalt, creator))`, `ROLE_OFFER` / `ROLE_ORDER`. One `predictEscrow(role, userSalt, creator, version)` for both. | 2 |
| D3 | **Offers:** EIP-712 `Offer` with domain `("Zenland", "2", chainId, factory)`. The seller authorises it in one of two ways: a signature (EOA, ERC-1271, ERC-6492) **or** an on-chain `approveOffer(offerHash)` (smart wallets that can't or won't sign, e.g. NYKNYC sessions later). `acceptOffer` = deploy + fund + **ACTIVE** in one transaction. | 3 |
| D4 | **One offer = one escrow.** The escrow address comes from the offer, so a second accept of the same offer reverts in CREATE2. No "used" storage. | 3.5 |
| D5 | **ERC-6492 deploy calls go through a separate stateless helper.** The factory itself never makes an arbitrary call, because buyers' token allowances point at it. | 3.4 |
| D6 | **Orders:** `createOrder` funds an escrow. With a named seller it starts **PENDING** (today's flow); without one it starts **OPEN** (new state 9): sellers `applyToOrder`, the buyer `assignSeller`s one who applied, or `cancelOrder`s for a full refund. | 4 |
| D7 | **Fees are taken when the seller commits.** Offers: at accept. Orders: the escrow holds the protocol + assignment fees and pays them out at `accept()` / `assignSeller()`; a cancelled, declined or expired order refunds everything. (v1 kept the fee even when the seller declined.) | 4.3 |
| D8 | **No registry calls in escrow v2, on every chain (W9 answered "yes", Z11).** Any address can be the agent; both agent fees are part of the signed / funded terms (≤ 10 % each); the agent can resolve only until `agentInvitedAt + agentResponseTime`. | 5.4 |
| D9 | **Payout direction is never chosen by arguments (R4).** In v2 `release()` is buyer-only; the seller's claim after the protection time is a separate `sellerClaim()`. | 5.3 |
| D10 | **The selector list is frozen (§8).** Any change = a new NYKNYC policy and a new session for every NYKNYC user. | 8 |
| D11 | **Factory storage:** v1 slots 0–8 stay as they are (checked on-chain); new variables go into one ERC-7201 namespace. The upgrade runs `migrateToV2(escrowV2)` as `reinitializer(2)`; new chains deploy the proxy with `initializeFresh(...)` in the same transaction. | 9 |
| D12 | **A version number names one implementation forever:** v2 `registerImplementation` refuses to overwrite. Version 2 = the same escrow v2 address on every chain. | 6.3, 10 |
| D13 | **Every offer and order carries a signed `title`** (≤ 120 bytes UTF-8, may be empty), emitted in `OfferPublished` (inside the offer) and `EscrowCreatedV2`, never stored. The open market and a link show it without a database, and the seller's signature covers it. | 3.1, 4.1, 7 |
| D14 | **New `AgentRegistryV2` on Ethereum only** (Z11, step 2b): same profile and stakes as today, no escrow calls, `requestUnstake` → cooldown (30 days, snapshotted at request) → `withdraw`; the timelock can slash and freeze until the stake is withdrawn. MAV stays a view the interface reads. The v1 `AgentRegistry` stays for v1 escrows. | 14 |
| D15 | **Cross-chain governance without new trust:** the Ethereum timelock owns everything; on Arbitrum and Base through its L2 alias `0xB02c…aB77` (no contract), on Polygon through one `FxGovernanceReceiver` (FxChild + root sender = timelock, atomic batch, 7-day retry, DAO cancel). No guardian, no receiver delay (Z9). A builder turns "call X on chain Y" into the timelock's calls. | 15 |
| D16 | **v2 `termsHash` = keccak256 of the terms document, not of the PDF** (step 3b): a canonical JSON with every signed field of the offer/order except `termsHash`, plus chain id, factory, predicted escrow and the terms text. The buyer's browser rebuilds it from the link (offer + signature + text) without a server and without depending on the Chrome build that printed a PDF; the PDF attaches it byte for byte. v1 keeps the PDF hash. No contract change. | 3.1, 7 |
| D17 | **Offer checks tightened after the first audit passes** (2026-12-16, factory implementation only: no selector, storage, event or escrow-address change). (a) The ERC-6492 helper is never a party: seller, agent or buyer = `SIG_DEPLOYER` → `Factory__SigDeployerIsParty` (anyone can call anything through it). (b) A signature longer than `MAX_SIGNATURE_LENGTH` (8192 bytes) is refused before anything else, also for approved offers (`publishOffer` emits it). (c) Outside a 6492 envelope the seller's own key counts first (`ecrecover`), then ERC-1271, so an EIP-7702 account signs with its key whatever its delegate's ERC-1271 does. (d) `publishOffer` checks the parties it can know (seller ≠ 0, seller ≠ agent, seller ≠ a fixed buyer). | 3.3, 3.4, 3.6 |
| D18 | **Bounds after audit passes AU3–AU6** (2026-12-16; factory implementation and `AgentRegistryV2` only: no selector, storage, event or escrow-address change). (a) `sellerAcceptTime` is in [1 hour, 30 days] in `setSellerAcceptTime` and `initializeFresh`: at 0 a named order's deadline is "never", so a silent seller would freeze the buyer's money for good (A-6). (b) `buyerProtectionTime` ≤ 365 days for offers and orders: in an order the buyer writes it, and the seller can't claim before it ends (A-8). (c) The factory's `renounceOwnership` reverts, and the proposal builder refuses renounce and the wrong owner address per chain (A-9, §15.4). (d) `isEligible` also needs the agent's stablecoin to be whitelisted in the registry's current FeeManager (A-12, §14.3). (e) §14.2 "Why 30 days is enough" covers only disputes already running when the agent asks to leave; later rulings are covered by the interface and the DAO watching leaving agents (A-10). | 3.5, 6.3, 6.4, 14, 15.4 |
| D19 | **Stale governance messages after audit pass AU7** (2026-12-16; `FxGovernanceReceiver` and the builder only, neither deployed: no selector, storage, event or escrow-address change). (a) The receiver keeps `lastExecutedStateId`; once a message with a higher stateId has run, an older failed one can't be retried (`Fx__NewerMessageRan`): it would undo the newer decision, and a DAO cancel can't arrive within the 7-day window (A-13). (b) An Arbitrum ticket that didn't redeem itself is not "lost after 7 days": anyone can `keepalive` it and redeem it later. Operators redeem it at once or the next proposal cancels it; the builder's check line says so and its default `maxFeePerGas` is 5 gwei so tickets redeem themselves (A-13). (c) The builder's ownership guard searches the whole calldata at every byte offset (calls nested in `upgradeToAndCall` or a batch), and refuses the Polygon receiver outside Polygon (A-14). (d) Base gas limit ≤ 20,000,000, OptimismPortal's per-deposit maximum (A-15). | 15.2, 15.3, 15.4 |
| D20 | **Builder remainders after audit re-check AU9** (2026-12-16; builder only, nothing deployed: no contract, selector, storage, event or escrow-address change). (a) An Ethereum action may not target a bridge contract (`BRIDGE.*`, `SEPOLIA_BRIDGE.*`): a hand-built ticket, deposit or Fx message would reach an L2 past the per-chain ownership guard; cross-chain calls go through `chain: arbitrum \| base \| polygon` (A-20). (b) Base gas ≤ 20,000,000 for all Base actions of a proposal together, not only per action: OptimismPortal meters every deposit of one L1 block against the same limit and `execute` sends them in one block; a portal revert caused by other deposits in that block is retried by running `execute` again later (A-21). | 15.4 |
| D21 | **A market listing emits its terms text (owner's W25, 2026-12-16, before any mainnet deploy).** `publishOffer(Offer, bytes signature, string termsText)` and `createOrder(OrderParams, string termsText)` (+ the permit variant) take the text D16's terms document carries; the factory emits it (`OfferTermsText(offerHash, text)` after `OfferPublished` when the text isn't empty; `OrderTermsText(escrow, buyer, salt, agentAssignmentFeeBps, text)` after the `EscrowCreatedV2` of every open-market order, empty text too, since `EscrowCreatedV2` lacks the user salt and fee bps the document needs), never stores it and doesn't check it against `termsHash`: readers rebuild D16's document and keep only a text that matches. ≤ `MAX_TERMS_TEXT_LENGTH` = 10,000 UTF-8 bytes (gas is sponsored, W23; every visitor's sync downloads it). A non-empty text on an order without `openMarket` reverts (a private order's text stays in its link). Events and errors are declared in the factory, so escrow v2's bytecode and address don't move; `Offer`, `OrderParams` and `OFFER_TYPEHASH` are unchanged. Three selectors change (§8). | 3.6, 4.1, 6.5, 7, 8 |
| D22 | **A private offer may be saved on-chain (owner's Z20 c, 2026-12-19, v2-plan T7).** `publishOffer` no longer requires `offer.openMarket`: a seller with a buyer in mind can publish so the link is short (zen.land/d/<escrow>, found from `OfferPublished`). Every other check stays (expiry, terms, version, parties, authorisation, revocation, the D21 text and its cap). `openMarket` is a flag for readers only: the market lists `true` alone; a published private offer is public data anyone with its escrow address (or a log scan) finds, which the interface says before the seller chooses it. Factory implementation only: selector, `OFFER_TYPEHASH`, events, storage and escrow v2's bytecode (address) unchanged, so `selectors.json` and NYKNYC's policy shape stay; NYKNYC's sponsorship must not refuse a `publishOffer` whose `openMarket` is false. `Factory__OfferNotOpenMarket` is no longer raised (it stays declared in `EscrowErrorsV2`, part of escrow v2's build). **Only the seller publishes a private offer (audit A-28, 2026-12-19):** `!openMarket && msg.sender != seller` reverts `Factory__PrivateOfferNotFromSeller()` (declared in the factory), so whoever else holds the long link can't make it public; a listed offer may still be published by anyone. NYKNYC: a sponsored private `publishOffer` comes from the seller's own wallet (selector and shape unchanged). | 3.1, 3.6, 6.5, 7, 12 |
| D23 | **Fresh-only factory (owner, 2026-12-19, v2-plan Z21; follows Z19: a new Zenland DAO and a fresh factory, the live factory never upgraded).** `EscrowFactoryV2` drops the v1 path and the migration: `createEscrow`, `createEscrowWithPermit`, `predictAddress`, `quoteCreateEscrow`, `quoteCreateEscrowWithAgent`, `migrateToV2`, `setDefaultVersion`, `setAgentRegistry` and the `defaultVersion` / `agentRegistry` getters are gone. Every chain makes its factory with `initializeFresh` (§6.4). **Storage slots keep their positions:** slots 2 and 3 (v1's `defaultVersion`, `agentRegistry`) become unused private placeholders, never read or written, so a proxy made with v1 storage (the testnet stacks) can still take this code by `upgradeToAndCall(impl, 0x)` (§9). `isEscrow` stays: every escrow made here is recorded, and v1 escrows on the Sepolia copy reach it through the old registry. `registerImplementation` refuses an implementation whose API isn't 2 (`Factory__NotApi2(version)`). New `FeeManagerV2` = v1 `FeeManager` with `renounceOwnership` reverting (`Fee__RenounceDisabled`), deployed by every fresh stack; `FeeManager.sol` stays the source of the live v1 contract. Escrow v2's bytecode and address don't move (no file of its build changed). **Selector change:** `createEscrow` (`0x7d7b88b7`) leaves §8 and `selectors.json`, so NYKNYC's policy drops it (their §3.2). `Factory__NotApi1` (in `EscrowErrorsV2`, part of escrow v2's build) is no longer raised and stays declared. | 1, 6, 8, 9, 12 |
| D24 | **A private order may carry its locked terms text (owner's W37 "orders: yes", 2026-12-28, v2-plan S3c).** `createOrder` (+ the permit variant) no longer reverts for a non-empty text without `openMarket`: it emits `OrderTermsText(escrow, buyer, salt, agentAssignmentFeeBps, text)` right after `EscrowCreatedV2` for every open-market order (empty text too, as D21) **and for a private order whose text isn't empty**; a private order with an empty text emits nothing, as before. The text is the buyer's **locked** terms (zen.land's `zl1.` format: AES-256-GCM, the key only in the buyer's link `/d/<escrow>#<key>`, never on-chain), so the link is short and the terms stay private; the contract doesn't look inside it, keeps the 10,000-byte cap and never stores it. Only the buyer can attach a private order's text (it comes in the same call as the buyer's payment, `msg.sender` = buyer), the counterpart of A-28 for offers. Readers: a listed order keeps only a plain text that rebuilds `termsHash` (D21); a private order keeps its text only when it starts with `zl1.`, unchecked until someone with the key opens it and rebuilds `termsHash` from the plain text in the browser. `openMarket` stays the only listing flag (the market lists `EscrowCreatedV2.openMarket` orders alone). `Factory__TermsTextNotListed` is removed (declared in the factory, so escrow v2's build is untouched). Factory implementation only: selectors, events, storage and escrow v2's bytecode (address) unchanged, so `selectors.json` and NYKNYC's policy shape stay. | 4.1, 6.5, 7 |

## 1. Scope

**Changes:**
- `EscrowFactory` → `EscrowFactoryV2` (UUPS upgrade of the proxy `0xba2c6322…0129`; fresh proxy at the same address on
  the new chains, §10).
- New `EscrowImplementationV2` (registered as version 2).
- New tiny `Erc6492Deployer` helper (§3.4).
- Libraries: **new files** `EscrowTypesV2` (v2 structs, `EscrowState` with `OPEN`, `OfferStatus`), `EscrowEventsV2`,
  `EscrowErrorsV2` (step 2). v2 code reuses v1's events and errors where the meaning is the same. The v1 files are
  left untouched, so the v1 sources stay identical to `38d9e87`, the deployed build (§9 check 2).

**Doesn't change:**
- **Old escrows (implementation version 1).** They keep calling the old `AgentRegistry`, which checks
  `factory.isEscrow(msg.sender)` (`AgentRegistry.sol:133`). So the factory must keep `isEscrow` (slot 5) and its getter
  forever, or v1 escrows in `AGENT_INVITED` can't close their case.
- `FeeManager`: one per chain, as today. Its address is not part of any escrow address (MULTICHAIN §4).
- `AgentRegistry` on Ethereum: still used by v1 escrows and by v1 `createEscrow`.

**Out of scope, needed elsewhere:**
- The **new AgentRegistry** with request-unstake + 30-day cooldown (MULTICHAIN §3.1, decision 8). Escrow v2 doesn't
  call any registry, so it doesn't block step 2. Specced in §14 and built in v2-plan step 2b.
- Cross-chain governance receivers (MULTICHAIN §1.4): specced in §15, built in v2-plan step 2d.

## 2. Roles, salts and addresses (R3, R8)

```solidity
bytes32 constant ROLE_OFFER = keccak256("zenland.v2.offer"); // 0xf032fae8…63b6, creator = seller
bytes32 constant ROLE_ORDER = keccak256("zenland.v2.order"); // 0x0ed387bc…537e, creator = buyer

finalSalt = keccak256(abi.encode(role, userSalt, creator));
escrow    = Clones.predictDeterministicAddress(escrowImplementations[version], finalSalt, factory);
```

- v1 keeps `finalSalt = keccak256(abi.encodePacked(userSalt, buyer))` (52-byte preimage). The v2 preimage is 96 bytes,
  so the two can't collide, and clones of different implementations have different addresses anyway.
- **Views:**
  - `predictEscrow(bytes32 role, bytes32 userSalt, address creator, uint256 version) returns (address)`: reverts on
    an unknown role or an unregistered version.
  - The v1 `predictAddress(userSalt, buyer, version)` stays as it is.
- **The NYKNYC policy's hint** for an escrow call is `(implementation index, finalSalt)`. `EscrowCreatedV2` emits
  `finalSalt` (§7), so wallets read it from the log and never recompute roles.
- **Same address on two chains:** an escrow address is the same on every chain for the same (version, role, salt,
  creator). UI, PDF and SDK always show **chain + address** (MULTICHAIN §4).

## 3. Seller offers (Z1, Z2, R5, R7)

### 3.1 The `Offer` struct and EIP-712

```solidity
struct Offer {
    address seller;
    address buyer;                 // 0 = whoever has the link, or anyone on the open market
    address token;
    uint256 amount;                // what the seller receives on release
    address agent;                 // 0 = no agent ("locked" escrow, as in v1)
    uint256 agentAssignmentFeeBps; // paid by the buyer to the agent at accept; ≤ 1000; 0 if agent = 0
    uint256 agentDisputeFeeBps;    // taken from `amount` by agentResolve; ≤ 1000; 0 if agent = 0
    uint256 buyerProtectionTime;   // ≥ MIN_BUYER_PROTECTION_TIME (1 day)
    bytes32 termsHash;             // keccak256 of the terms document (D16); its PDF shows the predicted address
    string title;                  // what the deal is, ≤ 120 bytes; signed, emitted, never stored (D13)
    bytes32 salt;                  // userSalt, random per offer
    uint256 validUntil;            // unix seconds; accept reverts after it
    uint256 version;               // escrow implementation version; must be API 2
    bool openMarket;               // true = listed on the market; false = private (D22: may still be published)
}
```

- **Type string** (typehash `0xca40d6be…c9b3`):
  `Offer(address seller,address buyer,address token,uint256 amount,address agent,uint256 agentAssignmentFeeBps,uint256 agentDisputeFeeBps,uint256 buyerProtectionTime,bytes32 termsHash,string title,bytes32 salt,uint256 validUntil,uint256 version,bool openMarket)`
  - `title` is hashed as EIP-712 says for `string`: `keccak256(bytes(title))` in the struct hash.
- **Domain:** `name = "Zenland"`, `version = "2"`, `chainId = block.chainid`, `verifyingContract = factory proxy`.
  - The factory implements ERC-5267 `eip712Domain()`.
  - **Compute the separator by hand:** `keccak256(abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("Zenland"),
    keccak256("2"), block.chainid, address(this)))`, then `MessageHashUtils.toTypedDataHash`.
  - **Don't inherit either OpenZeppelin EIP-712 contract:**
    - `EIP712` (non-upgradeable) declares two storage strings (`_nameFallback`, `_versionFallback`). They would shift
      the v1 slots (§9).
    - `EIP712Upgradeable` needs an init step and namespace storage for two constant hashes.
- **`offerHash`** = the full EIP-712 digest, `_hashTypedDataV4(structHash)`. It includes chainId and the factory, so an
  approval or signature for Base can't be used on Arbitrum (R7). View: `hashOffer(Offer) returns (bytes32)`.
- **Protocol fee is not in the offer:** it comes from that chain's FeeManager at accept, as in v1. The buyer's Pay
  batch approves exactly `amount + protocolFee + assignmentFee` (R6), so a fee rise between quote and accept makes
  the transaction revert instead of charging more.

### 3.2 How the seller authorises an offer

| Path | Who | How |
|---|---|---|
| Signature | EOA (MetaMask etc.), any deployed ERC-1271 wallet, an undeployed ERC-6492 wallet | `signTypedData` of the `Offer`; the link carries the offer + signature |
| On-chain approval | smart wallets that can't or won't sign, e.g. **NYKNYC session keys** once they exist (they never sign ERC-1271, NYKNYC spec §11.1 P1). At NYKNYC's launch its sellers use the signature path. | `approveOffer(offerHash)` from the seller's address; the link carries the offer and an empty signature |

Storage: `offerStatus[seller][offerHash]` ∈ {`NONE`, `APPROVED`, `REVOKED`}. Keyed by the seller, so nobody can
approve or revoke for someone else.

- `approveOffer(bytes32 offerHash)`: sets `APPROVED` for `msg.sender`. Reverts if already `REVOKED` (a revoked offer
  stays dead). Emits `OfferApproved(seller, offerHash)`.
- `revokeOffer(bytes32 offerHash)`: sets `REVOKED` for `msg.sender`. Works for both paths, so an EOA seller can kill a
  signed link on-chain. Emits `OfferRevoked`.
- **Why not one approval per seller for all offers:** an approval must commit to the exact terms. A session key may call
  `approveOffer` silently only because the hash pins every field.

### 3.3 Signature check

`_isAuthorised(offer, offerHash, signature)`:
1. `offerStatus[seller][offerHash] == REVOKED` → false.
2. `== APPROVED` → true (signature ignored).
3. Empty signature → false. **Longer than `MAX_SIGNATURE_LENGTH` (8192 bytes) → `Factory__SignatureTooLong`, checked
   before steps 1–2** (D17: `OfferPublished` carries the signature into every visitor's sync even when the offer is
   approved; a NYKNYC 6492 signature is 1.6–2.4 KB). `quoteOffer` answers `authorised = false` for it.
4. Signature ends with the ERC-6492 magic suffix `0x6492…6492` (32 bytes):
   - decode `(address create2Factory, bytes factoryCalldata, bytes innerSig)`;
   - if `seller.code.length == 0`: call `Erc6492Deployer.deploy(create2Factory, factoryCalldata)` (§3.4), ignoring the
     result;
   - then `SignatureChecker.isValidERC1271SignatureNow(seller, offerHash, innerSig)`.
5. Otherwise: `ECDSA.tryRecover(offerHash, signature) == seller` → true; else, if the seller has code,
   `SignatureChecker.isValidERC1271SignatureNow(seller, offerHash, signature)` (D17: an EIP-7702 account has code, but
   the key that recovers to its address controls it, so its plain `signTypedData` counts even when its delegate wraps
   hashes or has no ERC-1271. OpenZeppelin 4.x and Solady check in this order too).

**Kernel wallets (NYKNYC v2: Kernel 3.3, WeightedValidator root, passkey guardians).** Kernel's `isValidSignature`
does not check `offerHash` itself: it wraps it in its own EIP-712 domain first, so the passkey signs

```
offerHash = factory.hashOffer(offer)    // domain "Zenland" / "2" / chainId / factory
wrapped   = keccak256("\x19\x01" ‖ kernelDomain ‖ keccak256(abi.encode(keccak256("Kernel(bytes32 hash)"), offerHash)))
kernelDomain = EIP712Domain(name "Kernel", version "0.3.3", chainId, verifyingContract = the seller's wallet)
signature = 0x00 ‖ abi.encode(bytes[] [ guardianIndex (1 byte) ‖ abi.encode(authenticatorData, clientDataJSON,
            1, r, s, usePrecompiled) ])     // 0x00 = root validator; WebAuthn assertion over `wrapped`
```

and, while the wallet has no code on that chain, the ERC-6492 wrapper `abi.encode(FactoryStaker, deployWithFactory(
KernelFactory, initialize(...), walletSalt), signature) ‖ magic`. The wrapped hash is computable before the wallet
exists (it needs only its predicted address). Signing the bare `offerHash`, another chain's domain, or Kernel's
chain-agnostic "replayable" form is refused or never produced (NYKNYC A5). In practice the SDK (step 3) asks the
wallet for `signTypedData` of the offer and gets these bytes back from NYKNYC; it must not build the wrapping itself,
but its off-chain verify (viem `verifyHash` with 6492) must accept them. Proven on a Base fork with the real Kernel
3.3, WeightedValidator and EntryPoint v0.7: `test/solidity/fork/KernelSellerFork.t.sol`.

### 3.4 `Erc6492Deployer` (new, stateless)

```solidity
contract Erc6492Deployer {
    function deploy(address target, bytes calldata data) external { target.call(data); }
}
```

- **Why it exists:** an ERC-6492 signature tells the verifier to make an arbitrary call (deploy the wallet). If the
  factory made that call itself, the call would come *from the factory*, which holds buyers' token allowances. A
  malicious link could then say "deploy via USDC with `transferFrom(victim, attacker, x)`" and drain every open
  allowance.
- **The helper** has no allowances, no balance and no role anywhere, so its calls can do nothing on anyone's behalf.
- **The helper is never a party (D17).** Anyone can make any call *from* it, so as an offer's seller, a deal's agent or
  an order's buyer it would hand that role to everyone (approve an offer, resolve a dispute, sweep the agent fee). The
  factory refuses it in all three places (`Factory__SigDeployerIsParty`). It can still `applyToOrder` on an open order
  (escrow-side, the escrow v2 address must not move), so the SDK and interface never show it as an applicant or agent.
- **Address:** CREATE2 (CreateX / Arachnid), the same on every chain. The factory implementation stores it as an
  **immutable** set in its constructor (step 2: a literal constant would tie the factory's source to the helper's exact
  bytecode hash; the factory implementation's own address doesn't need to match across chains, §10). The constructor
  refuses an address without code, so the helper is deployed first; step 2c's `check` script reads `SIG_DEPLOYER()`
  back on every chain.

> **Invariant F1:** the factory never `call`s an address taken from user input, except the token (`transferFrom`) and
> the registered implementation clones. Test: a 6492 signature whose deploy call is `token.transferFrom(victim, …)`
> must leave the victim's balance unchanged.

### 3.5 `acceptOffer(Offer offer, bytes signature) returns (address escrow)`

`nonReentrant`. Checks, in order (each its own error):
1. `block.timestamp <= offer.validUntil`.
2. `offer.buyer == address(0) || offer.buyer == msg.sender`.
3. Parties: `msg.sender != offer.seller`; if `agent != 0`: `agent != seller`, `agent != msg.sender`; none of them is
   `SIG_DEPLOYER` (D17).
4. Terms: token whitelisted (FeeManager), `amount >= tokenMinimum`, `1 day <= buyerProtectionTime <= 365 days`
   (D18; the upper bound matters for orders, where the buyer writes it), fee bps ≤ 1000,
   both fee bps = 0 when `agent == 0`, `bytes(title).length <= 120`.
5. `escrowImplementations[offer.version]` exists and answers `escrowApiVersion() == 2` (staticcall in try/catch).
6. `_isAuthorised(...)` (3.3).

Effects:
1. Clone at `finalSalt(ROLE_OFFER, offer.salt, offer.seller)`. **If the offer was already accepted, CREATE2 reverts
   here** (D4). `isEscrow[escrow] = true`.
2. `transferFrom(buyer → treasury, protocolFee)`, `transferFrom(buyer → agent, assignmentFee)`,
   `transferFrom(buyer → escrow, amount)` (R6: the buyer is `msg.sender`; nothing else is pulled).
3. `initialize(...)` with role OFFER, so the escrow starts **ACTIVE**, with no held fees.
4. Emit `OfferAccepted(offerHash, escrow, buyer)` and `EscrowCreatedV2(...)` (§7).

- **`acceptOfferWithPermit(Offer, bytes, PermitParams)`:** same, with the v1 try-permit-then-allowance pattern. It is
  for EOA buyers; NYKNYC wallets don't use it, and their policy refuses it.
- **View `quoteOffer(Offer, bytes)`** returns `(escrow, offerHash, protocolFee, assignmentFee, total, status,
  authorised)`. `authorised` is false for a 6492 signature of an undeployed wallet, because a view can't deploy it; the
  UI then says "valid after deployment" and relies on accept.

### 3.6 Open market: `publishOffer(Offer offer, bytes signature, string termsText)` (Z2, D21, D22)

- Requires not expired and `_isAuthorised`. **D22:** `offer.openMarket` may be false: a private offer is saved the
  same way so its link can be short; readers keep it off the market (§7). The code comment in `EscrowTypesV2` ("publishOffer
  refuses it") is out of date and stays so: escrow v2 compiles that file, and editing it would move escrow v2's address. One exception: an empty signature from
  `msg.sender == seller` first sets `APPROVED`, so a NYKNYC seller publishes in one silent call.
- **Also checks the terms and the version as accept does** (step 2): a listing that could never be accepted is refused
  instead of emitted. **Parties as far as they are known (D17):** seller ≠ 0, seller ≠ agent, seller ≠ a fixed
  `buyer`, nobody = `SIG_DEPLOYER`. The taker is unknown at publish, so "taker ≠ seller/agent" waits for accept.
- **Anyone may publish a signed listed offer** (Zenland's paymaster pays the gas for EOA sellers). **A private one
  (`openMarket == false`) only from `msg.sender == seller`** (audit A-28): else `Factory__PrivateOfferNotFromSeller()`,
  so the buyer or anyone the long link reached can't put the offer and its terms text on-chain.
- Emits `OfferPublished(offerHash, seller, token, offer, signature)`: the whole offer and the signature, so the market
  and any taker can rebuild the accept call **without a Zenland database**.
- **The terms text (D21):** `termsText` is the text D16's terms document carries (CRLF already made LF). If it is not
  empty, `OfferTermsText(offerHash, termsText)` follows `OfferPublished`. ≤ 10,000 UTF-8 bytes
  (`Factory__TermsTextTooLong(length)`), never stored. **Not checked against `termsHash` on-chain** (the factory would
  have to rebuild a sorted JSON document): readers rebuild the document from the offer, the chain, the factory, the
  predicted escrow and the text, and keep only a text whose hash is `termsHash`. Anyone may publish a signed offer, so
  a stranger can emit a wrong text; it is dropped, and the buyer still pays exactly the signed offer. A listing with
  no matching text is one whose `termsHash` commits to an empty text, or none the market can show.
- Publishing twice just emits again; the SDK dedupes by `offerHash` and keeps the **shortest** signature (every
  published signature verified on-chain, so a stranger's longer copy can't make each buyer's Pay dearer).
- The contract never unlists. "Taken" = an `EscrowCreatedV2` with role OFFER at `finalSalt(ROLE_OFFER, salt, seller)`
  (any offer with the same seller and salt takes it, D4), or code at the predicted address;
  "withdrawn" = `OfferRevoked`; "expired" = `validUntil`. The interface may hide listings (Z5) but can't delete them.
- **Which agents appear on the market** (W6: registered agents only) is an interface rule, read from the Ethereum
  registry. The contract stays permissionless.

## 4. Buyer orders (Z3)

### 4.1 `createOrder(OrderParams p, string termsText) returns (address escrow)`

```solidity
struct OrderParams {
    bytes32 salt;                  // userSalt
    address seller;                // 0 = open order (sellers apply); set = named seller (PENDING, as v1)
    address token;
    uint256 amount;
    address agent;
    uint256 agentAssignmentFeeBps; // ≤ 1000; 0 if agent = 0
    uint256 agentDisputeFeeBps;    // ≤ 1000; 0 if agent = 0
    uint256 buyerProtectionTime;
    bytes32 termsHash;
    string title;                  // ≤ 120 bytes; emitted, never stored (D13)
    uint256 version;               // must be API 2; no "0 = default" in v2
    address expectedEscrow;        // 0 = skip the check (as v1)
    bool openMarket;               // listed on zen.land (emitted only; no on-chain effect)
}
```

- **Checks:** as offers (terms, version API 2), plus `seller != buyer` and `agent ∉ {buyer, seller}` when they are set.
  **D21:** `termsText` ≤ 10,000 UTF-8 bytes. **D24:** a private order may carry a text too (its locked terms; it
  was refused until 2026-12-28 by `Factory__TermsTextNotListed`, now removed).
- **Effects:**
  - Clone at `finalSalt(ROLE_ORDER, p.salt, msg.sender)`.
  - **One** `transferFrom(buyer → escrow, amount + protocolFee + assignmentFee)`.
  - Initialize with the held fees and the treasury snapshot (`FeeManager.treasury()` now).
  - Emit `EscrowCreatedV2`, then, for every open-market order (empty text too) and every private order with a
    non-empty text (D24), `OrderTermsText(escrow, buyer, p.salt, p.agentAssignmentFeeBps, termsText)` (D21; same reader rule as §3.6. `EscrowCreatedV2` has only `finalSalt` and the fee amount; the document
    needs the user salt and the fee bps. Its other fields come from `EscrowCreatedV2`, with the seller as created).
- **Starting state:** `seller == 0` → **OPEN**; otherwise → **PENDING**, with `sellerAcceptDeadline` from the factory's
  `sellerAcceptTime` (as v1).
- `createOrderWithPermit(OrderParams, string termsText, PermitParams)`: for EOAs, as in 3.5.
- View `quoteOrder(OrderParams, address buyer)` → `(escrow, finalSalt, protocolFee, assignmentFee, total)`.

### 4.2 Open order life (escrow functions)

| Function | Who | From | Does |
|---|---|---|---|
| `applyToOrder(string note)` | anyone but buyer and agent | OPEN | `applied[msg.sender] = true`; emits `SellerApplied(seller, note)`. `note` ≤ 280 bytes, emitted only, never stored. The interface may hide it (Z5). |
| `withdrawApplication()` | an applicant | OPEN | `applied[msg.sender] = false`; emits `ApplicationWithdrawn` |
| `assignSeller(address seller)` | buyer | OPEN | requires `applied[seller]`; sets `seller`; pays the held fees (4.3); **ACTIVE**; emits `SellerAssigned`. The seller consented by applying, so no accept step. |
| `cancelOrder()` | buyer | OPEN | **REFUNDED**; sends `amount + held fees` to the buyer; emits `OrderCancelled` + `Refunded` |

- **No expiry for an open order:** the buyer can cancel at any time while no seller is assigned.
- **Racing:** if the seller withdraws while the buyer's `assignSeller` is pending, the assign reverts. That is
  intended: no one is bound without consent.

### 4.3 Held fees (D7)

- **The escrow stores** `treasury`, `heldProtocolFee`, `heldAssignmentFee`.
- **When the seller commits** (`accept()` from PENDING, `assignSeller` from OPEN), the escrow pays them out *before*
  changing state, zeroes both fields, and emits `FeesPaid(treasury, protocolFee, agent, assignmentFee)`.
- **`decline()`, `cancelExpired()`, `cancelOrder()`** refund `amount + held fees` to the buyer.

> **Invariant E1:** while the escrow is non-terminal, `token.balanceOf(escrow) >= amount + heldProtocolFee +
> heldAssignmentFee`. `initialize` checks it once (so a fee-on-transfer token can't start a deal), and the tests check
> it after every call.

## 5. Escrow implementation v2

### 5.1 Storage (a fresh layout: clones of v2 never share storage with v1 clones)

| Group | Variables (public getters, v1 names kept where the meaning is the same) |
|---|---|
| Parties | `buyer`, `seller` (0 while OPEN), `agent` |
| Terms | `token`, `amount`, `buyerProtectionTime`, `termsHash`, `agentDisputeFeeBps`, `role` (bytes32) |
| State | `state`, `fundedAt`, `fulfilledAt`, `sellerAcceptTimeSnapshot`, `sellerAcceptDeadline`, `agentInvitedAt`, `agentResponseTimeSnapshot` |
| Fees held | `treasury`, `heldProtocolFee`, `heldAssignmentFee` |
| Split | `buyerApprovedSplit`, `sellerApprovedSplit`, `proposedBuyerBps`, `proposedSellerBps`, `splitProposer` (as v1) |
| Orders | `mapping(address => bool) applied` |
| Refs | `factory` (= `msg.sender` of `initialize`) |
| Pure | `escrowApiVersion() returns (uint256) = 2` |

**Dropped from v1:** `agentRegistry`, `feeManager`, `contractValueWad` (they served only MAV and registry calls).
The SDK reads v2 terms from `EscrowCreatedV2` instead (§7).

- **Constructor:** `_disableInitializers()` only. No immutables and no constructor arguments, so the bytecode and
  the CREATE2 address are the same on every chain (R2).

### 5.2 States

`EscrowState` keeps v1's numbers and appends one: `PENDING 0, ACTIVE 1, FULFILLED 2, RELEASED 3, DISPUTED 4,
AGENT_INVITED 5, AGENT_RESOLVED 6, REFUNDED 7, SPLIT 8, OPEN 9`. Terminal: RELEASED, AGENT_RESOLVED, REFUNDED, SPLIT
(as v1).

```
offer ──acceptOffer──► ACTIVE
order, seller set ──► PENDING ──accept──► ACTIVE          (fees paid out)
                         ├──decline / cancelExpired──► REFUNDED (all back)
order, no seller ───► OPEN ──assignSeller──► ACTIVE       (fees paid out)
                         └──cancelOrder──► REFUNDED (all back)
ACTIVE ─confirmFulfillment─► FULFILLED ─sellerClaim (after protection)─► RELEASED
ACTIVE/FULFILLED/DISPUTED/AGENT_INVITED ─release (buyer)─► RELEASED
ACTIVE/FULFILLED ─openDispute─► DISPUTED ─inviteAgent─► AGENT_INVITED ─agentResolve (before deadline)─► AGENT_RESOLVED
AGENT_INVITED ─claimAgentTimeout (after deadline)─► DISPUTED (agent cleared, "locked")
any committed non-terminal ─sellerRefund─► REFUNDED;  ─proposeSplit + approveSplit─► SPLIT
```

"Committed" = not PENDING and not OPEN (the v1 `notPending` modifier becomes `sellerCommitted`).

### 5.3 Functions

| Function | Caller | Allowed in | Change from v1 |
|---|---|---|---|
| `initialize(EscrowInitParamsV2)` | factory, same tx as the clone | — | new struct; checks E1; derives the start state from role + seller |
| `accept()` | seller | PENDING | pays held fees first |
| `decline()` | seller | PENDING | refunds amount + held fees |
| `cancelExpired()` | buyer | PENDING after deadline | refunds amount + held fees |
| `applyToOrder(string)`, `withdrawApplication()`, `assignSeller(address)`, `cancelOrder()` | 4.2 | OPEN | new |
| `confirmFulfillment()` | seller | ACTIVE | — |
| `release()` | **buyer only** | committed, non-terminal | **the seller path is removed** (D9) |
| `sellerClaim()` | seller | FULFILLED, `now >= fulfilledAt + buyerProtectionTime` | **new**: v1's seller branch of `release()` |
| `sellerRefund()` | seller | committed, non-terminal | no registry call |
| `openDispute()` | buyer | ACTIVE, FULFILLED | — |
| `inviteAgent()` | party | DISPUTED, agent ≠ 0 | **no MAV re-check, no `onCaseOpened`** |
| `agentResolve(uint256,uint256)` | agent | AGENT_INVITED, **`now < agentInvitedAt + agentResponseTimeSnapshot`** | fee bps from `agentDisputeFeeBps` (terms), not the registry; deadline new |
| `claimAgentTimeout()` | party | AGENT_INVITED, `now >= deadline` | no registry call |
| `proposeSplit`, `approveSplit` | party | committed, non-terminal | — |

- **Why `sellerClaim` is separate (R4):** the money goes to the caller. A NYKNYC session may then call it silently.
  `release()` sends the buyer's money away and stays an approver action. With v1's combined `release()`, the policy
  couldn't tell the two apart and had to ask for Face ID even for a seller collecting their own pay.
- **No function changes payee by argument:** `agentResolve` / `proposeSplit` / `approveSplit` take bps, but are
  approver actions in NYKNYC's table. `assignSeller` takes an address and is an approver action.

### 5.4 Agents without the registry (Z7, MULTICHAIN §3)

- **Any address can be named**, by the seller in an offer or by the buyer in an order. The registry, MAV, profile and
  slashing live on Ethereum and are read by the interface/SDK, which warns about unregistered agents (Z7 text).
- **Fees are in the terms:**
  - the assignment fee is paid at accept (offers) or at commit (orders);
  - the dispute fee bps is stored in the escrow and taken fee-first in `agentResolve`, as in v1.
  - The cap of 1000 bps (10 %) each mirrors the registry's `MAX_ALLOWED_FEE_BPS`.
- **Agent deadline:** `agentResolve` reverts with `Escrow__AgentDeadlinePassed` after `agentInvitedAt +
  agentResponseTimeSnapshot`. This bounds an agent's power in time, which the new registry's 30-day unstake cooldown
  needs (MULTICHAIN §3.1).
- **The factory bounds `agentResponseTime`** to [1 day, 30 days] in `setAgentResponseTime` (v1 had no bound; mainnet
  value 7 days).
- **Not in v2:** replacing the agent by mutual consent (MULTICHAIN decision 9). Adding it later means a new selector,
  hence a new escrow version and a new NYKNYC policy (R9). If the owner wants it, decide **before step 2**.

> **W9 was answered "yes, drop everywhere" (Z11, 2026-12-15).** Kept for the record: had the answer been "keep the
> registry check on Ethereum", then:
> - Ethereum would need an escrow that calls the registry, so a different implementation and a different address from
>   the other chains. That breaks R2 and doubles the policy's implementation list.
> - The cheaper variant is a factory-only check (`validateAgentForContract` at create when `agentRegistry != 0`), with
>   no re-check at invite. The escrow stays the same everywhere.
>
> MULTICHAIN §7.2 recommended "drop everywhere", and that was chosen.

## 6. Factory v2

### 6.1 New functions

| Function | Notes |
|---|---|
| `acceptOffer`, `acceptOfferWithPermit` | 3.5 |
| `approveOffer(bytes32)`, `revokeOffer(bytes32)` | 3.2 |
| `publishOffer(Offer, bytes)` | 3.6 |
| `createOrder`, `createOrderWithPermit` | 4.1 |
| views `hashOffer`, `offerStatus(seller, hash)`, `predictEscrow`, `quoteOffer`, `quoteOrder`, `eip712Domain`, `ROLE_OFFER`, `ROLE_ORDER`, `OFFER_TYPEHASH`, `SIG_DEPLOYER`; added in step 2: `domainSeparator()`, `finalSaltFor(role, userSalt, creator)`, `FACTORY_V2_STORAGE_SLOT`, `V2_VERSION` | — |

### 6.2 Kept from v1, and what D23 removed

- Kept: the getters `escrowImplementations`, `latestVersion`, `feeManager`, `isEscrow`, `agentResponseTime`,
  `sellerAcceptTime`, `implementationSemver`; `setFeeManager`, `setSellerAcceptTime`, `setImplementationSemver`,
  `_authorizeUpgrade` (`onlyOwner`).
- **Removed by D23 (the v1 path):** `createEscrow`, `createEscrowWithPermit`, `predictAddress`, `quoteCreateEscrow`,
  `quoteCreateEscrowWithAgent`, `setDefaultVersion`, `setAgentRegistry`, the `defaultVersion` and `agentRegistry`
  getters, and `migrateToV2` (§6.4). zen.land's "buyer creates with a known seller" flow is `createOrder` with a named
  seller. Old v1 deals live on the old factory and finish there.

### 6.3 Changed admin

- `registerImplementation(version, impl)` **reverts if the version is already registered** (D12). An offer signs a
  version number, so the number must always mean the same code and the same address. **D23:** it also reverts with
  `Factory__NotApi2(version)` unless the implementation answers `escrowApiVersion() == 2`, the only kind offers and
  orders can make.
- `setAgentResponseTime` is bounded to [1 day, 30 days] (5.4).
- `setSellerAcceptTime` is bounded to [1 hour, 30 days] (D18, `MIN_SELLER_ACCEPT_TIME` / `MAX_SELLER_ACCEPT_TIME`).
  Escrows snapshot the value when made, so a bad value can't be undone for them later; 1 hour is Ethereum's ZIP-002
  value, 7 days the new chains' (Z13).
- `renounceOwnership()` reverts (D18): on Arbitrum, Base and Polygon nothing could ever give that chain's factory an
  owner again. `transferOwnership` stays one-step (an L2 owner's `acceptOwnership` would need a second bridged
  proposal); the builder refuses the wrong owner address per chain (§15.4).
- The v1 `initialize(...)` is removed (the proxies on Ethereum and Sepolia are already initialised; new chains use
  `initializeFresh`).

### 6.4 Initialisers

| Function | Modifier | Used by | Does |
|---|---|---|---|
| `initializeFresh(address feeManager, address owner, address escrowV2, uint256 sellerAcceptTime)` | `reinitializer(2)`, reverts if `owner() != 0` | `new ERC1967Proxy(factoryV2Impl, initializeFresh(...))` in one transaction on every chain (D23; Z19 puts Ethereum on this path too) | Ownable/UUPS/ReentrancyGuard init, sets fee manager, `agentResponseTime = 7 days`, `sellerAcceptTime` (in [1 hour, 30 days], D18), registers version 2 (API checked). |

It bumps OpenZeppelin's `_initialized` to 2, so it can't run twice, and it refuses when an owner exists, so it never
runs on a proxy that was already initialised. **D23 removed `migrateToV2`** (it was `reinitializer(2) onlyOwner`, for
the DAO's upgrade of a v1 proxy). A proxy that already runs a v2 implementation (the testnet stacks) takes this code by
`upgradeToAndCall(impl, 0x)`; a v1 proxy would also need `registerImplementation(2, escrowV2)` from its owner.

### 6.5 Errors (new, in `EscrowErrors`)

- `Factory__OfferExpired`, `Factory__OfferNotForYou`, `Factory__OfferNotAuthorised`, `Factory__OfferRevoked`,
  `Factory__OfferNotOpenMarket` (no longer raised since D22; still declared), `Factory__TitleTooLong(length)`.
- `Factory__NotApi2(version)`, `Factory__VersionAlreadyRegistered(version)`, `Factory__FeeBpsTooHigh(bps)`,
  `Factory__FeeWithoutAgent`, `Factory__AgentResponseTimeOutOfRange`.
- `Escrow__NotApplied(seller)`, `Escrow__AgentDeadlinePassed(now, deadline)`, `Escrow__NoteTooLong`,
  `Escrow__BalanceTooLow(balance, needed)`.
- Added in step 2: `Factory__UnknownRole(role)`, `Factory__AlreadyInitialised`, `Factory__OwnerIsZeroAddress`,
  `Factory__NotApi1(version)` (the v1 path refuses an API-2 version), `Factory__SigDeployerHasNoCode`,
  `Escrow__CannotApply` (buyer or agent applying), `Escrow__BadInitParams` (the escrow's own sanity checks).
- Added by D17, declared in `EscrowFactoryV2` itself (not `EscrowErrorsV2`, which is part of escrow v2's build, whose
  address must not move): `Factory__SigDeployerIsParty`, `Factory__SignatureTooLong(length)`.
- Added by D18, also in `EscrowFactoryV2`: `Factory__SellerAcceptTimeOutOfRange(acceptTime)`,
  `Factory__ProtectionTimeTooLong(protectionTime, max)`, `Factory__RenounceDisabled`.

- Added by D21, also in `EscrowFactoryV2`: `Factory__TermsTextTooLong(length)`, `Factory__TermsTextNotListed` (removed by
  D24).
- Added by D22 (audit A-28), also in `EscrowFactoryV2`: `Factory__PrivateOfferNotFromSeller`.

Existing errors are reused where the meaning is the same (`Factory__SellerIsBuyer`, `Escrow__InvalidState`, …).

## 7. Events (what the indexer-less SDK reads)

Today the SDK replays `EscrowCreated` + escrow logs, and multicalls `buyerProtectionTime`, `termsHash` and
`sellerAcceptDeadline` because they are not in the event (`sdk/src/rpc/sync.ts:208`). **v2 puts every immutable term
into one event, so no multicall is needed for v2 escrows.**

**Factory:**
```solidity
event EscrowCreatedV2(
    address indexed escrow, address indexed buyer, address indexed seller, // seller = 0 for an open order
    bytes32 role, bytes32 finalSalt, uint256 version, uint8 initialState,  // ACTIVE / PENDING / OPEN
    address agent, address token, uint256 amount,
    uint256 protocolFee, uint256 agentAssignmentFee, uint256 agentDisputeFeeBps,
    uint256 buyerProtectionTime, bytes32 termsHash, uint256 sellerAcceptDeadline, bool openMarket, string title);
event OfferApproved(address indexed seller, bytes32 indexed offerHash);
event OfferRevoked(address indexed seller, bytes32 indexed offerHash);
event OfferPublished(bytes32 indexed offerHash, address indexed seller, address indexed token, Offer offer, bytes signature);
event OfferAccepted(bytes32 indexed offerHash, address indexed escrow, address indexed buyer);
// D21, declared in EscrowFactoryV2 (not EscrowEventsV2, which escrow v2's build includes)
event OfferTermsText(bytes32 indexed offerHash, string termsText);   // right after OfferPublished, non-empty text only
event OrderTermsText(address indexed escrow, address indexed buyer, bytes32 salt, uint256 agentAssignmentFeeBps, string termsText); // after every open-market order's EscrowCreatedV2, and a private one's with a text (D24)
```

- **Fees:** for orders, `protocolFee` / `agentAssignmentFee` are the *held* amounts. `ProtocolFeePaid` and
  `AgentAssignmentFeePaid` (v1 events) are still emitted by the factory when an offer pays them at accept.
- **Decided in step 2: the terms are one struct field.** The event as implemented is
  `EscrowCreatedV2(address indexed escrow, address indexed buyer, address indexed seller, EscrowCreatedV2Terms terms)`,
  with `EscrowCreatedV2Terms` = the 15 fields above in the same order (`role` … `title`), in `EscrowTypesV2`. The
  flat form compiled under `production` but not under the test profile; the struct is also simpler for the SDK.
- **Escrow `initialize`** emits v1's `EscrowPending(buyer, amount, deadline)` only when an order starts PENDING (as v1
  did); OPEN orders and offers emit nothing from the escrow at creation (the factory's event has everything).

**Escrow v2:** the v1 events stay as they are (`SellerAccepted`, `FulfillmentConfirmed`, `FundsReleased`, …), plus:
```solidity
event SellerApplied(address indexed seller, string note);
event ApplicationWithdrawn(address indexed seller);
event SellerAssigned(address indexed seller);
event OrderCancelled(address indexed buyer, uint256 refunded);
event FeesPaid(address indexed treasury, uint256 protocolFee, address indexed agent, uint256 assignmentFee);
event SellerClaimed(address indexed seller, uint256 amount);   // followed by FundsReleased, as v1's seller path
```

**What the SDK must do (step 3):**
- **Logs:** factory events plus `EscrowCreatedV2`, then escrow logs for both versions.
- **Order applicants:** read `SellerApplied` / `ApplicationWithdrawn` per order.
- **Market:** offers from `OfferPublished` **with `offer.openMarket`** (D22: a published private offer is findable by
  its predicted escrow, never listed) minus `OfferAccepted` / `OfferRevoked` / expired; orders from
  `EscrowCreatedV2.openMarket && state == OPEN`.
- **Terms texts (D21):** read `OfferTermsText` / `OrderTermsText`; keep a text only if D16's document rebuilt with it
  hashes to the listing's `termsHash` (the first that matches; drop the rest, they cost every visitor's sync).
  **Locked texts (D24, v2-plan S3b/S3c):** for a private offer (the seller's first 3 distinct) or a private order (its
  one text), keep a text that starts with `zl1.` unchecked; whoever opens the link decrypts it with the key from the
  `#fragment` and checks the plain text against `termsHash` before showing it.
- Read the agent registry on Ethereum for every chain (W6).
- Bump `STATE_VERSION`.
- Per chain, from the deployment config: factory, first block, and `ROLE_*`.

## 8. Frozen selector list (R4, R9; NYKNYC spec §11.1)

The "NYKNYC mode" column applies to NYKNYC sessions, which are **not** in NYKNYC's launch (N15). The list stays frozen
so that sessions can come back without a new escrow version.

Computed from the exact signatures with viem `toFunctionSelector`. The v1 ones match NYKNYC §3.2 and the deployed
code. Machine-readable copy: [v2-spec/selectors.json](v2-spec/selectors.json).

| Target | Function | Selector | NYKNYC mode |
|---|---|---|---|
| Escrow v1+v2 | `accept()` | `0x2852b71c` | silent |
| Escrow v1+v2 | `decline()` | `0xab040107` | silent |
| Escrow v1+v2 | `cancelExpired()` | `0xa01e4a1f` | silent |
| Escrow v1+v2 | `confirmFulfillment()` | `0xd2c9ea03` | silent |
| Escrow v1+v2 | `openDispute()` | `0x4fd6137c` | silent |
| Escrow v1+v2 | `inviteAgent()` | `0x314d2933` | silent |
| Escrow v1+v2 | `claimAgentTimeout()` | `0x57b456a6` | silent |
| Escrow v2 | `sellerClaim()` | `0x0b8712c3` | silent (pays the caller) |
| Escrow v2 | `applyToOrder(string)` | `0xea4a8548` | silent |
| Escrow v2 | `withdrawApplication()` | `0x1fcf55ff` | silent |
| Escrow v2 | `cancelOrder()` | `0x6a816548` | silent (refunds the caller) |
| Escrow v1+v2 | `release()` | `0x86d1a69f` | approver |
| Escrow v1+v2 | `sellerRefund()` | `0x0223fddc` | approver |
| Escrow v1+v2 | `proposeSplit(uint256,uint256)` | `0x22586fc5` | approver |
| Escrow v1+v2 | `approveSplit(uint256,uint256)` | `0xe0473c34` | approver |
| Escrow v1+v2 | `agentResolve(uint256,uint256)` | `0x30a31e21` | approver |
| Escrow v2 | `assignSeller(address)` | `0xbc7ff274` | approver |
| Factory | `approveOffer(bytes32)` | `0x31b73542` | silent |
| Factory | `revokeOffer(bytes32)` | `0x276e41c6` | silent |
| Factory | `publishOffer(Offer,bytes,string)` | `0xb81ff348` | silent |
| Factory | `acceptOffer(Offer,bytes)` | `0x679f160c` | approver (Pay) |
| Factory | `createOrder(OrderParams,string)` | `0xf93098a1` | approver (Pay) |
| Factory | `acceptOfferWithPermit`, `createOrderWithPermit(OrderParams,string,PermitParams)` | `0x481b9531`, `0xc9c68bd3` | refused (EOA only) |
| Token | `approve(factory, x)` | `0x095ea7b3` | approver, inside a Pay batch |

**Differences from NYKNYC §3.2 as first written** (updated there the same day):
- The order functions (`applyToOrder`, `withdrawApplication`, `cancelOrder`, `assignSeller`) live on the **escrow**,
  not the factory. The order's state is there, and the escrow's code is immutable and pinned by CREATE2. The factory
  is upgradeable.
- `publishOffer` is new (silent).
- `sellerClaim` is new (silent).
- **D13 (step 2):** the `string title` field changed the five offer/order selectors from the first frozen list
  (`publishOffer` `0x06e13b47`, `acceptOffer` `0x3e7d09f9`, `createOrder` `0x778e18ff`, permit variants `0x1183af11`,
  `0x42419058`) and `OFFER_TYPEHASH` (was `0xa87a9e47…27a2`). Nothing was deployed with the old values.
- **D21 (2026-12-16, W25):** the terms text argument changed `publishOffer` (was `0x0d4a2b14`), `createOrder` (was
  `0x5d8f5cfe`) and `createOrderWithPermit` (was `0xbe13e7fe`). `OFFER_TYPEHASH`, `acceptOffer` and every escrow
  selector are unchanged. Only the testnet stacks (step 8) had the old ones.

- **D23 (2026-12-19, Z21):** `createEscrow(CreateEscrowParams)` `0x7d7b88b7` (v1 path, approver) left the list: the
  factory no longer has it. No other selector changed. NYKNYC's policy drops it.

Test (step 2): compile, take every external selector of `EscrowImplementationV2` and `EscrowFactoryV2`, and check
that each one listed here exists with this exact selector. Any *new* state-changing selector fails the test until it is
added here and to NYKNYC §3.2.

## 9. UUPS storage-layout check

**On-chain today** ([v2-spec/factory-layout.md](v2-spec/factory-layout.md), Ethereum block 26634513, Sepolia block
12341667):
- Every v1 slot matches the source order:
  - 0 `escrowImplementations`, 1 `latestVersion`, 2 `defaultVersion`, 3 `agentRegistry`, 4 `feeManager`,
    5 `isEscrow`, 6 `agentResponseTime`, 7 `sellerAcceptTime`, 8 `_implementationSemver`;
  - raw slot = getter for every value;
  - `escrowImplementations[1]` = `0xCD982ee6…d9AA` at `keccak(1, 0)`.
- Slots 9–16 are empty.
- OpenZeppelin 5 namespaced slots:
  - `_initialized = 1`, so v2 uses `reinitializer(2)`;
  - `owner` = the v1 DAO's timelock `0xA979…20dD`;
  - ReentrancyGuard `_status = 1`;
  - `UPGRADE_INTERFACE_VERSION` = "5.0.0", and the implementation's `proxiableUUID` = the EIP-1967 slot.
- Mainnet `sellerAcceptTime` = **3600 s** (kept for v2). Sepolia = 604800.
- The deployer's nonce on Arbitrum / Base / Polygon / BNB = 0 / 3 / 0 / 0, so the factory address is still
  reproducible (W10).

**Rules for `EscrowFactoryV2`:**
1. Declare the nine v1 variables first, in the same order and with the same types. Nothing is deleted or retyped.
   **D23:** slots 2 and 3 (v1's `defaultVersion`, `agentRegistry`) are private placeholders `__unusedSlot2`
   (`uint256`) and `__unusedSlot3` (`address`): same slot, offset and type, never read or written. They keep a proxy
   made with v1 storage (the testnet stacks) upgradeable to this code; on a fresh proxy they stay 0.
2. All new state goes into one ERC-7201 struct, namespace `zenland.storage.EscrowFactoryV2`, slot
   `0x881fe7a388264216ef202e24b4866c0cc8f70c5866298c39402cf3135ee12400`. It holds only
   `mapping(address => mapping(bytes32 => OfferStatus)) offerStatus`. Constants (the roles, the typehashes, the 6492
   helper address, the EIP-712 name/version hashes) use no storage.
   - **Don't inherit any new contract that declares ordinary state variables.** OpenZeppelin's non-upgradeable
     `EIP712` is one (3.1).
3. Keep `@openzeppelin/contracts-upgradeable` on **5.x** (5.4.0 today): the Ownable / Initializable / ReentrancyGuard
   namespaces must not move. Keep the parent order `Initializable, UUPSUpgradeable, OwnableUpgradeable,
   ReentrancyGuardUpgradeable`.
4. Build with the `production` profile (solc 0.8.28, viaIR, runs 200, cancun), as the deployed code.

**Checks in step 2:**
1. **Layout diff:** compare the storage layout of `EscrowFactory` at `38d9e87` with `EscrowFactoryV2`, using the solc
   `storageLayout` output (hardhat build info, or `forge inspect … storage-layout`). Slots 0–8 must be identical,
   with nothing else outside the namespace. This runs as a test.
2. **Bytecode:** confirm that `38d9e87` built with `production` reproduces the runtime code at the Ethereum factory
   implementation `0x5f2e…0eC7` (modulo metadata). Then the layout in rule 1 is the deployed one, not just the
   repo's. **Done in step 2** ([v2-spec/check-v1-bytecode.mjs](v2-spec/check-v1-bytecode.mjs), read-only): the
   factory implementation matches byte for byte except the CBOR metadata and the `__self` immutable, and escrow v1
   `0xCD98…d9AA` is identical. The v1 sources are unchanged since `38d9e87` (the layout test checks this too).
3. **Ethereum fork test** (retired by Z19/D23, 2026-12-19: the live factory is never upgraded; the test file is gone,
   kept below as the record of what it checked):
   - Run `upgradeToAndCall(v2Impl, migrateToV2(escrowV2))` as the timelock.
   - Then re-run `check-factory-layout.mjs` against the fork: every v1 getter must be unchanged and slots 9–16 still
     empty.
   - Then take a real v1 escrow through `release` / `inviteAgent` + `agentResolve`; the registry's `isEscrow` must
     still pass.
   - Then `acceptOffer` and `createOrder` on version 2.
   - **Done in step 2, removed with the upgrade plan:** a fork test (`ZENLAND_FORK=1`, public RPC, local fork
     only). It checks the getters and raw slots in the test itself instead of re-running the script, takes one v1
     escrow with a real registered agent through accept → dispute → inviteAgent → agentResolve (the old registry's
     case counter goes up and back down) and another through release, then accepts a wallet-signed offer and creates
     and cancels an open order.
4. Re-run `check-factory-layout.mjs` on mainnet just before the DAO proposal (step 9), in case a parameter changed.

## 10. Same addresses on every chain (R1, R2)

**As deployed:** the factory proxy is `0xF6b204a9C178e1B1f4F8CA474c4942b657AEFc3F` on every chain, made at nonce 10 of a new
deploy key; no chain upgrades the v1 factory. The table is the **retired** first plan (one factory at `0xba2c…0129`, nonce
33); its rows for escrow v2 and `Erc6492Deployer` still hold.

| Contract | How | Same address? |
|---|---|---|
| Factory proxy `0xba2c6322…0129` | Ethereum: exists (upgrade). New chains: deployer `0x2deed2…` uses nonces 0–32, then at nonce 33 deploys `ERC1967Proxy(factoryV2Impl, initializeFresh(...))` in one tx (CPIMP-safe). The earlier nonces can deploy the FeeManager and factory implementation, so they aren't wasted. | yes (W10: deployer key unused on new chains until then) |
| Factory implementation | plain CREATE, any address | not needed |
| Escrow v2 implementation | CREATE2 via CreateX (permissioned salt, cross-chain flag `0x00`) or Arachnid; identical bytecode (pinned solc/optimizer/evm, same metadata hash) | **yes, required** (R2) |
| `Erc6492Deployer` | CREATE2, identical bytecode | yes (an immutable of the factory implementation, §3.4) |
| FeeManager | plain CREATE per chain; owner/treasury per chain (MULTICHAIN §2) | not needed |
| Sepolia | factory `0x9f5b7062…bc5e` (a different deployer); upgrade the same way for the step-8 test | its own address (NYKNYC test config carries it) |

- **Z19/D23 (2026-12-19):** the rows above describe the retired upgrade plan. The fresh factory gets one new address on
  all 4 chains from a new deployer key at one nonce (Ethereum included); the mainnet runbook's rewrite (v2-plan Z19)
  replaces this table.
- **Version numbers:** version 2 = the same escrow v2 address on all chains. Version 1 exists only on the old
  factories (Ethereum's live one and the Sepolia copies).
- **Owners per chain:** MULTICHAIN §1.4. Arbitrum/Base: `alias(timelock)` = `0xB02c5742…aB77`.
- **Tooling (step 2c):** `deploy/v2/` ([README](../deploy/v2/README.md)). CreateX salt = deployer ‖ `0x00` ‖ id
  (1 = `Erc6492Deployer`, 2 = escrow v2). On each new chain the deployer also deploys the FeeManager (whitelists the
  tokens, then `transferOwnership` to the owner) and the factory implementation below nonce 33, and on Ethereum the
  factory implementation and `AgentRegistryV2`. The escrow v2 address follows the final build: any source change
  (comments too, via the metadata hash) moves it, so it is fixed only by the audited build.

## 11. NYKNYC requirements R1–R9

| # | Requirement (NYKNYC spec §7) | Met by |
|---|---|---|
| R1 | Factory at one address on all chains | §10 (nonce 33; nonces checked today) |
| R2 | Each implementation version at one address | §10, §5.1 (no immutables / constructor args), D12 |
| R3 | `predictDeterministicAddress(impl, finalSalt, factory)`, role-tagged `finalSalt` | §2 |
| R4 | Pay-out / payee functions on their own selectors | §5.3 (`release` buyer-only, `sellerClaim`, `assignSeller`), §8 |
| R5 | `approveOffer` / `revokeOffer` on-chain, accept with approval **or** EIP-712 + 1271/6492, `OfferPublished` | §3.2–3.6 |
| R6 | Pay pulls exactly amount + fees from `msg.sender` | §3.5, §4.1 |
| R7 | EIP-712 domain with chainId, verifyingContract = factory | §3.1 |
| R8 | Pay functions return + emit the escrow; predict for every role | §2, §3.5, §4.1, §7 |
| R9 | Selector list frozen | §8, `selectors.json`, the step-2 test |

## 12. Tests for step 2 (before any deploy)

- **Offers:**
  - accept by signature: EOA, a deployed Kernel 3.3 account (ERC-1271), an **undeployed** Kernel account (ERC-6492);
  - accept by `approveOffer`;
  - revoked → reverts, and revoke beats approve;
  - expired, wrong buyer, second accept (CREATE2 revert);
  - cross-chain replay (same offer, other chainId → invalid);
  - a signature for another factory → invalid;
  - `publishOffer` rules (empty signature only from the seller; D22: a private offer publishes with its flag false
    and keeps every other check).
- **F1:** a malicious 6492 deploy call (`token.transferFrom(victim, …)` with the victim's allowance to the factory)
  changes nothing.
- **Orders:**
  - OPEN → apply / withdraw / assign / cancel;
  - assign without applying → reverts;
  - named seller → PENDING → accept / decline / cancelExpired;
  - held fees paid exactly once, refunded in full on cancel / decline / expiry;
  - E1 after every call.
- **Escrow v2:**
  - buyer-only `release`, seller `sellerClaim` before / after the protection time;
  - agent deadline on both sides of the boundary;
  - dispute fee taken from the terms;
  - no call to any registry (a mock registry that reverts on every call).
- **Factory:**
  - `registerImplementation` won't overwrite;
  - `setAgentResponseTime` bounds;
  - `initializeFresh` runs once, never on the implementation, refuses a non-API-2 escrow;
  - D23: `registerImplementation` refuses a non-API-2 escrow; every v1-path selector is gone (even for the owner);
  - D23: a proxy made with v1 storage, upgraded to this code, keeps its state (slots 2 and 3 untouched, `isEscrow`
    of an old escrow true) and refuses an offer naming version 1;
  - D23: `FeeManagerV2` can't renounce ownership; transfer and fees as v1 (`test/solidity/FeeManagerV2.t.sol`).
  - D23, fuzzed (`test/solidity/FreshOnlyFactoryV2.t.sol`): no sequence of `registerImplementation` calls stores a
    non-API-2 implementation, overwrites a version or lets a stranger in, and `latestVersion` is the highest stored;
    `initializeFresh` never runs twice, on the implementation, on an owned v1-storage proxy (any caller, any
    arguments: `Factory__AlreadyInitialised`) or inside the owner's `upgradeToAndCall`; no writing function touches
    slots 2 and 3; `isEscrow` is true for exactly the escrows made here.
  - D23 on the live testnet stacks (`test/typescript/v2/TestnetUpgradeFork.test.ts`, `ZENLAND_FORK=1`, production
    build; v2-plan T7b rehearsed): forks of Sepolia, Arbitrum Sepolia and Base Sepolia, the owner runs
    `upgradeToAndCall(impl, 0x)`; every getter, raw slots 0–8 and the OpenZeppelin namespaces unchanged; `check-chain`
    without a FAIL; live and half-way deals (offers, orders, published / approved / revoked offers, v1 escrows whose
    agent case opens or closes through the old registry) finish; new offers, private publish (D22) and orders work.
- **Upgrade:** the layout diff test (§9; slots 2 and 3 as placeholders).
- **Selectors:** §8 test against `selectors.json`.
- **Property / invariant tests** (Foundry): the money held by an escrow always ends up with exactly buyer + seller +
  agent + treasury, and never twice.

**Where these tests are (step 2, 2026-12-15):**

| Area | File |
|---|---|
| Escrow v2: every state, held fees, E1 after each call, agent deadline, `sellerClaim`, fuzzed money conservation | `test/solidity/EscrowImplementationV2.t.sol` |
| Offers (EOA, 1271, 6492 undeployed and deployed, `approveOffer`, revoke, expiry, named buyer, second accept, cross-chain, other factory, edited title), F1, `publishOffer` (listed and private, D22), orders, admin, D23 (no v1 path, API-2-only registration, a v1-storage proxy upgraded to this code), a registry that reverts on every call | `test/solidity/EscrowFactoryV2.t.sol` |
| Listing terms texts (D21): offer text after `OfferPublished` when non-empty, every open-market order's after `EscrowCreatedV2` (empty too), never a private order's, 10,000-byte cap in bytes (Cyrillic too), never stored, private orders refuse a text, a stranger's wrong text changes nothing, gas of a full text | `test/solidity/TermsTextV2.t.sol` |
| A wallet's `signTypedData` (viem) accepted on-chain | `test/typescript/v2/OfferEip712.test.ts` |
| Frozen selectors | `test/typescript/v2/Selectors.test.ts` |
| Layout diff | `test/typescript/v2/StorageLayout.test.ts` |
| Ethereum fork upgrade | a fork test of the retired upgrade plan (removed with it) |
| Real Kernel 3.3 seller (1271, 6492, approve/revoke via EntryPoint) | `test/solidity/fork/KernelSellerFork.t.sol` (`ZENLAND_FORK=1`, `--chain-type op`) |
| v1 bytecode = deployed | `docs/v2-spec/check-v1-bytecode.mjs` |

A real NYKNYC wallet as seller (Kernel 3.3 + WeightedValidator + passkey, Base fork): accept with ERC-1271 from a
deployed wallet; accept with ERC-6492 from an undeployed one (deployed through `Erc6492Deployer`) and after it exists;
wrong wrapping / other chain / other key / edited title refused; wrong 6492 init data reverts and deploys nothing;
`approveOffer` and `revokeOffer` sent by the wallet through EntryPoint v0.7 →
`test/solidity/fork/KernelSellerFork.t.sol` (`ZENLAND_FORK=1 npx hardhat test solidity --chain-type op <file>`; the
OP EVM has the P-256 precompile, the L1 one in this Hardhat version doesn't). Kernel's hash wrapping: §3.3.

## 13. Assumptions the owner could overrule: all confirmed 2026-12-15 (W12 → Z14, W9 → Z11, Z13)

1. **W9 = yes** (no registry calls in v2, Ethereum included). The other answer is in 5.4.
2. **D7, fees at commit:** a buyer whose order is declined, expires or is cancelled gets the fees back. v1 kept them.
3. **D9, `sellerClaim`:** the payout never depends on arguments (R4). It would be silent for NYKNYC sessions later;
   at NYKNYC's launch every call is a Face ID approval anyway.
4. **Application note:** ≤ 280 bytes of free text, in an event only (Z5: the interface can hide it). The alternative is
   no free text at all.
5. **No agent swap and no guardian pause in v2** (MULTICHAIN decisions 4 and 9). Either one, added later, means a new
   escrow version or factory upgrade, and a new NYKNYC policy if it adds an escrow selector.
6. **`sellerAcceptTime`:** each chain sets it in `initializeFresh`: 7 days on the new chains; Ethereum keeps its
   1 hour (Z13).

## 14. `AgentRegistryV2` (Ethereum only; v2-plan step 2b, Z11, MULTICHAIN §3)

**Why a new contract:** the v1 `AgentRegistry` is plain `Ownable`, not upgradeable, and its unstake wait counts from
the last case an escrow reported (`onCaseOpened` / `onCaseClosed`). Escrow v2 reports nothing (D8), so under v1 rules
an agent of v2 deals could withdraw at once. The v1 registry stays deployed and unchanged: v1 escrows call it until
they close (§1). The 11 agents registered there re-register on the new one (v2-plan step 7b).

**Files:** `contracts/core/AgentRegistryV2.sol`, `contracts/interfaces/IAgentRegistryV2.sol` (struct, new events, new
errors). Tests: `test/solidity/AgentRegistryV2.t.sol`, Ethereum fork `test/typescript/v2/AgentRegistryV2Fork.test.ts`.
Run the fork test with `ZENLAND_FORK=1 npx hardhat test nodejs test/typescript/v2/AgentRegistryV2Fork.test.ts`
(local fork only). Deployed size 14.9 KB.

### 14.1 What stays as in v1

- **Stakes:** one stablecoin per agent (must be whitelisted in that chain's `FeeManager`, decimals ≤ 18) plus the DAO
  token. Defaults: min $1 stablecoin (in WAD), min 100 DAO tokens. MAV = stablecoin stake in WAD × `mavMultiplier`
  (default 20), read by the interface only (Z11). **On Ethereum the step-9 proposal sets the minimum stablecoin stake to
  $10**, the v1 registry's live value (the DAO raised it there; `deploy/v2/config.ts` `REGISTRY_V2_LAUNCH`, owner's
  W28); every other v1 value equals the constructor's.
- **Profile:** `description` ≤ 150 bytes, `contact` ≤ 50 bytes, `assignmentFeeBps` ≤ `maxAssignmentFeeBps`,
  `disputeFeeBps` ≤ `maxDisputeFeeBps` (both caps default to, and can never exceed, 1000 = 10 %). The fees are advice:
  the interface copies them into the signed deal terms (§5.4); escrows never read them.
- **Same signatures and selectors as v1** for `registerAgent`, `registerAgentWithPermit`, the four `increase…Stake…`
  functions, `setAvailability`, `updateAgentProfile`, `updateAgentDisputeFee`, `updateAgentAssignmentFee`,
  `getAgentList`, `isAgent`, `getMaxArbitratableValue`, `getParameters`, and the parameter setters, so the agents site
  can reuse today's calls.
- **Same events** where the meaning is the same (v1 `EscrowEvents`): `AgentRegistered`, `StablecoinStakeIncreased`,
  `DaoTokenStakeIncreased`, `AgentAvailabilitySet`, `AgentProfileUpdated`, `AgentDisputeFeeUpdated`,
  `AgentAssignmentFeeUpdated`, `AgentUnstaked` (now emitted by `withdraw`), `ParameterUpdated`, `MavMultiplierUpdated`.

### 14.2 What is new or different

| | v1 | v2 |
|---|---|---|
| Escrow callbacks | `onCaseOpened` / `onCaseClosed`, `escrowFactory`, `validateAgentForContract` | **none** (no factory reference at all) |
| Leaving | `setAvailability(false)` + 30 days after the last case + `executeUnstake()` | `requestUnstake()` → `unstakeAvailableAt = now + unstakeCooldown` (snapshotted) → `withdraw()` at or after it |
| Change of mind | — | `cancelUnstake()` while waiting; the agent is then unavailable until `setAvailability(true)` |
| Slashing | `slashStablecoin` / `slashDaoToken`, only while registered | one `slash(agent, stablecoinAmount, daoTokenAmount, recipient, reason)`, any time until `withdraw`, also while waiting or frozen |
| Freeze | — | `setFrozen(agent, frozen, reason)` by the owner: a frozen agent can't `withdraw` (they can still request or cancel) |
| Owner | `Ownable` | `Ownable2Step`, `renounceOwnership` reverts. Deployed with owner = the timelock `0x9f1B…9a66` directly |
| `unstakeCooldown` | any value | bounded to [14 days, 180 days]; default 30 days |
| Fee caps | silently clamped to 10 % | revert above 10 % |
| Stake received | the requested amount | the balance difference (a fee-on-transfer token can't over-credit an agent) |

**Rules (each has a test):**
1. `withdraw` pays the agent exactly what is left of both stakes, only from `unstakeAvailableAt` on, never while
   frozen, and deletes the agent (who can then register again).
2. While waiting (`unstakeAvailableAt != 0`) the agent can't add stake or `setAvailability(true)`; `requestUnstake`
   sets them unavailable.
3. Changing `unstakeCooldown` doesn't move an agent's existing `unstakeAvailableAt`.
4. `slash` takes at most what is staked, sends it to `recipient` (≠ 0), and reverts if both amounts are 0 or the
   address has no stake record.
5. The registry's balance of each token always equals the sum of the stakes recorded in it (fuzzed).
6. Every admin function is owner-only; the owner is the timelock (checked on an Ethereum fork with the real timelock,
   DAO token, FeeManager and USDC).
7. The functions shared with v1 keep v1's selectors, and v1's escrow hooks (`onCaseOpened`, `onCaseClosed`,
   `executeUnstake`) don't exist.

**What 30 days covers, and what it doesn't (D18, audit A-10):** an agent's power over a v2 deal ends at
`agentInvitedAt + agentResponseTime` (§5.4; 7 days on Ethereum, ≤ 30 days by the factory's bound). The DAO's reaction
time is about 6 days (1-day voting delay, 3-day vote, 2-day timelock). An agent who requests unstake **while holding a dispute**
can act for ≤ 7 days, the DAO needs ≈ 6 days to slash or freeze: 30 days leaves margin. If the DAO raises
`agentResponseTime`, it should raise `unstakeCooldown` with it.

It does **not** cover rulings made later. Escrows never ask the registry (D8), so an agent who has left still decides
the disputes of deals that name it, without a stake behind the ruling; a longer cooldown doesn't change that. The
defences are off-chain: the deal page and the invite confirmation show the agent's live state (leaving with the date its stake can
go, frozen, or no stake any more) instead of "Registered", so a party can settle by a split instead of inviting; and
zen.land/agents lists leaving agents that still have open deals, so DAO members can propose a freeze within the first
~20 days of the cooldown. Closing it on-chain would need escrow hooks (rejected by D8) or a fast guardian freeze
(rejected by Z9).

### 14.3 Storage per agent and views

```solidity
struct AgentInfoV2 {
    bool isActive;            // has a stake record (registered, possibly waiting to withdraw)
    bool isAvailable;         // agent's own switch; false while waiting
    bool frozen;              // set by the owner
    uint8 stablecoinDecimals;
    address stablecoinToken;
    uint256 stablecoinStake;  // token units
    uint256 daoTokenStake;
    uint256 assignmentFeeBps;
    uint256 disputeFeeBps;
    uint256 registrationTime;
    uint256 unstakeAvailableAt; // 0 = not leaving
    string description;
    string contact;
}
```

- `getAgentInfo(agent) returns (AgentInfoV2)`, `getAgentList()`, `agentCount()`, `isAgent(agent)` (= `isActive`).
- `normalizedStakeWad(agent)` = stablecoin stake in 18 decimals; `getMaxArbitratableValue(agent)` = that × multiplier.
- `isEligible(agent)`: active, available, not frozen, not waiting, both stakes ≥ today's minimums, and the stablecoin
  still whitelisted in the registry's current `feeManager` (D18: a delisted token no longer counts as $1 a token). This is what the
  agent picker and the open market (W6) count as "registered agent"; MAV across open deals is the SDK's (step 3).
- An agent stays in `getAgentList()` while waiting, until `withdraw`.

### 14.4 New events and errors (in `IAgentRegistryV2`)

```solidity
event UnstakeRequested(address indexed agent, uint256 availableAt);
event UnstakeCancelled(address indexed agent);
event AgentSlashed(address indexed agent, uint256 stablecoinAmount, uint256 daoTokenAmount, address indexed recipient, string reason);
event AgentFrozen(address indexed agent, bool frozen, string reason);
event FeeManagerSet(address indexed feeManager);

error Registry__UnstakeAlreadyRequested();
error Registry__UnstakeNotRequested();
error Registry__CooldownActive(uint256 availableAt);
error Registry__AgentFrozen();
error Registry__Leaving();
error Registry__CooldownOutOfRange(uint256 value);
error Registry__FeeCapTooHigh(uint256 bps);
error Registry__MavMultiplierZero();
error Registry__ZeroRecipient();
error Registry__NothingToSlash();
error Registry__RenounceDisabled();
```
v1 errors are reused where the meaning is the same (`Agent__AlreadyRegistered`, `Agent__NotRegistered`,
`Agent__…StakeTooLow`, `Agent__FeeExceedsMax`, `Agent__…TooLong`, `Agent__StablecoinNotAccepted`,
`Agent__TokenDecimalsExceedWad`, `Agent__SlashExceedsStake`, `Agent__…IsZeroAddress`, `Agent__PermitFailed`).

**What the SDK and the agents site read (step 3, step 7):** `AgentRegistered`, the stake/profile/fee events,
`UnstakeRequested`, `UnstakeCancelled`, `AgentSlashed`, `AgentFrozen`, `AgentUnstaked`; or simply `getAgentList()` +
`getAgentInfo()` by multicall (one chain, at most a few hundred agents). The registry address and its first block go
into the SDK's Ethereum config with the deploy (step 12).

**Not for NYKNYC's frozen list:** the registry is not a factory or escrow, and NYKNYC launches without sessions (N15).

## 15. Cross-chain governance (v2-plan step 2d, Z9, MULTICHAIN §1)

The DAO on Ethereum (governor → timelock `0x9f1B5742e1B21747015B9d022C1A62ab287E9a66`, 2-day delay) stays the only
owner of every Zenland contract on every chain. It reaches the other chains through each chain's **own** bridge, with
no guardian, no multisig and no receiver-side delay (Z9). What each chain trusts is only that chain's own bridge, which
its escrows trust anyway.

### 15.1 Who owns what

| Chain | Owner of the factory proxy and the FeeManager | Who sends the message on Ethereum | How the call arrives |
|---|---|---|---|
| Ethereum | the timelock | — | the timelock calls the target directly |
| Arbitrum One | `alias(timelock)` = **`0xB02c5742E1b21747015B9d022c1a62aB287eaB77`** | timelock → `Inbox.createRetryableTicket` (`0x4Dbd4fc535Ac27206064B68FfCf827b0A60BAB3f`) | ArbOS redeems the ticket with `msg.sender = alias(timelock)` |
| Base | the same alias address | timelock → `OptimismPortal.depositTransaction` (`0x49048044D57e1C92A77f79988d21Fa8fAF74E97e`, version 6.0.1 on 2026-12-15) | a deposit transaction `from = alias(timelock)` |
| Polygon PoS | **`FxGovernanceReceiver`** (§15.3), one contract, Polygon only | timelock → `FxRoot.sendMessageToChild` (`0xfe5e5D361b2ad62c541bAb87C45a0B9B018389a2`) → `StateSender` (`0x28e4F3a7f651294B9564800b2D01f35189A5bFbE`) | Bor's `StateReceiver` (`0x…1001`) → `FxChild` (`0x8397259c983751DAf40400790063935a11afa28a`) → receiver → targets |

- `alias(a) = a + 0x1111000000000000000000000000000000001111 (mod 2^160)`; Arbitrum and OP Stack use the same offset.
  Nobody holds a key for the alias (finding one = a keccak preimage); on 2026-12-15 it has no code and nonce 0 on
  Arbitrum and Base.
- Arbitrum/Base targets need no new contract: `onlyOwner` simply sees the alias. The alias also receives the
  Arbitrum fee refunds (§15.2) and can spend them later through another retryable.
- Polygon needs a receiver because `FxChild` calls a fixed function (`processMessageFromRoot`) on one address: the
  targets can't check the root sender themselves.
- **Order on Polygon (step 2c):** the receiver is deployed before the factory proxy, since `initializeFresh` takes it
  as `owner`. Its address doesn't need to match anything else.
- **Moving ownership later** (e.g. a new receiver) is an ordinary DAO message: `transferOwnership(newOwner)` on each
  target. The FeeManager and factory are `Ownable` (one step), so the message must name the right address; the
  builder refuses the zero address.

### 15.2 How one call travels, what it costs, what happens when it fails

| | Arbitrum | Base | Polygon |
|---|---|---|---|
| Ethereum-side call | `createRetryableTicket(to, 0, maxSubmissionCost, alias, alias, gasLimit, maxFeePerGas, data)` with `value = maxSubmissionCost + gasLimit × maxFeePerGas` | `depositTransaction(to, 0, gasLimit, false, data)`, value 0 | `sendMessageToChild(receiver, abi.encode(Call[]))`, value 0 |
| Calls per message | one (the alias is not a contract, it can't batch) | one | **many, atomic** (one `Call[]`) |
| ETH the timelock spends | yes: the executor attaches it to `execute` (the timelock holds 0, and the governor's `execute` is payable and forwards `msg.value`) | none (L2 gas is bought by burning L1 gas inside the executor's transaction) | none |
| Delay | ~10–15 min | ~1–3 min (sequencer may delay up to 12 h) | ~7–30 min |
| If the L2 call reverts or runs out of gas | the ticket waits **7 days**, and **anyone can extend that** (`ArbRetryableTx.keepalive`, again and again) and `redeem` it whenever they like; only the alias (a later DAO ticket) can `cancel` it. So it is never safely "lost": redeem it at once if still wanted, else the next proposal cancels it (D19) | **lost**: the deposit is included and fails; no replay. The DAO proposes again | the receiver stores the failed message; anyone can `retry` it for **7 days**, but not once a newer DAO message has run (D19); the DAO can cancel it (§15.3) |
| If L1 gas is above the builder's assumption at execution | `createRetryableTicket` reverts (`maxSubmissionCost` too low), so the whole timelock `execute` reverts and **can be executed again later** (a ready timelock operation never expires) | `depositTransaction` costs more L1 gas, paid by the executor | — |

- `refund addresses = alias(timelock)` on Arbitrum: the excess deposit goes to the alias on Arbitrum, and only the
  alias (the beneficiary) can cancel the ticket. Passing the L1 timelock would be aliased by the Inbox anyway; the
  builder passes the alias explicitly so the message reads the same in both places.
- **Order:** one proposal's messages leave Ethereum in one transaction, in array order. Arbitrum tickets and Base
  deposits are each executed in order on their chain; across chains there is no order. A proposal must not depend on
  "Base before Arbitrum".
- **A proposal that touches several chains is not atomic across them.** One chain can apply it while another fails;
  the fork test and the description (§15.4) say what to check on each chain afterwards.

### 15.3 `FxGovernanceReceiver` (Polygon PoS)

```solidity
struct Call { address target; bytes data; }      // no ETH value: no Zenland admin call needs one

constructor(address fxChild, address rootOwner)   // FxChild 0x8397…a28a, the timelock 0x9f1B…9a66; both immutable
function processMessageFromRoot(uint256 stateId, address rootMessageSender, bytes calldata data) external
function retry(uint256 stateId, bytes calldata data) external          // anyone, within RETRY_WINDOW of the failure
function cancelFailed(uint256 stateId) external                        // only the receiver itself, i.e. a DAO message
function executeBatch(bytes calldata data) external                    // only the receiver itself (internal step)
function failed(uint256 stateId) view returns (bytes32 dataHash, uint64 failedAt)
function lastExecutedStateId() view returns (uint256)                  // highest stateId whose batch ran (D19)
uint256 constant RETRY_WINDOW = 7 days
```

Rules (each has a test in `test/solidity/FxGovernanceReceiver.t.sol`):
1. `processMessageFromRoot` reverts unless `msg.sender == FX_CHILD` **and** `rootMessageSender == ROOT_OWNER`.
   FxPortal's `rootMessageSender` is the `msg.sender` of `FxRoot.sendMessageToChild` on Ethereum, so only the timelock
   passes, never a contract or user that also calls FxRoot.
2. `data = abi.encode(Call[])`, at least one call. The calls run in order, as the receiver, **all or none**: one
   revert undoes the whole batch. A call to an address without code reverts the batch too (an EOA would "succeed"
   silently, so a typo would look like success).
3. **A failed batch doesn't revert the message:** the receiver records `keccak256(data)` and the time under `stateId`,
   emits `MessageFailed(stateId, reason)` and returns. Reverting would leave the message in Bor's `StateReceiver`
   failed list, replayable by anyone forever; storing it here gives the same 7-day window as Arbitrum's tickets and
   a way for the DAO to cancel.
4. `retry(stateId, data)`: anyone, only while the failure is recorded, only with the same bytes, only within
   `RETRY_WINDOW` of the failure. On success the record is deleted (`MessageRetried`); if the batch fails again,
   `retry` reverts and the record stays.
5. `cancelFailed(stateId)` only from the receiver itself, i.e. inside a later DAO message: removes the record. And
   (D19, audit A-13) once a message with a higher stateId has run (delivered or retried), `retry` of an older failure
   reverts `Fx__NewerMessageRan(stateId, lastExecutedStateId)`: the cancel alone can't protect the DAO, because a
   proposal made after the failure needs about 6 days of voting and waiting, most of the window. A newer
   message that only failed doesn't block anything. The DAO proposes an outdated message again if it still wants it.
6. A message is executed at most once: Bor delivers each `stateId` once, and a record is deleted before its retry
   runs (a re-entrant `retry` of the same id finds nothing).
7. No owner, no upgrade, no ETH, no other entry point. Replacing it = a DAO message that transfers each target's
   ownership to the new receiver.
8. Gas: Bor gives each state sync **5,000,000 gas** (`StateReceiver`, read 2026-12-15). The batch runs with the
   63/64 of it that a call forwards; the 1/64 left (~78 k) is enough to record a failure. Batches stay well under
   that (an admin call is < 100 k).

### 15.4 The proposal builder (`deploy/governance/`)

`crossChain.ts` is pure functions (viem, no network), `build-proposal.ts` the command:

```
node deploy/governance/build-proposal.ts <proposal.json> [--out <file>]
```

Input (example in `deploy/governance/examples/`):

```jsonc
{
  "title": "ZIP-00X: …",               // first line of the description
  "summary": "…",                      // the rest, free text
  "actions": [
    { "chain": "ethereum", "target": "0x…", "signature": "setSellerAcceptTime(uint256)", "args": ["3600"] },
    { "chain": "arbitrum", "target": "0x…", "signature": "…", "args": [], "gasLimit": 300000 },
    { "chain": "base",     "target": "0x…", "data": "0x…" },            // raw calldata instead of signature + args
    { "chain": "polygon",  "target": "0x…", "signature": "…", "args": [] }
  ],
  "polygonReceiver": "0x…",            // required if any action is on Polygon
  "fees": { "arbitrumMaxFeePerGasGwei": "5", "assumedL1BaseFeeGwei": "100" }     // optional, defaults shown
}
```

Output (JSON, plus a plain-text summary on stderr):

```jsonc
{
  "governor": { "targets": [...], "values": [...], "calldatas": [...], "description": "…" },  // for propose()
  "descriptionHash": "0x…",
  "executeValueWei": "…",              // ETH the executor must attach to governor.execute(...)
  "messages": [                        // one per Ethereum-side call, same order
    { "chain": "arbitrum", "l1Target": "0x4Dbd…", "valueWei": "…",
      "l2": { "sender": "0xB02c…aB77", "target": "0x…", "data": "0x…", "gasLimit": 300000, "maxFeePerGas": "…", "maxSubmissionCost": "…" },
      "check": "after ~15 min, on Arbitrum: …" }
  ]
}
```

- **Grouping:** every Ethereum action is one timelock call; every Arbitrum or Base action is one message; all Polygon
  actions of a proposal are **one** FxRoot message (one atomic batch), placed where the first Polygon action was.
- **Defaults:** Arbitrum `gasLimit` 300 000 per call (at most 30 M), `maxFeePerGas` 5 gwei (D19; Arbitrum's floor is
  0.01 gwei, it was 0.02 on 2026-12-15: 500× headroom so a ticket redeems itself; the excess is refunded to the alias), `maxSubmissionCost` = `(1400 + 6 × dataLength) × 100 gwei` (Arbitrum's formula at an
  assumed L1 base fee of 100 gwei; it was 0.6 gwei on 2026-12-15). Base `gasLimit` 300 000 (OptimismPortal's minimum is
  21 000 + 40 per byte; maximum 20,000,000, `SystemConfig.resourceConfig().maxResourceLimit` read 2026-12-16: a larger
  deposit reverts the whole `execute`, D19. Re-read it before a big Base action). The 20 M is also the cap on **all
  Base actions of a proposal together** (D20): the portal meters deposits per L1 block; if `execute` reverts there
  because others' deposits in the same block used the room, run `execute` again in a later block.
- **Refused by the builder:** an unknown chain; a target that isn't an address or is zero; `transferOwnership` /
  `setTreasury` etc. to the zero address (any address argument that is zero); signature/args that don't encode;
  Polygon actions without `polygonReceiver`. **Ownership mistakes (D18):** `renounceOwnership()` on any chain; the
  L1 timelock's address in an Arbitrum, Base or Polygon action (nobody we know controls it there); the alias in an
  Ethereum or Polygon action (it only exists as a sender on Arbitrum and Base); the Polygon receiver in an action for
  another chain (D19). Searched in the whole calldata at every byte offset, raw `data` and calls nested in arguments
  (`upgradeToAndCall(impl, data)`, a batch) included (D19, audit A-14). An Ethereum action whose target is a bridge
  contract (Inbox, Bridge, OptimismPortal, FxRoot, StateSender, mainnet or Sepolia): cross-chain calls go through their
  own chain, which the builder wraps and checks (D20, audit A-20).
- **After `execute`, check every message** (its `check` line): an Arbitrum ticket that didn't redeem itself is redeemed
  at once or cancelled by the next proposal; never two proposals in flight that touch the same setting (D19).
- **ETH needed per proposal** (the timelock holds 0, so the executor attaches it): about **0.0017 ETH per Arbitrum
  call** at the defaults (5 gwei × 300 k gas + the submission cost; most of it refunded to the alias on Arbitrum); **0 for Base and Polygon**. The executor
  also pays the L1 gas of `execute` itself, estimated on mainnet 2026-12-15 for one `setSellerAcceptTime`: Arbitrum
  ticket ≈ 103 k gas, Base deposit ≈ 336 k gas (OptimismPortal burns L1 gas for the deposit's 300 k L2 gas, so a
  smaller `gasLimit` costs less), Polygon message ≈ 45 k gas. The fork test's 6-call proposal (2 tickets, 2
  deposits, 1 Polygon batch of 2) used 873 k gas for `executeBatch`: about 0.0005 ETH at 0.6 gwei, 0.03 ETH at 30 gwei.

### 15.5 Tests

- `test/solidity/FxGovernanceReceiver.t.sol` (unit): rules 1–7 with a stand-in FxChild.
- `test/typescript/v2/CrossChainGovernance.test.ts` (unit, no network): the builder's encodings, grouping, value
  sum, refusals; the alias of the timelock equals the address above.
- `test/typescript/v2/CrossChainGovernanceFork.test.ts` (`ZENLAND_FORK=1`, public RPCs, local forks only): on
  Arbitrum, Base and Polygon forks a real `EscrowFactoryV2` proxy (`initializeFresh`) and `FeeManager` are owned by
  the alias / the receiver; the builder makes one proposal for all three; on an **Ethereum fork the real timelock**
  schedules and executes it (with the executor's ETH); the test reads the real bridge events (`InboxMessageDelivered`
  / `MessageDelivered`, `TransactionDeposited`, `StateSynced`), checks the L2 sender each bridge reports, then replays
  each message on its L2 fork: Arbitrum and Base as the reported sender with the message's gas limit, Polygon through
  the real `StateReceiver.commitState` from Bor's system address → real `FxChild` → receiver. The targets' values
  change, and a call from anyone else is refused. ArbOS's own ticket redeem and the OP deposit transaction can't run
  in a local EVM: step 8 rehearses those on Arbitrum Sepolia and Base Sepolia.
