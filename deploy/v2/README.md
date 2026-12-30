# Zenland v2 deploy tools

The scripts that deployed Zenland v2, check what is on chain, and run the testnet stacks. The contracts' rules are in
[docs/v2-spec.md](../../docs/v2-spec.md).

## What is deployed

Zenland v2 is live on Ethereum, Arbitrum and Base since 2026-12-30. Polygon follows with the same tools. Every chain has
its own complete stack, and the factory has the same address everywhere:
`0xF6b204a9C178e1B1f4F8CA474c4942b657AEFc3F`.

| Contract | Where | Owner |
|---|---|---|
| `EscrowFactoryV2` behind an `ERC1967Proxy` | every chain, one address | the DAO |
| `EscrowImplementationV2` (each escrow is a clone of it) | every chain, one address | none |
| `Erc6492Deployer` (deploys a smart wallet while its signature is checked) | every chain, one address | none |
| `FeeManagerV2` | every chain | the DAO, which is also the fee treasury |
| `AgentRegistryV2` | Ethereum only | the DAO |
| `FxGovernanceReceiver` | Polygon only | none; obeys only the DAO |

"The DAO" is the Zenland DAO's timelock on Ethereum. On Arbitrum and Base the owner is the timelock's alias, the address
those chains show when the timelock sends a message through their official bridge. On Polygon it is
`FxGovernanceReceiver`. The deployer keeps no role. How the DAO calls contracts on other chains:
[../governance/README.md](../governance/README.md).

Addresses, transaction hashes and start blocks: [`deploy/deployments/mainnet-v2`](../deployments/mainnet-v2). The
deployer's and the DAO's addresses are in `mainnet-launch.json`; tokens, owners and time limits per chain are in
`config.ts`.

The v1 factory on Ethereum, `0xBA2C6322Fd59E2703A28D82Db572950297600129`, is separate and is never upgraded.

## Check it yourself

You need Node 22.18 or newer (it runs the TypeScript files directly). Nothing here needs a key. From the repository root:

```
npm ci
npx hardhat build --build-profile production
node deploy/v2/check-chain.ts ethereum arbitrum base
npx hardhat build                                    # back to the test build
```

`check-chain.ts` compares the code on chain with this build and reads back the owners, treasury, tokens and fees, time
limits and registry parameters. Each line is `ok`, `FAIL`, or `pending` (waits for a DAO proposal). It uses public RPCs;
set `ETHEREUM_RPC_URL`, `ARBITRUM_RPC_URL` or `BASE_RPC_URL` to use your own.

The addresses of the escrow implementation and `Erc6492Deployer` depend on their exact bytes, and comments count through
the metadata hash. `node --test test/typescript/v2/LaunchAddresses.test.ts`, run on the production build, fails if an
edit moved them.

## How a chain is deployed

```
npx hardhat build --build-profile production
node deploy/v2/print-plan.ts <chain>                                       # read-only: the transactions to send
npx hardhat run --build-profile production deploy/v2/dry-run.ts            # the whole deploy on local forks of the 4 chains
node deploy/v2/send.ts <chain> --dry-run --rpc http://127.0.0.1:<port>     # the real command on an anvil fork, no key
DEPLOYER_KEY_FILE=<key file> node deploy/v2/send.ts <chain> [--max-gwei <n>]
node deploy/v2/verify-args.ts <chain>                                      # prints the `hardhat verify` commands
node deploy/v2/check-chain.ts <chain>
```

The key file is JSON, `{"privateKey": "0x…"}`; keep it outside the repository. `print-plan.ts` and `dry-run.ts` write to
`deploy/v2/out/` (not committed). `send.ts` prints the plan, asks you to type the chain's name, sends, records addresses
and hashes, and runs the check. If it stops half-way, run the same command again.

What the deployer sends on each chain, from nonce 0:

1. `Erc6492Deployer` and `EscrowImplementationV2` through [CreateX](https://github.com/pcaversaccio/createx). The salt
   holds the deployer's address and no chain id, so only the deployer can use it and the addresses match on every chain.
2. Polygon only: `FxGovernanceReceiver`.
3. `FeeManagerV2`, its tokens, then its ownership goes to the DAO.
4. The factory implementation. Ethereum only: `AgentRegistryV2`, owned by the DAO from its constructor.
5. Empty transactions up to nonce 10. **Nonce 10 creates the factory proxy** and initialises it in the same transaction.

After that the DAO sets the registry's minimum stake to $10 and may label version 2 as "2.0.0".

Rules the code enforces:

- **The proxy's address comes from the deployer's nonce.** On a new chain nothing but the proxy creation may use that
  nonce or a later one. If the deployer's nonce is already past it and there is no proxy, the tools refuse: the address
  is lost on that chain.
- **No transaction that would revert is sent.** Each one is simulated first, so a failed initialisation can't use up the
  proxy's nonce.
- **A stale plan sends nothing.** A transaction goes out only if the live nonce is the planned one.
- **No state file.** `state.ts` finds what already exists on the chain and `plan.ts` plans the rest.
- **Production build only.** `release.ts` refuses artifacts made with other compiler settings.
- **`--dry-run` works only with a node on this machine.**

`verify-args.ts` takes the constructor arguments from the transactions that created the contracts, not from the config.
`hardhat verify` needs `ETHERSCAN_API_KEY`.

## Files

| File | What it does |
|---|---|
| `config.ts`, `launch.ts`, `mainnet-launch.json` | what goes on each chain, who deploys, who owns |
| `mainnet-stand-ins.json` | addresses nobody has a key for, used by tests and forks |
| `release.ts`, `state.ts`, `plan.ts`, `execute.ts`, `check.ts` | load the build, read the chain, plan, send, check |
| `proposal.ts`, `govern.ts` | build a test DAO's upgrade proposal; propose, vote, queue, execute |
| `forkRun.ts` | runs a whole deploy on a local fork (used by `dry-run.ts` and the fork tests) |

`config.ts` also holds a retired v1 profile. `send.ts` refuses it; it is there because one testnet stack copies v1.

## Testnets

The testnet stacks run on Sepolia, Arbitrum Sepolia and Base Sepolia, with test keys and test tokens only. Every script
refuses mainnet chain ids for a test key.

| Stack | Owner | Records in `deploy/deployments/` |
|---|---|---|
| Admin stack (`testnet.ts`) | a test key on Sepolia, a test timelock's alias on the other two | `sepolia-v2.json`, `arbitrumSepolia-v2.json`, `baseSepolia-v2.json` |
| Main stack (`send.ts sepolia`, …) | test DAO 3 | `testnet-launch-3/` |
| Launch test (`launch-test.ts`) | a test DAO made with DAOLand | `testnet-launch-test/` |

`testnet-launch/` and `testnet-launch-2/` are earlier versions of the main stack, kept as records.

### Admin stack: `testnet.ts` and `rehearsal.ts`

A v2 stack whose admin is a test key, for tests that slash, freeze or change settings. It has its own test USDC and test
DAO token that anyone can mint.

```
node deploy/v2/testnet.ts plan sepolia
TESTNET_KEY_FILE=<key file> node deploy/v2/testnet.ts send sepolia [--rpc <anvil fork>]
node deploy/v2/testnet.ts check sepolia
```

`rehearsal.ts` sent one proposal from a timelock on Sepolia to the stacks on Arbitrum Sepolia and Base Sepolia through
their real bridges. The record is `sepolia-rehearsal.json`. `rehearsal.ts dry-run` repeats it on anvil forks.

### Main stack: `test-v1.ts`, `send.ts`

Sepolia has a copy of mainnet's v1 contracts (`test-v1.ts`), which the test DAO upgraded to v2. Arbitrum Sepolia and Base
Sepolia have a fresh v2. The factory has one address on all three.

```
node deploy/v2/test-v1.ts check
node deploy/v2/check-chain.ts sepolia arbitrumSepolia baseSepolia
```

The test DAO has upgraded that factory twice since (records `<chain>-testnet-upgrade-1.json` and `-2.json`). This stack
was built before a comment-only edit that moved the CreateX addresses, so with the current source `check-chain.ts`
reports differences on it.

### Launch test: `launch-test.ts`

Mainnet's launch done on the testnets with the same code: make a DAO with DAOLand, deploy the fresh stack, run the DAO's
first proposal through the bridges. The commands are in the file's header.

```
node deploy/v2/launch-test.ts dao check
node deploy/v2/check-chain.ts sepoliaLaunchTest arbitrumSepoliaLaunchTest baseSepoliaLaunchTest
```

### Test DAOs: `test-dao.ts`, `govern.ts`, `test-agents.ts`

`test-dao.ts` copies the first Zenland DAO from mainnet to Sepolia: clones of the same token, governor and timelock code,
with settings and balances read live. Three copies exist:

- Test DAO 1 has mainnet's holders, so no test key can vote in it.
- Test DAO 2 gives the largest holder's share to a test key, with mainnet's voting times.
- Test DAO 3 is the same with a 60-second delay, a 5-minute vote and a 60-second timelock. It owns the main stack.

```
node deploy/v2/test-dao.ts check [--dao 1|2|3]
node deploy/v2/govern.ts state --chain sepolia [--file <proposal json>]
TESTNET_VOTER_KEY_FILE=<key file> node deploy/v2/govern.ts <propose|vote> --chain sepolia [--file <proposal json>]
TESTNET_KEY_FILE=<key file> node deploy/v2/govern.ts <queue|execute> --chain sepolia [--file <proposal json>]
```

`govern.ts` sends a call only when the proposal is in the right state, and only if the governor hashes the file to the
same proposal id. It sends 1.5 × the gas estimate, because a Base deposit inside `execute` burns gas that the estimate
misses. `--dry-run --rpc <anvil fork>` needs no key.

`test-agents.ts` registers four test agents on Sepolia, and `fund-testnet.ts` sends test ETH between the test keys.

## Tests

```
npx hardhat test nodejs test/typescript/v2/*.test.ts          # no network
ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/DeployV2Fork.test.ts   # local forks
```
