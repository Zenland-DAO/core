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

| Area | How |
|---|---|
| Signatures: EIP-712 offers, smart wallets (ERC-1271, ERC-6492) and passkeys, replay across chains and versions | unit tests; a real Kernel 3.3 wallet on a Base fork |
| Addresses and front-running: predicted escrow addresses, one offer = one escrow, listing spam | fuzzed address tests, SDK tests |
| Money: fees, rounding, refunds, permits, USDT and USDC quirks | random deals against an independent money ledger (3 planted bugs, all caught); real USDC and USDT on forks of all 4 chains |
| Every escrow state and deadline, to the second | a model written from the spec, compared with the code over more than 200,000 random steps: no difference |
| Upgrades and storage: storage slots, rollback, bytecode rebuilt from a clean copy | an Ethereum fork of the v1 factory and its timelock |
| The agent registry: stakes, leaving, slashing, freezing | unit and fuzz tests |
| Governance on Arbitrum, Base and Polygon through their bridges | forks of all 4 chains with a real timelock and real bridge events |
| The SDK and zen.land: what the buyer sees is what the contract does; privacy of offer links | SDK tests against the contracts; a browser check of error monitoring and analytics |
| The open market: which listings show, reports, limits, texts that are wrong or too long | unit tests; SDK tests against the contracts on a local chain |
| Later changes: private offers saved on-chain for short links; a factory that is always made new, with a new fee manager | unit tests on a new stack and on a test proxy with the old storage; all earlier tests again |
| Every fix, read again in a separate pass | all review tests again after each round |

After these passes one more change went into the factory: a private order may carry its encrypted terms text, as private
offers already could. It only adds an event and moves no money. The session that wrote it checked it; it had no
separate pass.

About 160 review tests were written along the way. Every rule that guards money also has a test in this repository.

## The medium findings

Seven are fixed. Fixes in the SDK and the app ship with SDK 1.0 and the v2 version of zen.land.

1. **Huge signatures in listings** would have bloated every visitor's download. Signatures are now capped at 8 KB in the
   contract and the SDK.
2. **An agent could ask to leave, decide late and take its stake out** before the DAO could act. The deal page shows an
   agent who is leaving, has left or is frozen, and the spec says exactly what the 30-day wait covers.
3. **A failed governance message could run after a newer one** and undo it. The Polygon receiver refuses old retries;
   on Arbitrum every message must be checked after a proposal runs.
4. **Anyone could make an offer look withdrawn in the app.** The SDK now counts only the seller's own approval or
   withdrawal.
5. **Offer and deal links could reach error monitoring** with the amount, title and parties. Links are now taken out of
   the address bar first and cut from error reports.
6. **The payment page called a leaving or frozen agent "Registered".** It now warns and asks the buyer to confirm.
7. **A wrong text could hide a listing:** whoever had a seller's offer link before it was listed could publish a wrong
   text first. The SDK keeps only the text that matches the signed hash.

The eighth is a design limit, listed below: one agent address on every chain.

The 20 low findings were edge cases without a direct loss: limits on times the DAO can set, a few wrong messages in the
app, mistakes the proposal builder now refuses (such as giving the factory away on another chain), and differences
between the SDK and the contracts in judging a signature. Others concerned the open market and private offers: whoever
held a private offer's link could make it public on-chain, and now only the seller can.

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
