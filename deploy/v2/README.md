# v2 deploy tooling

**Live since 2026-12-30** on Ethereum, Arbitrum and Base; records in
[`deploy/deployments/mainnet-v2`](../deployments/mainnet-v2). Polygon follows with the same tool. Every chain got a
fresh stack at one factory address, from a deploy key used for nothing else, owned by the Zenland DAO on Ethereum. The
v1 factory `0xba2c…0129` is never upgraded: its profile (`V1_MAINNET`, `V1_CHAINS` in `config.ts`) is a retired record
that `send.ts` refuses, and `proposal.ts` builds only the testnet stacks' vote.

`mainnet-launch.json` holds the deployer and the DAO's addresses. `mainnet-stand-ins.json` holds keyless addresses for
tests and rehearsals. **CreateX addresses depend on the deployer**, so another key gives other addresses. Labels such as
T2, Z19, F3 or W35 in this folder name the project's internal steps and decisions; the text next to them says what they mean.

## Commands (from `core/`)

```
npx hardhat build --build-profile production           # the bytes that get deployed (tests use another profile)
node --test test/typescript/v2/LaunchAddresses.test.ts   # escrow v2 and the 6492 helper kept their mainnet addresses
node deploy/v2/print-plan.ts [chain ...]                # live state → the deployer's transactions (read-only)
node deploy/v2/check-chain.ts [chain ...]               # reads every deployed value back (read-only)
npx hardhat run --build-profile production deploy/v2/dry-run.ts   # all of it on forks of the 4 chains
npx hardhat build                                       # back to the test build afterwards
```

`print-plan` and `dry-run` write the full transactions (with calldata) to `deploy/v2/out/` (not committed), and
`dry-run` writes `deploy/v2/out/dry-run.md`, the list the owner signs. Tests: `test/typescript/v2/DeployV2.test.ts`
(planner, executor guards, config) and `ZENLAND_FORK=1 npx hardhat test nodejs test/typescript/v2/DeployV2Fork.test.ts`.

## What gets deployed (fresh mainnet stack, Z19; proxy nonce `MAINNET_PROXY_NONCE` = 10 on every chain)

| Chain | The new deployer sends (nonce 0 → 10) | Then the new DAO |
|---|---|---|
| Ethereum | CreateX: `Erc6492Deployer`, `EscrowImplementationV2`; `FeeManagerV2(deployer, timelock)`, USDC + USDT, `transferOwnership(timelock)`; factory implementation; `AgentRegistryV2(timelock, DAO token, that FeeManagerV2)`; 2 empty transactions; **nonce 10:** `ERC1967Proxy(impl, initializeFresh(FeeManagerV2, timelock, escrowV2, 1 h))` | `setMinStablecoinStake($10)` on the registry (REGISTRY_V2_LAUNCH), optional `setImplementationSemver(2, "2.0.0")` |
| Arbitrum, Base | CreateX ×2; `FeeManagerV2(deployer, alias)`, tokens, `transferOwnership(alias)`; factory implementation; empty transactions; **nonce 10:** the proxy, `initializeFresh(…, alias, …, 7 days)` | optional semver, through the bridge |
| Polygon | as above, with `FxGovernanceReceiver(FxChild, timelock)` first: owner and treasury of the FeeManagerV2 and owner of the factory | optional semver, through FxRoot |

Fee treasury = the owner on each chain (MULTICHAIN §2.1). Dry run 2026-12-19 (stand-ins, gas of that day): Ethereum
9.6 M gas, Arbitrum 7.0 M, Base 6.8 M, Polygon 7.6 M; every check ok (45 / 35 / 32 / 38).

The tables below the testnet sections describe the older paths: the v1 deployer's plan (nonce 33, `0xba2c…0129` on
the new chains, Ethereum by upgrade) is retired; the testnet stacks (T2–T2c) were made with it and keep it.

Per-chain values (tokens, owners, seller accept time): `config.ts`. Same addresses everywhere: CreateX salt =
deployer ‖ `0x00` ‖ id (1 = Erc6492Deployer, 2 = escrow v2), so only the deployer can use it and no chain id goes in.

## Rules the code enforces

- **Nonce 33 is the factory address.** On a new chain the executor sends nothing at nonce ≥ 33 except the proxy
  creation, and the planner refuses a chain whose deployer nonce is past 33 without the proxy (address lost: spec §10
  fallback). Until then the deployer key sends nothing else on Arbitrum, Base or Polygon (W10).
- **No transaction that would revert is sent** (`eth_call` first), so a bad `initializeFresh` can't burn nonce 33;
  the proxy is created and initialised in one transaction (no uninitialised-proxy window).
- **Stale plans don't send:** each transaction goes only if the live nonce equals its planned nonce.
- **Resumable without a state file:** `state.ts` finds what exists (CreateX addresses; the deployer's CREATE
  addresses, recognised by this build's runtime code and their constructor values), and `plan.ts` plans the rest.
- **Production bytes only** for real chains: `loadRelease()` refuses artifacts not built with the production profile.
- `check.ts` compares code with this build (immutables masked) and reads owners, treasury, token configs, factory
  settings, the receiver's FxChild/root owner and Ethereum's registry values back.

## Testnets (`testnet.ts`, v2-plan step 8)

A fresh v2 stack on a testnet, sent by a test-only key (never the deployer above, never a mainnet chain id):

```
node deploy/v2/testnet.ts plan  sepolia                                   # read-only
TESTNET_KEY_FILE=<key json outside the repo> node deploy/v2/testnet.ts send sepolia [--rpc <anvil fork url>]
node deploy/v2/testnet.ts check sepolia                                   # read-only, 40 checks
```

Same production bytes; Erc6492Deployer and escrow v2 through CreateX with the test key's salt (one address on every
testnet); test USDC (`tUSDC`) and test DAO token (`tZEN`) anyone can `mint`, Circle's Sepolia USDC also whitelisted; the
test key owns everything (no DAO on testnets). Addresses: `deploy/deployments/sepolia-v2.json`. Live flows against it:
`sdk/test/v2/testnet.live.test.ts`. Sepolia's gas schedule charges far more for creating contracts than mainnet's
(the factory implementation: 30 M gas there, 4.3 M on Ethereum on 2026-12-16); its gas price makes it ≈ 0.0007 ETH
for the whole stack. Dry-run on an anvil fork first (`anvil --fork-url <sepolia rpc>`, give the key ETH with
`anvil_setBalance`: the fork's gas price is ~1 gwei).

### Cross-chain rehearsal (`rehearsal.ts`, v2-plan step 8, spec §15)

One proposal built by `deploy/governance/crossChain.ts` (`"network": "sepolia"`), executed by a timelock on Sepolia,
run on Arbitrum Sepolia (retryable ticket) and Base Sepolia (deposit) from the timelock's L2 alias, which owns the L2
stacks as the DAO's alias will own Arbitrum's and Base's:

```
TESTNET_KEY_FILE=<key> node deploy/v2/rehearsal.ts dry-run --sepolia <anvil> --arbitrum <anvil> --base <anvil>
TESTNET_KEY_FILE=<key> node deploy/v2/rehearsal.ts timelock              # Sepolia: DAOTimelock behind a proxy, 60 s
TESTNET_KEY_FILE=<key> node deploy/v2/testnet.ts send arbitrumSepolia     # stacks owned by the timelock's alias
TESTNET_KEY_FILE=<key> node deploy/v2/testnet.ts send baseSepolia
TESTNET_KEY_FILE=<key> node deploy/v2/rehearsal.ts propose               # preflight on both L2s, schedule, execute
node deploy/v2/rehearsal.ts watch                                         # waits for both L2s, records the L2 txs
```

L2 stacks: same CreateX addresses as Sepolia, FeeManager treasury = alias, seller accept time 7 days, no registry;
tUSDC is whitelisted and the semver label set only by the proposal. `propose` simulates every L2 call from the alias
first (and checks the test key and the unaliased timelock are refused), because a failed Base deposit can't be
replayed. Addresses and transaction hashes: `deploy/deployments/sepolia-rehearsal.json`,
`arbitrumSepolia-v2.json`, `baseSepolia-v2.json`.

### Test Zenland DAO (`test-dao.ts`, testnet launch steps T1, T1b, T1c)

A copy of mainnet's Zenland DAO on Sepolia, for rehearsing the real votes before mainnet: EIP-1167 clones of the
same token, governor and timelock implementations mainnet's clones use (same addresses and code on Sepolia, checked
before sending), each made and initialised in one CreateX `deployCreateClone` transaction. Every setting and the
listed holders' balances are read live from mainnet; the test key keeps only the rest (test ZEN for test agents) and
renounces the timelock admin last. Mainnet today has no veto and a 1 % quorum, so the copy has neither; a vote adds them.

Three copies exist (`--dao 1|2|3`, default 3). **Test DAO 1** (T1) gave mainnet's largest share (10 M) to the
same address as on mainnet, so no test key can vote with it; it stays as it is. **Test DAO 2** (T1b, Z17) gives that
share to `TEST_VOTER` (`config.ts`), a test key, so tests can propose and vote; it stays as it is too.
**Test DAO 3** (T1c, Z18) is test DAO 2 with the fast timing profile `FAST_TIMINGS` (60 s voting delay, 300 s vote,
60 s timelock), so a vote takes minutes; `check` compares those three with the profile and the rest with mainnet. It is
the one `TESTNET` uses, and the only one `send` writes to.

```
node deploy/v2/test-dao.ts plan                                           # read-only
TESTNET_KEY_FILE=<key> node deploy/v2/test-dao.ts send [--rpc <anvil fork of Sepolia>]   # resumable, test DAO 3 only
node deploy/v2/test-dao.ts check [--dao 1|2]                              # read-only, 38 (DAO 1: 37) checks
TESTNET_KEY_FILE=<key> node deploy/v2/fund-testnet.ts <chain> <voter or testnet deploy key> <eth>   # ≤ 0.02 per call
```

Addresses and transaction hashes: `deploy/deployments/sepolia-test-dao-3.json` (test DAO 1: `sepolia-test-dao.json`,
2: `sepolia-test-dao-2.json`).

### Test agents (`test-agents.ts`, v2-plan T3b, Z18)

Four test agents on test DAO 3's Sepolia stack, so new.zen.land's agent picker and zen.land/agents have someone to
show: A, B and C on `AgentRegistryV2` (A and B at the registry's live minimum, C at 10× the USD and 5× the tZEN
minimum; fees differ), D on the v1 registry copy only, for the "move my stake" page. Their keys are test keys, outside every repo. The test key pays: test ETH for gas, tZEN from its test DAO 3 reserve, and Circle's
Sepolia USDC, which it buys with test ETH on Sepolia's Uniswap v3 WETH/USDC pool (no faucet works without a browser).
Sepolia only, only these four keys, caps on every amount (`CAPS`); resumable.

```
node deploy/v2/test-agents.ts plan                                        # read-only
TESTNET_KEY_FILE=<test key> TEST_AGENTS_KEY_FILE=<agent keys> node deploy/v2/test-agents.ts send [--rpc <anvil fork of Sepolia>]
node deploy/v2/test-agents.ts check                                       # read-only, 39 checks
```

Each agent's gas money follows the RPC's fee (an anvil fork's 1 gwei tip makes a dry run send more), capped.
Transaction hashes: `deploy/deployments/testnet-launch-3/sepolia-test-agents.json`.

### Testnet launch (`test-v1.ts` + the launch commands, v2-plan T2, T2b, T2c, decisions Z16–Z18)

The mainnet launch rehearsed on Sepolia, Arbitrum Sepolia and Base Sepolia, with the **same code paths**: `config.ts`
has a second `Profile` (`TESTNET`: a testnet-only deploy key, the test DAO of `test-dao.ts`) and `TESTNET_CHAINS`;
`plan.ts`, `state.ts`, `check.ts`, `send.ts` and `check-chain.ts` take deployer, proxy, timelock and Ethereum's kept
contracts from `chain.profile`, and `loadRelease({ deployer })` gives that deployer's CreateX addresses (a plan or
check refuses a release made for another deployer).

```
node deploy/v2/test-v1.ts plan                                            # read-only
DEPLOYER_KEY_FILE=<testnet key> node deploy/v2/test-v1.ts send [--rpc <anvil fork of Sepolia>]
node deploy/v2/send.ts sepolia --dry-run --rpc <anvil fork>               # then for real, as on mainnet:
DEPLOYER_KEY_FILE=<testnet key> node deploy/v2/send.ts sepolia            # Ethereum's 4 transactions
DEPLOYER_KEY_FILE=<testnet key> node deploy/v2/send.ts arbitrumSepolia    # nonce 33 = the proxy
DEPLOYER_KEY_FILE=<testnet key> node deploy/v2/send.ts baseSepolia
node deploy/v2/test-v1.ts check && node deploy/v2/check-chain.ts sepolia arbitrumSepolia baseSepolia
```

`test-v1.ts` copies mainnet's v1 stack onto Sepolia: **mainnet's creation bytes** (from its creating transactions,
constructor arguments swapped), **mainnet's nonces** (fillers 0–28, FeeManager 29 … proxy 33), mainnet's live settings
(seller accept 1 h, registry minimum $10, fee config), then ownership to the test timelock. So the factory proxy is the
key's nonce 33 on all three testnets, and Sepolia's v2 upgrade is the test DAO's vote, as on mainnet (step T3: the
plan's `daoActions` for Sepolia are mainnet's step-9 calls). Records: `deploy/deployments/testnet-launch-3/` (test DAO 3,
deploy key `TESTNET_DEPLOYER`); the earlier launches' (test DAO 1 `TESTNET_1`, test DAO 2 `TESTNET_2`) stay in
`testnet-launch/` and `testnet-launch-2/`.

### The test DAO's v2 vote (`proposal.ts` / `govern.ts --chain sepolia`, v2-plan T3)

Step 9's proposal and its governor calls, pointed at the test DAO by `chain.profile` (`governor`, `timelock`,
`proposer`). On the testnet the proposal also carries the version-2 label on Arbitrum Sepolia and Base Sepolia
(`l2LabelActions`: each L2 stack must be deployed and owned by the alias, and each call is simulated from the alias on
its L2 first), so the cross-chain path is voted by the same DAO. Mainnet's proposal stays Ethereum-only.
`Profile.proposer` proposes and votes: mainnet = the deployer, testnet = `TEST_VOTER` (test DAO 2's and 3's voting key, Z17);
queue and execute on the testnet are sent from the test key.

```
node deploy/v2/proposal.ts --zip 3 --chain sepolia             # read-only → out/step9-proposal.sepolia.{json,md}
node deploy/v2/govern.ts state --chain sepolia                 # read-only
TESTNET_VOTER_KEY_FILE=<voter key> node deploy/v2/govern.ts propose --chain sepolia   # then: vote (after 3 h)
TESTNET_KEY_FILE=<test key> node deploy/v2/govern.ts queue --chain sepolia     # then: execute
```

Rehearsal on an anvil fork of Sepolia (`anvil --fork-url <sepolia rpc> --port 8645`): `proposal.ts … --rpc <anvil>`,
then `govern.ts propose|vote|queue|execute --chain sepolia --dry-run --rpc <anvil>` (impersonates), moving time with
`cast rpc evm_increaseTime` between them (test DAO 3: 60 s, 300 s, 60 s), then `SEPOLIA_RPC_URL=<anvil> node
deploy/v2/check-chain.ts sepolia` → 0 pending. **`govern.ts` sends gas = estimate × 1.5:** a Base deposit inside
`execute` burns gas for the L2 gas it buys, and the plain estimate ran out of gas there on the fork (a failed execute
only reverts; the proposal stays queued).

### F3: the Z19 launch rehearsed on the testnets (`f3.ts`, v2-plan F3, owner OK 2026-12-22)

The launch runbook's L2–L7 on Sepolia, Arbitrum Sepolia and Base Sepolia with the very code mainnet will run: a test
DAO made with **DAOLand's toolkit factory** on Sepolia (`0xb07D…6786`, dao-hub R5) by a creator key that plays the
owner, then `send.ts` from a new deploy key with the `F3` profile (`config.ts`: `mainnetProfile`'s rules, chains
`sepoliaF3`, `arbitrumSepoliaF3`, `baseSepoliaF3`; Sepolia plays Ethereum with the registry and the 1 h accept time),
then the DAO's first proposal (registry $10 + semver labels) through the Sepolia bridges. Launch values in
`testnet-f3-launch.json` (same shape as `mainnet-launch.json`), records in `deploy/deployments/testnet-f3/`. The T2c
stack (`TESTNET`) and new.zen.land are not touched. Test keys, never in a repo: the deployer
`0x6849…44D7` and the DAO's creator `0xB43D…Fb7e` (1 %, threshold, quorum).

```
node deploy/v2/f3.ts dao plan                                                     # read-only
F3_CREATOR_KEY_FILE=<creator key> node deploy/v2/f3.ts dao send [--dry-run --rpc <anvil fork of Sepolia>]   # L2
node deploy/v2/f3.ts dao check && node deploy/v2/f3.ts dao fill                   # L2's read-back (25 checks), launch file
node deploy/v2/send.ts <sepoliaF3|arbitrumSepoliaF3|baseSepoliaF3> --dry-run --rpc <anvil fork>             # L3
DEPLOYER_KEY_FILE=<f3 deploy key> node deploy/v2/send.ts <chain>                  # L4, L6
node deploy/v2/verify-args.ts <chain>                                             # L5 (networks sepoliaVerify, …)
node deploy/v2/f3.ts proposal --zip 1 [--rpc-<chain> <anvil> …]                   # L7 → out/f3-proposal.sepolia.json
TESTNET_VOTER_KEY_FILE=<creator key> node deploy/v2/govern.ts <propose|vote> --chain sepoliaF3 --file deploy/v2/out/f3-proposal.sepolia.json
TESTNET_KEY_FILE=<test key> node deploy/v2/govern.ts <queue|execute> --chain sepoliaF3 --file deploy/v2/out/f3-proposal.sepolia.json
node deploy/v2/check-chain.ts sepoliaF3 arbitrumSepoliaF3 baseSepoliaF3           # 0 pending once both bridges delivered
```

Tests: `test/typescript/v2/F3Rehearsal.test.ts` (profile, L2 read-back refusals, launch file, L7 input); the SDK's
fill-in on these records: `sdk` `test/v2/fillF3.test.ts`.

### T7b: the testnet factory takes the fresh-only build (`t7b.ts`, v2-plan T7b, spec D22, D23)

Test DAO 3 upgrades `0x5823…87Fb` on Sepolia, Arbitrum Sepolia and Base Sepolia in one vote: `upgradeToAndCall(impl,
0x)` on each (the proxies already hold escrow version 2; no initializer runs). The implementations come from the
testnet deploy key (`TESTNET_DEPLOYER`), one per chain at its next nonce.

```
node deploy/v2/t7b.ts plan                                                          # read-only
DEPLOYER_KEY_FILE=<testnet deploy key 3> node deploy/v2/t7b.ts impl <chain>         # resumable; checks code + SIG_DEPLOYER
node deploy/v2/t7b.ts proposal --zip 4                                              # read-only → out/t7b-proposal.sepolia.{json,md}
TESTNET_VOTER_KEY_FILE=<voter> node deploy/v2/govern.ts propose --chain sepolia --file deploy/v2/out/t7b-proposal.sepolia.json   # then vote
TESTNET_KEY_FILE=<test key> node deploy/v2/govern.ts queue --chain sepolia --file deploy/v2/out/t7b-proposal.sepolia.json        # then execute
node deploy/v2/check-chain.ts sepolia arbitrumSepolia baseSepolia                   # L2s once the bridges deliver
```

`proposal` refuses unless all three implementations exist, each owner is the timelock (Sepolia) or its alias (L2s),
no chain runs this build yet, and every upgrade succeeds simulated from its owner. Fork rehearsal: `impl <chain>
--dry-run --rpc <anvil>`, `proposal --zip 4 --rpc-sepolia <anvil> --rpc-arbitrumSepolia <anvil> --rpc-baseSepolia
<anvil>`, `govern.ts … --dry-run --rpc <anvil>`; and `TestnetUpgradeFork.test.ts`. **Sepolia's publicnode keeps only
about 2 days of logs (2026-12-21):** run that fork test with `SEPOLIA_RPC_URL=https://sepolia.gateway.tenderly.co`.

### S3d: the testnet factory takes spec D24 (`t7b.ts --step s3d`, v2-plan S3d)

A private order may carry its locked terms text (D24). Same commands as T7b with `--step s3d` after each `t7b.ts`
command and `--file deploy/v2/out/s3d-proposal.sepolia.json` for `govern.ts` (records `<chain>-s3d.json`). **Build and
run it from branch `v2-testnet`**: the testnet stack (test DAO 3) was deployed before `v2`'s comment edits (C1), which
moved the CreateX addresses of escrow v2 and the 6492 helper; `v2-testnet` keeps that source and takes only `v2`'s
`EscrowFactoryV2.sol`, so the new implementation keeps the live `SIG_DEPLOYER` and `check-chain` passes. A later
testnet factory change does the same: copy `v2`'s factory source into `v2-testnet`, add a `STEPS` entry in `t7b.ts`.

## The launch (`send.ts`, `verify-args.ts`, v2-plan step 12)

One chain at a time, with the owner's OK. The deployer's key lives in a JSON file outside every repo (`{"privateKey": "0x…"}`, `chmod 600`):

```
node deploy/v2/send.ts <chain> --dry-run --rpc http://127.0.0.1:<port>     # anvil fork of that chain first, no key
DEPLOYER_KEY_FILE=<key file> node deploy/v2/send.ts <chain> [--max-gwei <n>]
node deploy/v2/verify-args.ts <chain>                                       # prints the `hardhat verify` lines
```

`send.ts` re-plans from live state, prints the plan, balance and gas price, asks to type the chain's name, sends with
`execute.ts`'s guards (which also refuse a deployer with code: an EIP-7702 delegation could spend nonce 33), writes
`deploy/deployments/<chain>-v2.json` (addresses, hashes, the SDK's start blocks) and runs the check. Stopped half-way?
Run the same command again. It refuses a key that isn't the deployer's, a node on the wrong chain, and in `--dry-run`
any node that isn't a local anvil. `verify-args.ts` takes the constructor arguments from the creating transactions.

## Notes

- Bytes change whenever a contract source changes (comments too, through the metadata hash), and so does escrow v2's
  address. Re-run the dry run on the final, audited build and give that address to NYKNYC. OpenZeppelin is pinned to
  exactly 5.4.0 (audit AU5-N1): 5.6 drops `ReentrancyGuardUpgradeable`.
- Fork gas costs leave out the L1 data fee of Arbitrum and Base: treat them as a floor.
