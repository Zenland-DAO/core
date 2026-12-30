# Zenland partner program: contract and counting spec

How the partner program's contracts, the code in a deal's transaction and the monthly count work, and why. Live on
Ethereum, Arbitrum and Base since 2026-12-30; Polygon follows once the v2 contracts are there. Addresses are in the
[README](../README.md#partner-program). The escrow contracts themselves: [v2-spec.md](v2-spec.md).

In one paragraph: a partner registers a short code on one chain. zen.land appends the code to the buyer's paying call
(ERC-8021 data suffix) when the buyer arrived through the partner's link. Once a month a script reads every chain,
finds the deals whose paying transaction carries a code, applies the rules below and writes a report and one Merkle
root per chain. The DAO funds a `PartnerPayouts` contract on each chain from that chain's fee treasury and sets the
root; partners claim. `EscrowFactoryV2`, escrow v2, the frozen selectors (`docs/v2-spec/selectors.json`) and
NYKNYC's spec do not change.

Words: **deal** = a v2 escrow made by the v2 factory. **Paying call** = `acceptOffer`, `acceptOfferWithPermit`,
`createOrder` or `createOrderWithPermit` on the factory (selectors `0x679f160c`, `0x481b9531`, `0xf93098a1`,
`0xc9c68bd3`). **Creation transaction** = the transaction that emitted the deal's `EscrowCreatedV2`. **Fee time** =
the block time when the deal's protocol fee reached the treasury. **Cycle** = one monthly count, named by its month
(`2027-04`), number `202704` on-chain.

## 0. The rules in short

| Topic | Rule | § |
|---|---|---|
| **Who decides** | Nobody approves a partner, and the program opened without a vote: its rules are the ones here and on zen.land/partners. The DAO votes each month's payout, so nothing is paid without a vote, and it can drop a partner or a deal, change the rules or end the program the same way. | 5 |
| **Codes** | 3–20 characters `a-z 0-9 -`, starting and ending with a letter or digit, no `--`. A fixed reserved list and three reserved brand words anywhere in a code. First come, first served; one code per address, for good: no transfer, no release, no rename. | 1 |
| **Where codes live** | `PartnerCodes` is on Base only (Base Sepolia for the testnets) and is read by zen.land and the script for every chain. No owner, no upgrade, holds no money. One address on Base and Base Sepolia: CREATE2 through CreateX with an unprotected salt and no constructor arguments, so the address is known before deployment and anyone can deploy it (a front-run deploys the same contract). | 2, 8 |
| **The suffix** | ERC-8021 schema 1 with `PartnerCodes` as the registry. It is found by matching the paying call to the deal through its CREATE2 salt, never by "the n-th call", and read **right after the call's canonical ABI encoding**, so a title or terms text that happens to end with marker bytes is never read as a code. Up to 3 suffixes in a row are followed, so a wallet that appends its own builder code after ours doesn't hide ours. Any wallet type works when the call's bytes sit inside the transaction; a failed user operation never counts. | 3 |
| **What counts** | The protocol fee of a deal whose creation transaction carries a code that was registered before it, whose owner and payout addresses are neither the buyer nor the seller, created at or after the program's start. Offers: the fee in `ProtocolFeePaid` of the creation transaction. Orders: `FeesPaid.protocolFee` when the seller commits (a refunded order never emits it). Share = `floor(fee × shareBps / 10000)`, `shareBps` = 5000. | 4 |
| **Cycles** | Cut-off at 00:00 UTC on the 1st of each month; a cycle counts fees whose fee time is in `(previous cut-off − 30 days, this cut-off − 30 days]`. Amounts are kept per code, chain and token and released to the code's payout address (as at the cut-off) once they reach the minimum, 20 whole tokens (= $20 for USDC/USDT). | 5 |
| **Payouts** | One `PartnerPayouts` per chain, owned like the factory (timelock / alias / Fx receiver of the Zenland DAO). Cumulative Merkle claims per (account, token): one claim takes everything owed so far. Anyone may claim for an account; the money always goes to the account. The root event carries the URL of the tree file, so zen.land finds the proofs from the chain alone, without a backend. | 6 |
| **The monthly script** | In `deploy/partners/`, public next to the cross-chain proposal builder it uses. Its inputs per cycle are committed in `deploy/partners/cycles/<YYYY-MM>/input.json` and pin blocks per chain, so anyone with the repo and public RPCs gets the same numbers, trees and roots. Link clicks from site analytics are an optional extra input that only adds a column; they never change an amount. | 5.6, 7 |
| **Funding self-heals** | Each cycle funds `Σ cumulative in the new tree − Σ claimed − balance` per chain and token, read at the cut-off's block (`stateBlock`), so a lost Base deposit or a DAO withdrawal is made good by the next cycle. | 5.5 |
| **90 days, last click** | zen.land's rule alone: the browser keeps the code and appends it only within 90 days of the last partner link. Nothing on-chain or in the script checks it. | 3.1 |

## 1. Partner codes

### 1.1 Format

- 3 to 20 bytes, each `a`–`z`, `0`–`9` or `-`. Lower case only: the contract refuses upper case instead of folding
  it, so the code on-chain is exactly the code in links. zen.land lower-cases what a visitor types before checking.
- The first and last character are a letter or digit; `--` never appears. (So `-a-`, `a--b` are refused; `a-b` is fine.)
- Reserved, refused exactly: `abuse admin administrator airdrop api app bonus claim dao docs escrow free help info
  legal mod moderator null official owner partner partners ref refund root security staff support system team test
  undefined verify wallet www zen`.
- Reserved anywhere inside a code: `zenland`, `nyknyc`, `daoland` (so `zenland-team` and `getnyknyc` are refused).
  Dashes don't count when looking for them: `zen-land`, `nyk-nyc-help` and `dao-land` are refused too.
- The two lists are constants in the contract. Changing them means a new `PartnerCodes` (a new registry address in
  every suffix), so they are chosen to be enough for good. Look-alikes (`zen1and`) are not caught: the DAO can drop a
  partner (§5.4).

### 1.2 Life of a code

- **Register:** any address (an EOA, a NYKNYC wallet, any contract) calls `register(code)`. It becomes the code's
  **owner** and its first **payout address**. One code per owner, ever: an address that registered once can't register
  again, even a different code.
- **Payout address:** only the owner can change it (`setPayout`), to any non-zero address. The payout address receives
  claims on **all four chains**, so it must be an address the partner controls on each of them (an EOA or a smart
  wallet with the same address everywhere, as NYKNYC's are). zen.land says this next to the field.
- **No transfer, no release, no rename, no expiry.** A lost owner key leaves the code paying its last payout address.
  This keeps attribution simple: a code in a transaction always means the same partner.
- **The registration time** (block timestamp on Base) is stored and emitted; a deal counts only if it was created
  later (§4.2).

## 2. `PartnerCodes` (Base)

```solidity
enum Status { Free, Taken, Reserved, Invalid }

function register(string calldata code) external
function setPayout(string calldata code, address payout) external      // only the code's owner; payout != 0
function check(string calldata code) external view returns (Status)    // zen.land's live "free / taken" check
function ownerOf(string calldata code) external view returns (address)  // 0 = not registered
function payoutOf(string calldata code) external view returns (address) // 0 = not registered
function registeredAt(string calldata code) external view returns (uint64)  // 0 = not registered
function codeOf(address owner) external view returns (string memory)    // "" = this address has no code

event CodeRegistered(bytes32 indexed codeHash, address indexed owner, string code);
event PayoutSet(bytes32 indexed codeHash, address indexed payout, string code);   // also emitted by register

error PartnerCodes__InvalidCode(string code);
error PartnerCodes__ReservedCode(string code);
error PartnerCodes__CodeTaken(string code);
error PartnerCodes__AlreadyHasCode(address owner, string code);
error PartnerCodes__NotCodeOwner(address caller);
error PartnerCodes__UnknownCode(string code);
error PartnerCodes__ZeroAddress();
```

- Storage: `mapping(bytes32 codeHash => struct { address owner; uint64 registeredAt; address payout; })` and
  `mapping(address owner => string code)`. `codeHash = keccak256(bytes(code))`.
- `register` checks in this order: format (`InvalidCode`), reserved (`ReservedCode`), taken (`CodeTaken`), the caller
  already has a code (`AlreadyHasCode`). Then stores owner = payout = `msg.sender`, `registeredAt = block.timestamp`,
  emits `CodeRegistered` then `PayoutSet`.
- `check` returns `Invalid` for a bad format before looking at reserved or taken, so zen.land can show "letters,
  digits and dashes, 3–20" before "taken". It never reverts.
- **Payout history = the `PayoutSet` events of the code**, in order. The script needs all of them (§4.2).
- No owner, no admin, no upgrade, no ETH, no tokens, no `selfdestruct`, no other function.
- **Invariants (each a test):** a code has at most one owner and it never changes; an address owns at most one
  code and that never changes; `payoutOf != 0` exactly when `ownerOf != 0`; only `ownerOf(code)` moves the payout;
  every accepted code passes §1.1 and every refused one fails it (fuzzed against a reference implementation);
  `check` agrees with what `register` would do.

## 3. The suffix: how a deal carries a code

### 3.1 What zen.land sends

- **Bytes** (exactly ox's `Attribution.toDataSuffix({ codes: [code], codeRegistry: { address, chainId } })`, hex
  in lower case):
  `registry (20 B) ‖ registry chain id (big-endian, minimal bytes) ‖ length of that (1 B) ‖ code (ASCII) ‖ code length (1 B) ‖ 0x01 ‖ 0x80218021802180218021802180218021`
  with registry = `PartnerCodes`, registry chain id = 8453 on mainnet, 84532 on the testnets. One code per suffix.
- **Where:** appended to the paying call's own bytes, i.e. `encodeFunctionData(...) ‖ suffix`. For an EOA that is the
  transaction's `data`; for a NYKNYC wallet it is the factory call inside the batch, **never** the outer
  `execute` (NYKNYC refuses non-canonical `execute` bytes). zen.land appends it itself: wallets drop EIP-5792
  capabilities.
- **When:** only on paying calls, only for a code that `PartnerCodes.ownerOf` says is registered, only within 90 days
  of the browser's last partner link. No other call carries a code.
- **The link:** `zen.land/@<code>` opens the home page, `zen.land/@<code>/<path>` opens
  `/<path>` (its `#…` part kept). zen.land's proxy rewrites it (an `@` folder would be a Next.js parallel route), the
  page stores the code if `PartnerCodes` has it, then `history.replaceState` drops it from the address bar so a
  forwarded page carries no code. `?ref=<code>` on any page is read the same way, quietly, for old links; nothing
  shows that shape.
- Contracts never read it: Solidity's decoder ignores bytes after the arguments. Gas: "alice" is 46 bytes, about 740
  gas of calldata on Ethereum, nothing worth counting on the L2s.

### 3.2 Finding a deal's code

Given a deal E (from `EscrowCreatedV2`: escrow, buyer B, `terms.role`, `terms.finalSalt`) and its creation
transaction T with receipt:

1. **Candidate calls.** Every offset `i` in `T.input` where one of the four paying selectors starts and the bytes from
   `i + 4` ABI-decode as that function's arguments (the decoder ignores what follows). After step 2, a matching call
   that lies inside another matching call's canonical encoding is dropped: the outer one ran, the inner bytes are its
   arguments (an offer signature can hold any bytes, so a copy of the call hidden there by the seller must neither
   add a code nor make the answer ambiguous).
2. **Match the deal.** Keep a candidate only if it creates E: for an offer, `keccak256(abi.encode(ROLE_OFFER,
   offer.salt, offer.seller)) == E.terms.finalSalt`; for an order, `keccak256(abi.encode(ROLE_ORDER, p.salt, B)) ==
   E.terms.finalSalt` and `E.terms.role` is the matching role. CREATE2 makes this unique per deal.
3. **Tie it to the buyer.** The matched call counts only if it sits where B sent it:
   - (a) `T.to` is the factory, `i = 0` and `T.from == B` (an EOA);
   - (b) `T.to` is an EntryPoint (v0.7 `0x0000000071727De22E5E9d8BAf0edAc6f37da032` or v0.8
     `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108`), the call is `handleOps`, and the bytes lie inside the `callData`
     of an operation whose `sender == B` **and** whose `UserOperationEvent` in the receipt has `success == true`;
   - (c) `T.to == B` (B's own smart wallet called directly, e.g. a Safe `execTransaction` relayed by anyone). The
     input of a direct wallet call is composed by whoever sends it and isn't signed as a whole: its offsets, the order
     of its parts and any bytes after them are the sender's. So only the bytes the wallet runs are scanned: `T.input`
     is decoded as one of these entry points, following its own offsets exactly as the wallet's ABI decoder does, and
     the call lies inside its call-data argument: Safe `execTransaction(address,uint256,bytes,uint8,uint256,uint256,
     uint256,address,address,bytes)` (`data`), `execute(address,uint256,bytes)` or `execute(address,bytes)`. Those
     bytes are scanned like an op's `callData` in (b), nesting rule included. Another entry point gives "not
     readable", `execute(bytes32,bytes)` included: ERC-7821 shares that selector with ERC-7579 and lets anyone relay
     an `abi.encode(calls, opData)` whose layout the signature doesn't cover. In all three cases every scanned byte is then B's own signed bytes, so a sender
     can neither take a deal's code nor hide it (a suffix appended after the wallet's `data` is outside the scan).
   Anything else (a relayer contract, an unknown router) gives "code not readable" in the report.
4. **Read the suffix.** Let L be the length of the call's canonical encoding (selector + `encodeAbiParameters` of the
   decoded arguments). The first suffix must start exactly at `i + L`: find the first marker at or after `i + L`,
   parse the suffix backwards from the marker's end (schema 0: `codes ‖ length ‖ 0x00 ‖ marker`; schema 1 as in
   3.1), and require that it starts at `i + L`. If that suffix is not ours, the next suffix must start right where it
   ended; follow at most 3 suffixes in all. **Ours** = schema 1, registry address and chain id equal to ours, exactly
   one code, and that code passes §1.1. The first suffix that is ours gives the code; none gives no code.
   A suffix with an unknown schema id ends the search (its length can't be known).
5. **Why canonical encoding:** a title or terms text is part of the arguments, so marker bytes inside it end before
   `i + L` and are never read. A sender who encodes non-canonically only loses their own code.

- Cases (a) and (b) with Kernel cover every deal zen.land makes today; (b) and (c) also cover other smart wallets
  (Coinbase Smart Wallet, Safe with the 4337 module, …) because the factory call's bytes sit contiguously inside
  whatever wrapper they use. The tests include a NYKNYC 4337 fixture, a batch with two deals and two codes, a
  failed op in a successful bundle, a wallet suffix after ours, a title ending in marker bytes, and a Safe-style
  direct call.

## 4. What counts (the money rules)

Every rule here is a test with a fixture deal that passes and one that fails it.

### 4.1 The deal and its fee

- Only deals made by the v2 factory of each chain (the SDK's `V2_FACTORY`, from its start block), only in tokens
  listed in the cycle's input for that chain (USDC everywhere; USDT on Ethereum, Arbitrum and Polygon).
- **Offers** (`role == ROLE_OFFER`): fee = `feeAmount` of the factory's `ProtocolFeePaid` in the creation
  transaction, with `payer == B` and `token == E.token`, the last such log before E's `EscrowCreatedV2` and after
  the transaction's previous `EscrowCreatedV2` (the factory emits it inside the same paying call); fee time = that
  block's time. It equals `E.terms.protocolFee`; the script checks both and reports a mismatch as an error. No
  `ProtocolFeePaid`, or `E.terms.protocolFee == 0`, = nothing to share (so a zero-fee offer paid after another one in
  the same transaction never takes that one's fee).
- **Orders** (`role == ROLE_ORDER`): fee = `protocolFee` of the escrow's own `FeesPaid` (emitted by E's address when
  the seller accepts or is assigned); fee time = that block's time. An order that is cancelled, declined or expires
  never emits `FeesPaid`, so its refunded fee counts as nothing.
- The agent's assignment fee and dispute fee are never shared.
- **Share** = `floor(fee × shareBps / 10000)` per deal, in token units; `shareBps` = 5000. It is a
  field of each cycle's input, not a constant in any contract, so the DAO can change it for a later cycle with that
  cycle's vote.

### 4.2 The code and who may earn

- The code is the one §3.2 finds in the **creation** transaction (for an order too: the buyer's browser held the
  link when they paid; the seller commits later).
- **Registered before the deal:** `registeredAt(code) < timestamp of the creation transaction's block` (strictly,
  across chains, block times). Registered in the same second or later: no.
- **Not the buyer's or seller's own:** let A(code) = its owner plus every payout address it had from registration up
  to the cycle's cut-off (all its `PayoutSet` events up to the pinned Base block). The deal doesn't count if the buyer
  or the seller is in A(code). Seller = the seller in `EscrowCreatedV2`, or for an open order the seller of
  `SellerAssigned`. Taking the whole history means a partner can't point the payout at a clean address, buy, and
  point it back.
- **After the program's start:** the creation transaction's time ≥ `programStart` (the input's field: the time
  `PartnerCodes` was deployed, i.e. its block's time on Base). Deals before don't count even if their fee comes later.
- **Not dropped** (§5.4).

### 4.3 Reasons a deal with a suffix doesn't count

The report lists every deal that carried one of our suffixes and didn't count, with one reason: `not-registered`,
`registered-after-deal`, `own-deal`, `before-program`, `token-not-listed`, `no-fee`, `fee-not-paid-yet` (an order still
pending or open: it may count in a later cycle), `code-dropped`, `deal-dropped`, `not-readable` (§3.2 step 3).

## 5. The monthly cycle

### 5.1 Timeline

- Cut-off `s` = 00:00 UTC on the 1st of the month. Cycle `2027-04` has `s = 2027-04-01T00:00:00Z`.
- **30-day hold:** a cycle counts the deals whose fee time is in `(s_previous − 30 days, s − 30 days]` (the first
  cycle: from `programStart`). So a fee counts in the first cycle that starts at least 30 days after it was paid. It
  gives the DAO time to see abuse before anything is owed.
- The script runs after `s` (every block it needs is weeks old, final on every chain); the owner submits the proposal;
  claims open when it executes on each chain (§5.5). zen.land shows "next payout: after the vote of <month>", not a
  date it can't promise.

### 5.2 Input (`deploy/partners/cycles/<YYYY-MM>/input.json`, committed before the proposal)

`deploy/partners/cycle-input.ts` checks every field. Chain keys are the proposal builder's; with
`governance.network` "sepolia" they mean Sepolia, Arbitrum Sepolia and Base Sepolia.

```jsonc
{
  "format": 1,
  "cycle": "2027-04",
  "cutoff": "2027-04-01T00:00:00Z",
  "programStart": "2027-02-14T10:31:23Z",        // PartnerCodes' deploy time; same in every cycle
  "shareBps": 5000,
  "previous": "2027-03",                          // null for the first cycle
  "codes": { "chain": "base", "chainId": 8453, "address": "0x…", "startBlock": 0, "block": 0 },  // block: last ≤ cut-off
  "chains": {
    "base": {
      "chainId": 8453, "factory": "0x…", "payouts": "0x…",
      "treasury": "0x…",                          // the factory's owner = fee treasury (timelock / alias / Fx receiver)
      "tokens": [{ "symbol": "USDC", "address": "0x…", "decimals": 6, "minimum": "20000000" }],
      "startBlock": 0,                            // the factory's first block: deals are read from here
      "windowFrom": 0, "windowTo": 0,             // fees paid in these blocks count; windowTo = last block ≤ cut-off − 30 days
      "stateBlock": 0                             // last block ≤ cut-off: PartnerPayouts' balance, claims, root
    }, …
  },
  "drop":      [{ "code": "spammy", "reason": "…" }, { "chain": "base", "escrow": "0x…", "reason": "…" }],
  "reinstate": [{ "chain": "base", "escrow": "0x…", "droppedIn": "2027-03", "reason": "…" }],
  "treeBaseUri": "https://raw.githubusercontent.com/Zenland-DAO/core/main/deploy/partners/cycles/2027-04/",
  "governance": { "network": "mainnet" }         // sepolia: also "timelock"; "polygonReceiver" when Polygon is in
}
```

- `cycle.ts pin` fills the blocks from the RPCs and never changes a committed input. The first cycle takes its
  settings from a file (`--from`, example `deploy/partners/cycle-settings.testnet.json`); later ones copy the previous
  input's settings and drop list (reinstate starts empty).
- **Windows are in blocks and follow each other:** `windowFrom` = the previous `windowTo` + 1 (the first cycle: the
  factory's first block; deals before `programStart` then fail `before-program`). Factory, payouts, start blocks,
  `programStart` and the codes registry must stay as in the previous input, and no chain may be left out (its pending
  would be lost). `run` and `check` re-check that each pinned block is the last one at or before its time.
- **State block, not windowTo, for the payout contract:** claims and the previous cycle's funding
  happen after windowTo; reading balance and claims at the cut-off sees the previous proposal executed (it runs in
  the previous month). If its root isn't on-chain yet, the report warns: wait for that proposal, else this cycle's
  funding and root make up for it.
- The minimum is per token in token units (20 USDC = `20000000`).
- `treeBaseUri` may name a branch rather than a commit: zen.land and the claim both check the tree's root against
  `root()` on-chain, so a changed file is refused, never paid from.
- **Testnets only** (`governance.network` "sepolia"; refused on mainnet): `"test": { "cutoff", "holdSeconds" }` moves
  the cut-off earlier than the month's start and shortens the hold (0 to 30 days), so a rehearsal counts
  today's deals. `cutoff` then equals `test.cutoff`; name and number stay the month's; each cut-off must be after the
  previous cycle's. `pin <YYYY-MM> --test-cutoff <time> --test-hold <seconds>`. Name the test cycle after the month a
  real cycle would pay today's deals in (fee + 30 days → next 1st), so zen.land's deal statuses (§9) read the same.

### 5.3 What the script computes

1. Read the window's deals on each chain (factory and escrow logs up to `windowTo`), find their codes (§3.2),
   apply §4. Result: per deal, counted share or a reason.
2. **Pending per (code, chain, token)** = pending from the previous cycle's `report.json` + this cycle's counted shares
   + reinstated deals' shares.
3. **Release:** if pending ≥ the token's minimum and the code isn't dropped, all of it is released to the code's
   payout address as at `codes.block`, and pending becomes 0. Otherwise it carries over. (The minimum is per claim:
   a claim is per chain and token, so a partner never pays gas to claim a few cents.)
4. **Cumulative per (payout address, chain, token)** = the previous cycle's cumulative + this cycle's releases. Two
   codes with the same payout address add up. Cumulative never goes down: a release can't be taken back.
5. **Trees:** one per chain, leaves = every (account, token, cumulative) with cumulative > 0 on that chain (§6.2).
6. **Funding per chain and token** = `Σ cumulative in the new tree − Σ claimed so far − PartnerPayouts balance`,
   the last two read at `stateBlock` (claimed = the sum of `claimed(account, token)` over the tree's leaves: only they
   can ever have claimed); at least 0. A warning when the treasury holds less at `stateBlock`.
7. **To reproduce cycle C** one runs the script for every cycle from the first to C with their committed inputs
   (`check C`); it stops at the first cycle whose recomputed files differ from the committed ones. `check C --only`
   recomputes C alone from the committed previous report.

### 5.4 Dropping (the DAO can drop a partner or a deal; the contracts have no ban list)

- `drop` by code: none of that code's deals in this window count (reason `code-dropped`) and its pending isn't
  released. Each input carries the full current list: a code stays dropped while it is listed.
- `drop` by deal: that deal doesn't count (`deal-dropped`).
- A dropped deal never counts later by itself. To pay it later, a later cycle lists it in `reinstate` with the cycle
  that dropped it: counted in this cycle if it passes §4 otherwise (both drop kinds are ignored for it, its fee must
  have reached the treasury by `windowTo`). The script refuses a reinstated deal that the named report doesn't list
  as `deal-dropped` or `code-dropped`, or that a report since then counted, so it is paid at most once.
- Every drop and reinstatement has a reason, printed in the report. The DAO votes on the proposal, so it votes on the
  list.
- **A cycle the DAO votes down** paid nothing and must not be built on. `cycle.ts reject <YYYY-MM> --reason <text>`
  renames its folder `<YYYY-MM>-rejected` (kept, with the reason, for the record; out of the history `pin`, `run` and
  `check` read). The next `pin`, of the same month again or of a later one, builds on the last executed cycle: its
  window starts right after that cycle's, so the rejected month's deals are judged again under the new input's drop
  list, and its releases and reinstatements count as never made. Cycle numbers may skip (`setRoot` only needs a
  higher one). `reject` needs the DAO's Governor (a contract whose `timelock()` is the input's `governance.timelock`,
  or else Ethereum's PartnerPayouts owner): every proposal it emitted since the cut-off that carries any of the
  cycle's `proposal.json` calls (any description, so a resubmitted or reposted copy counts) must be `Defeated`,
  `Canceled` or `Expired`, the states from which it can never execute. A roots check alone can't tell a proposal
  still in its vote, or executed with its L2 roots still on their way, from a failed one; re-pinning then would
  reuse the cycle number under an old root. With `--not-submitted` no such proposal may exist. It also refuses when
  a later cycle exists or when any chain's `PartnerPayouts.currentCycle` is already this cycle or later. It assumes
  only the Governor proposes on the timelock (true of the DAO's). `pin` refuses a month before the latest cycle, and `check` refuses a
  history where a cycle's `previous` is not the cycle before it.

### 5.5 The proposal (the cross-chain builder of `docs/v2-spec.md` §13.4)

Per chain with funding > 0 or a new root, in this order: `token.transfer(PartnerPayouts, funding)` per token (the
treasury is the owner on each chain: the timelock, the alias, the Fx receiver), then
`PartnerPayouts.setRoot(cycleNumber, root, treeUri)`.

- Ethereum: timelock calls. Arbitrum, Base: one message per call (the alias can't batch), so funding and root arrive
  separately and in order on that chain; a claim before the funding lands reverts cleanly and works once it lands.
  Polygon: one atomic batch. A chain with nothing new is left out.
- If a message fails (a Base deposit is lost, an Arbitrum ticket isn't redeemed): the next cycle's funding makes up
  the shortfall; a missed `setRoot` is replaced by the next cycle's root, which includes everything.
- The proposal text names the commit of the cycle's files, each root, each funding amount and the report's summary.

### 5.6 Output files (same folder, committed with the proposal)

- `report.json` (format 1, `cycle-count.ts` `Report`): per chain the token totals (deals, volume, fees, counted,
  released, pending, cumulative, claimed, balance, funding, treasury balance), the new root, its tree file and URL,
  the on-chain root and cycle at `stateBlock`, and whether the proposal sets the root; per code (owner, payout address
  at the cut-off, dropped) one line per chain and token with **`minimum`, `pendingBefore`, `counted`, `released` and
  `pending`** (zen.land shows `pending`: the SDK's `partnerReportOfCode` reads it from the `report.json` next to the
  tree URL of the latest `RootSet`); per account and chain the cumulative amount (the leaves); every listed deal
  (chain, escrow, transaction, code, how it reached the factory, fee, share, counted or reason, reinstated); drops,
  reinstatements and warnings. No buyer or seller addresses (the escrow names them on-chain); no input echo (the
  input is in the same folder).
- `report.md`: the same for people, plus GA4 clicks per code when `--clicks` is given, and the command to reproduce.
- `tree-<chain>.json`: OpenZeppelin `StandardMerkleTree.dump()` of that chain's leaves (only chains with a leaf).
- `proposal-input.json` and `proposal.json`: the builder's input (v2-spec §13.4) and output; absent when nothing changes
  on-chain.
- **Clicks:** `--clicks <file>` (`{ code: clicks }` for the month, from site analytics) only adds
  a column to `report.md`. It is not an input, and `check` compares only the JSON files, so clicks never change an
  amount, a root or the check.
- These files are the source, wherever else the report is shown.

## 6. `PartnerPayouts` (one per chain)

```solidity
constructor(address owner_)                                   // the DAO's timelock / its alias / the Fx receiver

function setRoot(uint256 cycle, bytes32 root, string calldata treeUri) external   // onlyOwner; cycle > currentCycle
function claim(address account, address token, uint256 cumulativeAmount, bytes32[] calldata proof) external
function withdraw(address token, address to, uint256 amount) external             // onlyOwner; to != 0
function root() external view returns (bytes32)
function currentCycle() external view returns (uint256)       // e.g. 202704; 0 before the first root
function claimed(address account, address token) external view returns (uint256)
function renounceOwnership() public pure                      // always reverts, as FeeManagerV2

event RootSet(uint256 indexed cycle, bytes32 root, string treeUri);
event Claimed(address indexed account, address indexed token, uint256 amount, uint256 cumulativeAmount, uint256 indexed cycle);
event Withdrawn(address indexed token, address indexed to, uint256 amount);

error PartnerPayouts__CycleNotNewer(uint256 cycle, uint256 currentCycle);
error PartnerPayouts__InvalidProof();
error PartnerPayouts__NothingToClaim(uint256 cumulativeAmount, uint256 alreadyClaimed);
error PartnerPayouts__InsufficientBalance(address token, uint256 needed, uint256 balance);
error PartnerPayouts__ZeroAddress();
error PartnerPayouts__RenounceDisabled();
```

### 6.1 Rules (each a test)

1. `setRoot` only by the owner; `cycle` must be greater than `currentCycle` (numbers may skip months); replaces the
   root; claims always check the latest root. `treeUri` is only emitted.
2. `claim` by anyone; the tokens go to `account`, never to `msg.sender`. Pays `cumulativeAmount − claimed[account][token]`
   and sets `claimed` to `cumulativeAmount` **before** the transfer. `cumulativeAmount ≤ claimed` reverts
   `NothingToClaim`. A wrong proof reverts `InvalidProof`. A balance below the amount reverts `InsufficientBalance`
   (checked before the transfer, so the error is ours, not the token's).
3. A proof from an older root, once a newer root is set, works only if it is also in the newer tree (cumulative trees
   carry every account, so a partner always claims against the latest).
4. **Never more than funded:** total paid out per token ≤ total received per token (fuzzed property with random
   roots, claims, top-ups and withdrawals); `claimed` never decreases.
5. `withdraw` only by the owner (to end the program or move it to a new contract), to a non-zero address, at most the
   balance (`InsufficientBalance` otherwise); `renounceOwnership` reverts; `transferOwnership` refuses 0 (OZ). No ETH,
   no other entry point, no upgrade.
6. Tokens are the chain's USDC / USDT, plain ERC-20 (Ethereum USDT returns no bool: SafeERC20).

`contracts/partners/PartnerPayouts.sol`, `contracts/interfaces/IPartnerPayouts.sol`: plain OpenZeppelin
`Ownable` (one step, as FeeManager: the owner on L2s is an alias that couldn't accept a two-step hand-over without a
bridge message). A zero root is allowed: no proof reaches it, so setting one stops every claim until the next root
(the DAO's way to pause). Any tree change moves every proof, so in practice zen.land always takes proofs from the
latest tree file; an older proof keeps working only when a later cycle sets the same root again. Production build:
see §9 for gas.

### 6.2 Leaf

`leaf = keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, token, cumulativeAmount))))`,
i.e. OpenZeppelin `StandardMerkleTree.of(values, ["uint256", "address", "address", "address", "uint256"])` and
`MerkleProof.verifyCalldata`. Chain id and contract address in the leaf mean a proof for one chain or one contract
never pays on another (a redeployed contract starts with `claimed = 0`, so this matters).

## 7. The script (`deploy/partners/`)

```
node deploy/partners/cycle.ts pin   <YYYY-MM> [--from <settings.json>]   writes cycles/<YYYY-MM>/input.json
node deploy/partners/cycle.ts run   <YYYY-MM> [--clicks <file>]          writes report, trees, proposal
node deploy/partners/cycle.ts check <YYYY-MM> [--only]                   recounts, compares the JSON files (exit 1 if not equal)
   options: --dir <cycles folder>, --rpc <chain>=<url> (else the public RPCs of deploy/v2/config.ts)
```

- It never sends a transaction and holds no key. Public RPCs are enough (logs are read in chunks that halve when a
  node refuses a range; `pin`'s first cycle finds the factory's first block with historical `getCode`, which needs a
  node that keeps old state, or give `startBlock` in the settings).
- Files: `cycle-input.ts` (input rules), `cycle-read.ts` (all chain reads), `cycle-count.ts` (the money rules, pure),
  `cycle-run.ts` (one cycle end to end, report.md, proposal input, write and compare), `cycle.ts` (the command),
  `abis.ts` (human-readable ABI: runs without a build), `tree.ts`.
- **The decoder is a copy of the SDK's** (`decode.ts`, `suffix.ts` = sdk `src/partners/decode.ts`, `suffix.ts`),
  so that this script needs nothing but this repo (and the SDK's extensionless imports don't run under Node's type
  stripping). Both repos
  run the same cases: core's `test/typescript/partners/PartnerDecode.test.ts` is the SDK's decode tests ported, plus
  the same real NYKNYC 4337 fixture (`fixtures/partners-4337.json`, copied from the SDK). Change both together.
- **Reasons, in the order they are checked** (the first that applies is reported): `not-readable` (only when our
  registry's bytes are in the transaction), `not-registered`, `registered-after-deal`, `own-deal`, `before-program`,
  `token-not-listed`, `no-fee`, `fee-not-paid-yet`, `deal-dropped`, `code-dropped`. The SDK's estimate uses the same
  order for the ones it knows.
- **Which deals are listed:** those whose fee reached the treasury in the window (offers created in it, orders whose
  `FeesPaid` is in it) and those created in it without a fee there (an order still waiting at `windowTo` is
  `fee-not-paid-yet` in that cycle and counted in the cycle its fee falls in; one refunded by then is `no-fee`).
- Tests: `PartnerCycleCount.test.ts` (no network: every rule passing and failing, reason order, pending and releases
  over two cycles, two codes with one payout address, a moved payout address, drops, reinstatement once only, funding
  with claims and balances, a lost funding message, the root decision, the proposal's actions) and
  `PartnerCycle.test.ts` (two local chains with the real factory and partner contracts: `pin`, every reason a chain
  can give incl. a smart-wallet deal, a release at exactly the minimum, carry-over, a lost Base transfer made good,
  claims with proofs from the tree files, `check` passing, then failing after an edit to an input or to a previous
  report, and a moved pinned block refused).

## 8. Deployment and addresses

- **`PartnerCodes`:** CreateX `deployCreate2` with an unprotected salt (no sender, no cross-chain flag), no constructor
  arguments: one address on Base and Base Sepolia, known from the bytecode before anyone deploys it, so the SDK can
  carry it early. Any key may send it.
- **`PartnerPayouts`:** CreateX `deployCreate2`, unprotected salt, constructor `owner`: deterministic per chain (the
  owner differs per chain), harmless to front-run (the same owner).
- **Salts:** 20 zero bytes ‖ `0x00` ‖ id (11 bytes), id 1 = `PartnerCodes`, id 2 = `PartnerPayouts`; CreateX's guarded
  salt is then `keccak256(abi.encode(salt))` (checked against CreateX on forks).
- **The owner rule in code:** `PartnerPayouts`' owner is the v2 factory's owner on that chain, read live and checked
  against the v2 profile (mainnet: the timelock of `deploy/v2/mainnet-launch.json`, its alias, or an Fx receiver whose
  `ROOT_OWNER` is that timelock and `FX_CHILD` the bridge's; testnets: the test DAO's timelock and its alias). No
  factory, or another owner, and plan, check and send refuse.
- **Keys:** the v2 launch key `0xfAD4…4e52` sends on Ethereum, Arbitrum and Base, where its factory proxy exists. The
  tooling refuses it everywhere else, Polygon first of all: its next nonces there still place the factory at the
  address it has on the other chains. The v1 deployer `0x2deed2…` is refused on every chain.
- **`programStart`** (§5.2) is the time of the block that deployed `PartnerCodes` on Base. No code can be registered
  before it, so no deal before it could count.
- `check` reads back: code = this build, owner per chain, `currentCycle`, and that `PartnerCodes` refuses a reserved
  code (static call). On the testnets the contracts come from a build with one different comment, so `check` of a later
  build finds nothing at its addresses there; the testnet addresses are in `deploy/deployments/testnet-launch-3/`.

## 9. What zen.land and the SDK read

- **Landing, before sign-in:** `check(code)` on Base for the live "free / taken / reserved / letters, digits and
  dashes" message. The format of §1.1 can be checked first without the chain with
  `/^(?=.{3,20}$)[a-z0-9]+(-[a-z0-9]+)*$/` (agrees with `check` on random strings:
  `test/typescript/partners/PartnerCodes.test.ts`). Gas (production build): `register` ≈ 123k, `setPayout` ≈ 32k; `claim` ≈ 76k–100k (fork dry run on the real USDC/USDT of
  every chain); deploying `PartnerPayouts` ≈ 0.5 M, `PartnerCodes` ≈ 1.1 M through CreateX.
- **Stats page** for the signed-in owner's code (`codeOf`): deals and volume (deals whose creation transaction carries
  the code, by §3.2, counted with §4 as far as the chain already shows: an estimate until the cycle), owed (released
  but not claimed: latest tree cumulative − `claimed`), claimable now (the same, if the contract's balance covers it),
  claimed (`Claimed` events), pending below the minimum (from the last `report.json`, next to the tree file; SDK
  `fetchPartnerReport`), next payout ("after the vote of
  <month>"). Trees come from the URL in the latest `RootSet`; zen.land checks the tree's root equals `root()` before
  using a proof.
- **Analytics:** events carry the code, never an address: `ref_visit {code}` (sent when a link of §3.1 stores a
  code, either shape), and the landing page's funnel without code or address. The
  privacy policy says so.
- **Visible to everyone:** the code in a deal's transaction is public, so anyone can see which partner a deal came
  through (amount, chain, token). The privacy policy and the landing page's FAQ say this plainly.

## 10. Wallets

- Nothing here changes what a wallet signs or which functions it calls: a partner code is extra bytes after the factory
  call inside the wallet's batch, never after `execute`.
- Registering a code, changing the payout address and claiming are gas-free only where the wallet sponsors those calls
  (`PartnerCodes` on Base, `PartnerPayouts` on each chain). Any other wallet pays its own gas.

## 11. Tests

| Part | Tests |
|---|---|
| `PartnerCodes` | `test/solidity/PartnerCodes.t.sol`, `test/typescript/partners/PartnerCodes.test.ts`: §2's invariants; every §1.1 rule with passing and failing examples; `register` fuzzed against a reference checker; events. |
| `PartnerPayouts` | `test/solidity/PartnerPayouts.t.sol`, `test/typescript/partners/PartnerPayouts.test.ts`: §6.1 rules 1–6; the fuzzed "paid ≤ funded" property; leaves made with `StandardMerkleTree` verified by the contract. |
| The suffix on real wallets | `test/solidity/fork/PartnerSuffixFork.t.sol` (Base fork): every paying call with a code after it, from an EOA, with permit, with an ERC-6492 seller and from a real NYKNYC smart wallet. |
| Finding a code | `test/typescript/partners/PartnerDecode.test.ts`: §3.2, with real NYKNYC 4337 transactions as fixtures. The SDK runs the same cases. |
| The monthly count | `PartnerCycleCount.test.ts`, `PartnerCycle.test.ts` (§7). |
| Deploy tooling | `DeployPartners.test.ts` (addresses, senders, owner rule) and the fork dry run `deploy/partners/dry-run.ts`. |
