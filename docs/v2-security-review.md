# Zenland v2 security review: summary

Public summary of the security review of Zenland v2 (contracts in this repository, the `@zenland/sdk` and zen.land),
December 2026, published with the v2 contracts. Spec: [v2-spec.md](v2-spec.md).

The review was done by Claude (Anthropic's AI model, Opus 5.5), not by an audit firm: fourteen passes, each taking one
kind of attack or one set of changes and starting fresh from the code and the spec, then a cold re-read of every fix.

## In one paragraph

No critical or high findings. 28 findings in all: **8 medium, 20 low**, plus 68 notes. 27 are fixed and each fix was
read again by a later pass; 1 is accepted as a design limit (under "Known limits"); none is open. Money
already in an escrow can't be moved by anyone but its parties and their agent. That includes the DAO, an upgrade and a
compromised bridge, because escrows never call the factory back.

## What was checked

| Pass | What | How |
|---|---|---|
| AU1 | Signatures: EIP-712 offers, smart-wallet (ERC-1271/6492) and passkey wallets, replay across chains and versions | unit tests, a real Kernel 3.3 wallet on a Base fork |
| AU2 | Addresses and front-running: predicted escrow addresses, one offer = one escrow, listing spam | fuzzed address tests, SDK tests |
| AU3 | Money: fees, rounding, refunds, permits, USDT and USDC quirks | an invariant run (random deals, an independent money ledger, 3 planted bugs all caught); real USDC/USDT on forks of all 4 chains |
| AU4 | Every escrow state and deadline, to the second | a model written from the spec compared with the code over 6 000 + 200 000 random steps: no difference |
| AU5 | Upgrade and storage: upgrading the v1 factory (the plan before AU14's change), rollback, storage slots, bytecode rebuilt from a clean copy | Ethereum fork of the real factory and timelock |
| AU6 | The new agent registry: stakes, leaving, slashing, freezing | unit and fuzz tests |
| AU7 | Governance on Arbitrum, Base and Polygon through their bridges | forks of all 4 chains, real timelock, real bridge events |
| AU8 | The SDK and zen.land: what the buyer sees = what the contract does; privacy of offer links | SDK tests against the contracts, browser probe of error monitoring and analytics |
| AU9 | Every fix read cold, all review tests re-run, one last whole-system read (twice) | — |
| AU11 | zen.land's open market: which listings show, the hide list, reports, the listing cap, expired listings | unit tests of the market rules |
| AU12 | Listing texts on-chain: can a wrong text show, can a listing be blocked, size | SDK tests against the contracts on a local chain |
| AU13 | The open-market fixes read cold, all review tests re-run | — |
| AU14 | Late contract changes: private offers saved on-chain for short links; the factory made fresh-only (a new factory on every chain, no path from v1) with a new fee manager | unit tests on a fresh stack and on an old-layout proxy upgraded to the new code; all review tests re-run |
| AU15 | The fix for AU14's finding read cold: only the seller can save a private offer on-chain, with no way around it (named buyer, on-chain approval, smart-wallet seller); listings stay open to anyone | a new review test; all review tests re-run |

After these passes one more change went into the factory: a private order may carry its (encrypted) terms text, as private
offers already could. It only adds an event and moves no money. The session that wrote it checked it; it had no separate pass.

About 160 review tests were written along the way; every rule that guards money also has a test in this repository.

## The medium findings

Fixes in the SDK and the app ship with SDK 1.0 and the v2 version of zen.land.

- **A-3** Listings could carry huge signatures, bloating every visitor's download. Signatures are capped at 8 KB in
  the contract and the SDK.
- **A-10** An agent could ask to leave, rule late and take its stake out before the DAO could act. The deal page
  shows a leaving, withdrawn or frozen agent; the spec says plainly what the 30-day wait covers.
- **A-13** A failed cross-chain governance message could run after a newer one and undo it. The Polygon receiver
  refuses stale retries; Arbitrum gets an operating rule (check every message after execution).
- **A-16** Anyone could make an offer look withdrawn in the app. The SDK counts only the seller's own approve or
  withdraw.
- **A-18** Offer and deal links (amount, title, parties) could reach error monitoring. Links are taken out of the
  address bar first and cut from error reports.
- **A-19** The Pay page called a leaving or frozen agent "Registered". It now warns and asks for a tick before Pay.
- **A-27** Whoever held a seller's offer link before the seller listed it could publish wrong listing texts first,
  and the app then never showed that listing. The SDK keeps only the text that matches the signed hash.

The eighth medium finding is a design limit, described under "Known limits": one agent address on every chain.

The 20 low findings were edge cases with no direct loss: limits on DAO-set times, a few wrong messages in the app,
mistakes the proposal builder now refuses (giving away the factory on an L2, gas above Base's limit), the SDK judging a
signature differently from the contract, and three from the open market (banned words in a listing's text, a hidden
address applying to orders, one deal in an unknown token hiding an agent's other listings). The last one: whoever held
a private offer's link could save it on-chain, making public a deal meant to stay private; one check in the factory
now lets only the seller do that.

## Known limits (by design)

- **No pause button.** A bug in new escrows is stopped by a DAO upgrade (vote, then the timelock, plus the bridge's
  delay on L2s). Running escrows can't be reached by any upgrade.
- **Bridges.** On Arbitrum, Base and Polygon, whoever controls that chain's official bridge could pose as the DAO
  there and change fees or settings. They could not touch money in escrows.
- **Token issuers.** Circle and Tether can freeze addresses; a frozen party or agent can lock a deal. Tokens sent
  straight to an escrow address stay there.
- **Fees paid when a deal starts are not refunded** if the seller later refunds.
- **A link without a named buyer** goes to whoever pays first.
- **Agents can leave** while they hold deals: the deal page shows it.
- **One agent address on every chain.** An agent registers once, on Ethereum, and the same address counts as that
  agent on Arbitrum, Base and Polygon. An agent who uses a smart-contract wallet must keep control of that address on
  every chain: whoever controls it on a chain decides the disputes there.
- **Staked DAO tokens don't vote** while they sit in the registry.
