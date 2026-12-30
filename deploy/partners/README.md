# Partner program contracts: deploy tooling (docs/partners-spec.md §8)

`PartnerCodes` (Base and Base Sepolia only) and `PartnerPayouts` (one per chain), both through CreateX
`deployCreate2` with an **unprotected salt** (20 zero bytes ‖ `0x00` ‖ id; id 1 = PartnerCodes, id 2 = PartnerPayouts).
Anyone may send it and the address depends only on the bytes, so a front-run deploys the very same contract.

**Owner of PartnerPayouts = the v2 factory's owner on that chain**, read live and checked against the v2 profile
(`config.ts` `resolvePayoutsOwner`): the DAO timelock on Ethereum / Sepolia, its alias on Arbitrum and Base, the Fx
receiver on Polygon (its `ROOT_OWNER` must be the timelock). Mainnet values come from `deploy/v2/mainnet-launch.json`;
where the v2 factory doesn't exist (Polygon today), everything refuses.

## Commands (from `core/`)

```
npx hardhat build --build-profile production        # the bytes that get deployed; addresses follow them
node deploy/partners/deploy.ts plan  <chain>         # read-only: what is missing and where it will be
node deploy/partners/deploy.ts check <chain>         # read-only: code = this build, owner, cycle, PartnerCodes rules
DEPLOYER_KEY_FILE=<launch key's file> node deploy/partners/deploy.ts send <ethereum|arbitrum|base>   # asks for the chain's name
TESTNET_KEY_FILE=<test key's file> node deploy/partners/deploy.ts send <testnet> [--rpc <anvil fork>]
CHAINS=ethereum,arbitrum,base npx hardhat run --build-profile production deploy/partners/dry-run.ts   # forks
CHAINS=polygon npx hardhat run --build-profile production deploy/partners/dry-run.ts                  # deploys v2 on the fork first
CHAINS=sepolia,arbitrumSepolia,baseSepolia npx hardhat run --build-profile production deploy/partners/dry-run.ts
npx hardhat build                                     # back to the test build afterwards
```

Chains: `ethereum`, `arbitrum`, `base`, `polygon`, `sepolia`, `arbitrumSepolia`, `baseSepolia`.

- **Who may send:** on Ethereum, Arbitrum and Base only the v2 launch key `0xfAD4…4e52`; on Polygon nobody, because
  that key's next nonces there still place the factory at its address of the other chains; on the testnets any key but
  the launch key. The v1 deployer `0x2deed2…` is refused everywhere. Tested in `DeployPartners.test.ts`.
- Before each transaction: chain id, no code at the address yet, and an `eth_call` returning exactly the planned
  address. A send on a real chain writes `<chain>-partners.json` next to that chain's v2 record: `deploy/deployments/mainnet-v2/`
  or `testnet-launch-3/`. A send cut half-way: run the same command again.
- The dry run uses the live v2 stack of each fork (Polygon: v2's own dry run deploys it on the fork first), sends from
  the launch key with its real balance (Polygon and testnets: a throwaway key), runs `check`, and one month on the real
  tokens: the owner sends each token from the treasury and sets a root made by `tree.ts`; a stranger claims for two
  accounts; a second claim is refused. Report: `deploy/partners/out/dry-run.md` (not committed).
- **Verify the source** with `npx hardhat verify` (production profile). `PartnerPayouts`' constructor argument is its
  owner on that chain.

## The monthly cycle (spec §5, §7)

Read-only: never sends, holds no key. The proposal it writes is submitted and voted by hand.

```
node deploy/partners/cycle.ts pin   <YYYY-MM> [--from <settings.json>]   # first cycle: --from; later: copies the previous input
node deploy/partners/cycle.ts run   <YYYY-MM> [--clicks <file>]          # report.json/.md, tree-<chain>.json, proposal(-input).json
node deploy/partners/cycle.ts check <YYYY-MM> [--only]                   # recounts from the first cycle and compares the JSON files
node deploy/partners/cycle.ts reject <YYYY-MM> --reason <text> --governor <address> [--not-submitted]   # voted down: out of the history
#   --dir <cycles folder> (default deploy/partners/cycles), --rpc <chain>=<url> (default: deploy/v2/config.ts RPCs)
```

Each month, after 00:00 UTC on the 1st: `pin` → edit `drop` / `reinstate` in the new input if the DAO decided any →
`run` → read `report.md` and its warnings → commit the folder → submit `proposal.json`'s governor call. Never edit a
committed input or report: `check` would fail, and the next cycle's numbers start from them.

- **If the DAO votes a cycle's proposal down:** `reject <YYYY-MM> --reason "<why, from the vote>" --governor <the
  DAO's Governor>` (refused unless every proposal carrying the cycle's calls is Defeated, Canceled or Expired there;
  `--not-submitted` if it never went to a vote; refused too if a later cycle exists or any chain's PartnerPayouts already has that
  cycle) → commit the renamed
  `<YYYY-MM>-rejected/` folder → `pin` again: the same month with a changed `drop` list, or wait for the next month.
  Either builds on the last executed cycle, and the rejected month's deals are counted again (spec §5.4). `pin`
  warns when the previous cycle's root hasn't arrived on a chain where that cycle set one: if that vote then fails, delete the new
  (uncommitted) folder, `reject` the previous one, and pin again.
- **First mainnet cycle: `2027-02`.** Fees wait 30 days, so fees since the program's start first count on 1 February
  2027: `pin 2027-02 --from deploy/partners/cycle-settings.mainnet.json`. Its `programStart` is PartnerCodes' deploy time.
- `cycle-settings.testnet.json` is for rehearsals: the testnet addresses and start blocks, trees served by the test
  site, and a $0.20 minimum so a single test-sized deal releases (each $0.50 fee shares $0.25; mainnet: 20 whole tokens).
- **Testnet rehearsal timing** (refused on mainnet): `pin <YYYY-MM> --test-cutoff <ISO time, Z> --test-hold
  <seconds>` counts to an earlier cut-off with a shorter hold (spec §5.2 "Testnets only"). Same code paths otherwise.
- **Sending a cycle's proposal (testnets):** `node deploy/partners/govern-file.ts <YYYY-MM> --governor <address> --dir
  <cycles folder>` writes `deploy/v2/govern.ts`'s file (id checked by the governor's `hashProposal`) to `out/`; then
  `govern.ts propose|vote --chain sepolia --file <it>` from the voting key, `queue|execute` from the test key.
- **RPCs that worked in the testnet rehearsal:** Sepolia `rpc.sepolia.ethpandaops.io` (publicnode prunes old logs); Base Sepolia publicnode (not
  `sepolia.base.org`: 200-block log limit); Arbitrum Sepolia `arbitrum-sepolia.gateway.tenderly.co` (`check` needs
  the pinned block's state; publicnode and sometimes the official RPC have pruned it). Escrow events are read by
  address, 200 escrows per request (publicnode refuses address-less log reads); pinning searches from the start block.
- `--clicks`: `{ "<code>": clicks }` for the month from site analytics; only `report.md` shows it.
- The decoder (`decode.ts`, `suffix.ts`) is a copy of the SDK's: change both together (spec §7).

## Files

| File | What |
|---|---|
| `config.ts` | salts, CreateX addresses, PartnerCodes' chains, forbidden senders, the owner rule |
| `plan.ts` | production artifacts, addresses, the CreateX transactions for what is missing |
| `execute.ts` | sends a plan with the checks above |
| `check.ts` | read-back |
| `deploy.ts` | the command |
| `dry-run.ts` | forks |
| `tree.ts` | the payout tree (spec §6.2) the monthly script writes and zen.land reads |
| `cycle.ts` | the monthly command: pin, run, check, reject |
| `cycle-input.ts` | the cycle input's rules (spec §5.2) |
| `cycle-read.ts` | every chain read of a cycle (deals, codes, PartnerPayouts state, pinning) |
| `cycle-count.ts` | the money rules, pure (spec §4, §5.3–§5.5) |
| `cycle-run.ts` | one cycle end to end, report.md, the proposal input, write / compare |
| `abis.ts`, `decode.ts`, `suffix.ts` | what the script reads, and which code a deal carries (spec §3.2; copy of the SDK's) |
| `cycle-settings.mainnet.json`, `cycle-settings.testnet.json` | the first cycle's settings |

Tests: `test/solidity/PartnerPayouts.t.sol` (spec §6.1), `test/typescript/partners/PartnerPayouts.test.ts` (trees from
`tree.ts` verify on-chain), `test/typescript/partners/DeployPartners.test.ts` (this folder, no network), `PartnerDecode.test.ts` (the decoder, the
SDK's cases), `PartnerCycleCount.test.ts` (the money rules, no network), `PartnerCycle.test.ts` (two local chains, two
cycles, claims, `check`).

**Addresses move with the bytes** (metadata included): any edit to either contract, even a comment, gives new
addresses. The deployed contracts keep theirs, so don't edit the two contracts or their interfaces.
