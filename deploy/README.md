# v1 deployment scripts (February 2026)

> **Protocol v2 (offers, orders, 4 chains):** see [v2/README.md](v2/README.md). This file describes the original
> (v1) deployment of February 2026.

This folder contains deployment scripts for the original Zenland escrow contracts (v1). The scripts follow DRY and SOLID principles with a modular, resumable architecture.

## Quick Start

### Prerequisites

1. Set environment variables (create `.env` file or export):
   ```bash
   export SEPOLIA_RPC_URL="https://sepolia.infura.io/v3/YOUR_KEY"
   export SEPOLIA_PRIVATE_KEY="your_private_key_here"
   export ETHERSCAN_API_KEY="your_etherscan_api_key"
   ```

2. Ensure you have testnet ETH in your deployer wallet.

### Deploy to Sepolia

```bash
# Full deployment (deploy + configure + verify)
npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia

# Skip verification (faster, verify later)
SKIP_VERIFY=true npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia

# Only verify (after deployment)
VERIFY_ONLY=true npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia

# Only configure (skip deployment and verification)
CONFIGURE_ONLY=true npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia
```

## Architecture

```
deploy/
├── config/
│   ├── types.ts           # TypeScript interfaces (Single Responsibility)
│   ├── networks.ts        # Network configurations (Open/Closed)
│   └── index.ts           # Barrel exports
├── helpers/
│   ├── logger.ts          # Console logging utilities (DRY)
│   ├── state.ts           # Deployment state management (DRY)
│   ├── deployer.ts        # Contract deployment functions (SRP)
│   ├── verifier.ts        # Contract verification functions (SRP)
│   └── index.ts           # Barrel exports
├── scripts/
│   └── deploy.ts          # Main deployment orchestrator
└── deployments/
    └── {network}.json     # Deployment state files (auto-generated)
```

## Deployment Order

The scripts deploy contracts in dependency order:

1. **FeeManager** - Token whitelist and fee configuration
2. **AgentRegistry** - Agent registration and staking
3. **EscrowImplementation** - Escrow logic for cloning
4. **EscrowFactory** - UUPS proxy with initialization

## Post-Deployment Configuration

After deployment, the scripts automatically:

1. Set Factory address in AgentRegistry (trust boundary)
2. Register EscrowImplementation as version 1
3. Set default version to 1
4. Whitelist USDC and USDT tokens

## Resumable Deployments

The scripts save state to `deploy/deployments/{network}.json` after each step:

- If a deployment fails mid-way, re-running the script will resume from where it left off
- Already deployed contracts are skipped
- Already completed configuration steps are skipped
- Verification status is tracked per contract

### Example State File

```json
{
  "network": "sepolia",
  "chainId": 11155111,
  "deployer": "0x...",
  "contracts": {
    "FeeManager": {
      "address": "0x...",
      "txHash": "0x...",
      "blockNumber": 123456,
      "constructorArgs": ["0x...", "0x..."],
      "verified": true,
      "deployedAt": "2024-01-01T00:00:00.000Z"
    },
    ...
  },
  "configuration": {
    "factorySetInRegistry": true,
    "implementationRegistered": true,
    "defaultVersionSet": true,
    "tokensWhitelisted": ["USDC", "USDT"]
  },
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

## Network Configurations

### Sepolia (Default)

| Parameter | Value |
|-----------|-------|
| Treasury | `0xf51C4b7b5AA34052B9C605A6BAf4DB8E844106B0` |
| DAO Token | `0xcfCff2dAad166cd75458E5F4Dd0c1F01c35D8d9C` |
| USDC | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| USDT | `0x7169D38820dfd117C3FA1f22a697dBA58d90BA06` |
| Fee | 1% (min $0.50, max $50) |

### Adding New Networks

Edit `deploy/config/networks.ts`:

```typescript
export const NEW_NETWORK_CONFIG: NetworkConfig = {
  name: "newnetwork",
  chainId: 12345,
  treasury: "0x...",
  daoToken: "0x...",
  explorerUrl: "https://explorer.newnetwork.io",
  tokens: {
    USDC: {
      address: "0x...",
      symbol: "USDC",
      decimals: 6,
      minimum: 1_000_000n,
      feeBps: 100,
      minFee: 500_000n,
      maxFee: 50_000_000n,
    },
  },
};

// Add to NETWORK_CONFIGS map
export const NETWORK_CONFIGS: Record<string, NetworkConfig> = {
  ...
  newnetwork: NEW_NETWORK_CONFIG,
};
```

## Troubleshooting

### Verification Fails

1. Wait longer (Etherscan indexing can take time):
   ```bash
   VERIFY_ONLY=true npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia
   ```

2. Verify manually:
   ```bash
   npx hardhat verify --network sepolia CONTRACT_ADDRESS CONSTRUCTOR_ARGS
   ```

### Transaction Fails

1. Check you have enough ETH for gas
2. Check the state file for partially completed deployments
3. Delete the state file to start fresh (backs up automatically)

### Wrong Configuration

If you deployed with wrong addresses:
1. The contracts are immutable once deployed
2. For Factory (upgradeable), DAO can upgrade the implementation
3. For FeeManager/AgentRegistry, redeploy is needed

## Security Considerations

- **Never commit private keys** - Use environment variables
- **Verify before mainnet** - Test on Sepolia first
- **Transfer ownership** - After deployment, transfer to DAO Timelock
- **Backup state files** - They contain important deployment history
