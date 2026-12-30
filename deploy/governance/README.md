# Cross-chain DAO proposals

The Zenland DAO's timelock on Ethereum owns the factory and FeeManager on every chain: directly on Ethereum, through its
L2 alias on Arbitrum and Base, and through `FxGovernanceReceiver` on Polygon. The full rules are in
[docs/v2-spec.md](../../docs/v2-spec.md).

The timelock's address comes from `deploy/v2/mainnet-launch.json` (or the file in `ZENLAND_LAUNCH_FILE`), the same value
the deploy tools use. While it is `null` every mainnet proposal is refused.

```
node deploy/governance/build-proposal.ts deploy/governance/examples/seller-accept-time.json [--out proposal.json]
```

- The example shows the input format. Defaults and refusals are in `crossChain.ts` (pure functions, no network).
- The output's `governor` block is what goes into `propose(targets, values, calldatas, description)`;
  `executeValueWei` is the ETH whoever executes must attach (only Arbitrum tickets cost ETH).
- `"network": "sepolia"` with `"timelock": "<Sepolia timelock>"` builds the same calls for Sepolia's Arbitrum and Base
  bridges, for test DAOs. The default, `"mainnet"`, always uses the launch file's timelock (a `"timelock"` in the input
  must equal it).
- Sends nothing. Tests: `test/typescript/v2/CrossChainGovernance.test.ts`, and the fork run
  `ZENLAND_FORK=1 npx hardhat test nodejs test/typescript/v2/CrossChainGovernanceFork.test.ts`.
