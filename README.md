# Zenland Core Contracts

Smart contracts for Zenland, a non-custodial escrow protocol governed by the Zenland DAO.

A buyer's money sits in its own escrow contract until the buyer releases it, the seller claims it after the protection
period, the parties agree a split, or the agent they named resolves a dispute. Nobody else can move it: not the DAO,
not an upgrade of the factory. No backend is needed for any of this; apps read the state from on-chain events.

## What is in this repository

The repository holds two generations of the protocol. **v2** is what new deals use. **v1** is the code of the
contracts already live on Ethereum, kept as the public record: deals made before v2 keep running on them.

### v2: offers, orders, several chains

| Contract | What it does |
|---|---|
| [`EscrowFactoryV2`](contracts/core/EscrowFactoryV2.sol) | Creates and funds escrows. A seller **offer** is signed off-chain (or approved on-chain) and paid by the buyer; a buyer **order** is funded first and accepted by a named seller, or open to any seller. Upgradeable (UUPS), owned by the DAO. |
| [`EscrowImplementationV2`](contracts/escrow/EscrowImplementationV2.sol) | One deal: its state machine, disputes, splits and payouts. Every escrow is an EIP-1167 clone of it at a CREATE2 address known before it exists. |
| [`FeeManagerV2`](contracts/core/FeeManagerV2.sol) | Token whitelist, minimum amounts and the protocol fee. v1's `FeeManager` with renouncing ownership disabled. |
| [`AgentRegistryV2`](contracts/core/AgentRegistryV2.sol) | Ethereum only. Agents stake a stablecoin and the DAO token; the DAO can slash or freeze a stake until it is withdrawn. No escrow calls it: any address can be named as agent, and apps show whether it is a registered one. |
| [`Erc6492Deployer`](contracts/utils/Erc6492Deployer.sol) | A stateless helper that deploys a smart wallet when its owner signs before the wallet exists (ERC-6492), so the factory never calls an address a user supplied. |
| [`FxGovernanceReceiver`](contracts/governance/FxGovernanceReceiver.sol) | Polygon only (planned, not deployed yet). Runs the calls the DAO's timelock on Ethereum sends through Polygon's FxPortal. |

Shared building blocks: [`contracts/libraries`](contracts/libraries) (types, errors and events, v1 and v2) and
[`contracts/interfaces`](contracts/interfaces).

**Chains:** Ethereum, Arbitrum and Base. Polygon is planned and not deployed yet. The factory has the same address on every chain. Tokens: USDC
everywhere; USDT on Ethereum, Arbitrum (USD₮0) and Polygon (USDT0).

**Governance:** the DAO's timelock on Ethereum owns the factory, the fee manager and the agent registry. On Arbitrum
and Base the owner is the timelock's bridge alias; on Polygon it will be `FxGovernanceReceiver`. There is no other admin
key.

### The partner program

A partner registers a short code and shares `zen.land/@<code>`. When a buyer who came through that link pays a deal, half
of the protocol fee goes to the partner: counted once a month from public chain data, voted by the DAO, then claimed.
The escrow contracts know nothing about it.

| Contract | What it does |
|---|---|
| [`PartnerCodes`](contracts/partners/PartnerCodes.sol) | Base only. Anyone registers one code, for good, and sets its payout address. No owner, holds no money. |
| [`PartnerPayouts`](contracts/partners/PartnerPayouts.sol) | One per chain, owned by the DAO, which funds it and sets a Merkle root each month; partners claim what they are owed. |

### v1: the contracts live on Ethereum since February 2026

| Contract | What it does |
|---|---|
| [`EscrowFactory`](contracts/core/EscrowFactory.sol) | The v1 factory (proxy `0xba2c…0129`). It keeps serving v1 deals; v2 doesn't upgrade it. |
| [`EscrowImplementation`](contracts/escrow/EscrowImplementation.sol) | A v1 deal. |
| [`FeeManager`](contracts/core/FeeManager.sol) | The v1 fee manager; also the base of `FeeManagerV2`. |
| [`AgentRegistry`](contracts/core/AgentRegistry.sol) | The v1 agent registry, where v1 agents withdraw their stakes. |
| [`contracts/dao`](contracts/dao) | The DAO contracts the v1 protocol was launched with (`DAOToken`, `DAOGovernor`, `DAOTimelock`, `DAOFactory`). |

These files stay byte-identical to what is deployed and verified on Etherscan.

### Other folders

| Folder | What |
|---|---|
| [`docs/v2-spec.md`](docs/v2-spec.md) | The v2 specification: every rule, with the reasoning behind it. |
| [`docs/v2-spec/selectors.json`](docs/v2-spec/selectors.json) | v2's external function selectors. They are frozen: wallets and integrations rely on them. |
| [`docs/v2-security-review.md`](docs/v2-security-review.md) | Summary of the v2 security review. |
| [`deploy/v2`](deploy/v2) | v2 deploy tooling: plans, dry runs on forks, read-back checks, governance proposals across chains. See its [README](deploy/v2/README.md). |
| [`docs/partners-spec.md`](docs/partners-spec.md) | The partner program: codes, what counts, the monthly count and payouts. |
| [`deploy/partners`](deploy/partners) | Its deploy tooling and the monthly script anyone can re-run. See its [README](deploy/partners/README.md). |
| [`deploy/governance`](deploy/governance) | Builds a DAO proposal that acts on several chains at once. |
| [`deploy/deployments`](deploy/deployments) | Records of every deployment, mainnet and testnet. |
| [`deploy/scripts`](deploy/scripts), [`deploy/helpers`](deploy/helpers), [`deploy/config`](deploy/config) | The original v1 deploy script; the v1 tests reuse its helpers. |
| [`test/solidity`](test/solidity) | Foundry-style Solidity tests (unit, fuzz, and a smart-wallet test on a Base fork). |
| [`test/typescript`](test/typescript) | TypeScript tests: v1 in `core`, `dao`, `escrow`, `scenarios`; v2 and the deploy tooling in `v2`; the partner program in `partners`. |
| `contracts/mocks`, `contracts/test` | Test-only contracts. `contracts/test/TestImports.sol` also makes the compiler build the proxy contract the deploy uses. |

## Deployments

All contracts are verified on the chain's block explorer.

### v2

Mainnet, since 2026-12-30. The same address on Ethereum, Arbitrum and Base unless a row says otherwise:

| Contract | Address |
|---|---|
| EscrowFactoryV2 (proxy) | [`0xF6b204a9C178e1B1f4F8CA474c4942b657AEFc3F`](https://etherscan.io/address/0xF6b204a9C178e1B1f4F8CA474c4942b657AEFc3F) |
| EscrowFactoryV2 (implementation), Ethereum and Arbitrum | [`0xa45102289251D20131D63b0cf9A567591ABdb354`](https://etherscan.io/address/0xa45102289251D20131D63b0cf9A567591ABdb354) |
| EscrowFactoryV2 (implementation), Base | [`0x71CC3dEb2cE14121843B0Eb3003825dbF7B6AA33`](https://basescan.org/address/0x71CC3dEb2cE14121843B0Eb3003825dbF7B6AA33) |
| EscrowImplementationV2 | [`0xC7FaD69aD3902d987144aE32922C5d78708D07a9`](https://etherscan.io/address/0xC7FaD69aD3902d987144aE32922C5d78708D07a9) |
| FeeManagerV2 | [`0x26150AD7e09e127de4231cfD780BB14CA4A79a42`](https://etherscan.io/address/0x26150AD7e09e127de4231cfD780BB14CA4A79a42) |
| Erc6492Deployer | [`0x888866b5877353898EBdbb1b29F2260Fa2D3101f`](https://etherscan.io/address/0x888866b5877353898EBdbb1b29F2260Fa2D3101f) |
| AgentRegistryV2, Ethereum only | [`0xF771dea07993d55AEAcD9bB9889a1F6C680F6b70`](https://etherscan.io/address/0xF771dea07993d55AEAcD9bB9889a1F6C680F6b70) |

The Zenland DAO, which owns all of them:

| Contract | Address |
|---|---|
| Timelock (owner and treasury on Ethereum) | [`0x9f1B5742e1B21747015B9d022C1A62ab287E9a66`](https://etherscan.io/address/0x9f1B5742e1B21747015B9d022C1A62ab287E9a66) |
| The timelock's bridge alias (owner and treasury on Arbitrum and Base) | `0xB02c5742E1b21747015B9d022c1a62aB287eaB77` |
| Governor | [`0x773FDee50C28B189Aa29734a83627fE498d75Cd9`](https://etherscan.io/address/0x773FDee50C28B189Aa29734a83627fE498d75Cd9) |
| Token (ZENL) | [`0xF74FD4A1556710384E4b6DBC6b355e9D82457877`](https://etherscan.io/address/0xF74FD4A1556710384E4b6DBC6b355e9D82457877) |

A named seller has 1 hour to accept an order on Ethereum and 7 days on Arbitrum and Base.

### Partner program

Mainnet, since 2026-12-30. Polygon follows with the v2 contracts. `PartnerPayouts` is owned by the DAO's timelock on
Ethereum and by its bridge alias on Arbitrum and Base.

| Contract | Address |
|---|---|
| PartnerCodes, Base | [`0x6F1C1e10B3F34EA6a889eE639304001C52750821`](https://basescan.org/address/0x6F1C1e10B3F34EA6a889eE639304001C52750821) |
| PartnerPayouts, Ethereum | [`0xEaa32254a13AE01BB7AE133e07458DCCDf7D9d25`](https://etherscan.io/address/0xEaa32254a13AE01BB7AE133e07458DCCDf7D9d25) |
| PartnerPayouts, Arbitrum and Base | [`0x5c31737C36299F520874f0bcBb3006EB2CDD37DD`](https://basescan.org/address/0x5c31737C36299F520874f0bcBb3006EB2CDD37DD) |

### Testnets

Sepolia, Arbitrum Sepolia and Base Sepolia, the stack used for tests:

| Contract | Address |
|---|---|
| EscrowFactoryV2 (proxy, all three) | `0x582353Da1C83857618D582aa499aB0c8032C87Fb` |
| EscrowImplementationV2 (all three) | `0xE9dB49695864b80D2e1Ebbf1D189F5b544bCC16f` |
| AgentRegistryV2 (Sepolia) | `0x3C99aEC3641ba7640D4629f85e00194f6E042013` |
| PartnerCodes (Base Sepolia) | `0x6F1C1e10B3F34EA6a889eE639304001C52750821` |

### v1, Ethereum mainnet

| Contract | Address |
|---|---|
| EscrowFactory (proxy) | [`0xba2c6322fd59e2703a28d82db572950297600129`](https://etherscan.io/address/0xba2c6322fd59e2703a28d82db572950297600129) |
| EscrowFactory (implementation) | [`0x5f2e840875b10315e4b09fc40a48b37e1b960ec7`](https://etherscan.io/address/0x5f2e840875b10315e4b09fc40a48b37e1b960ec7) |
| EscrowImplementation | [`0xcd982ee65c573aa45a4a41c57b3f60b68be3d9aa`](https://etherscan.io/address/0xcd982ee65c573aa45a4a41c57b3f60b68be3d9aa) |
| FeeManager | [`0x14f582bd5ddbc3e8416b9d3a9e5f0d3b6ce4206f`](https://etherscan.io/address/0x14f582bd5ddbc3e8416b9d3a9e5f0d3b6ce4206f) |
| AgentRegistry | [`0x3406c744958b182d6edd2615ff9e53f0fbc60802`](https://etherscan.io/address/0x3406c744958b182d6edd2615ff9e53f0fbc60802) |

## Development

Node.js 22 or newer. Foundry (`anvil`, `cast`) is used by the deploy rehearsals on forks.

```bash
npm ci
npx hardhat build                          # test build
npx hardhat build --build-profile production   # the bytes that get deployed
```

### Tests

```bash
npx hardhat test solidity                  # Solidity tests
npx hardhat test nodejs                    # TypeScript tests
```

Run the two suites separately: together they need a lot of memory. Fork tests read real chains through public RPCs
and keep every transaction in a local fork; they run only with `ZENLAND_FORK=1` and the production build, for
example `ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/DeployV2Fork.test.ts`.

### Deploy

v2: see [deploy/v2/README.md](deploy/v2/README.md). Every mainnet transaction is planned and rehearsed on a fork
first, and the deployed values are read back with `node deploy/v2/check-chain.ts`.

## License

**BUSL-1.1** (Business Source License), changing to MIT on February 11, 2030. Files marked
`SPDX-License-Identifier: MIT` (interfaces, libraries, the ERC-6492 helper and the DAO contracts) are MIT now. See
[LICENSE](./LICENSE).
