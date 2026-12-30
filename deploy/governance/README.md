# Cross-chain DAO proposals

The Zenland DAO's timelock on Ethereum owns the factory and FeeManager on every chain (docs/v2-spec.md §15):
directly on Ethereum, through its L2 alias on Arbitrum and Base, and through `FxGovernanceReceiver` on Polygon.

**Which timelock (Z19, 2026-12-19):** the new Zenland DAO's, made with DAOLand, read from
`deploy/v2/mainnet-launch.json` (`timelock`; or the file in `ZENLAND_LAUNCH_FILE`), the same value the fresh deploy
stack uses (`deploy/v2/config.ts` `MAINNET`). While it is `null` every mainnet proposal is refused. The old DAO's
timelock `0xA979…20dD` (alias `0xbA8A…31eE`) owns only the live v1 factory and is not accepted on mainnet.

```
node deploy/governance/build-proposal.ts deploy/governance/examples/seller-accept-time.json [--out proposal.json]
```

- Input and output formats, defaults and refusals: spec §15.4. Code: `crossChain.ts` (pure functions, no network).
- The output's `governor` block is what goes into `propose(targets, values, calldatas, description)`;
  `executeValueWei` is the ETH whoever executes must attach (only Arbitrum tickets cost ETH).
- `"network": "sepolia"` with `"timelock": "<Sepolia timelock>"` builds the same calls for Sepolia's Arbitrum and Base
  bridges (testnet rehearsal only, `deploy/v2/rehearsal.ts`); the default `"mainnet"` always uses the launch file's
  timelock (a `"timelock"` in the input must equal it).
- Sends nothing. Tests: `test/typescript/v2/CrossChainGovernance.test.ts`, and the fork run
  `ZENLAND_FORK=1 npx hardhat test nodejs test/typescript/v2/CrossChainGovernanceFork.test.ts`.
