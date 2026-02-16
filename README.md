# Zenland Core Contracts

Smart contracts for trustless, DAO-governed escrow on Ethereum.

## Overview

Zenland provides a decentralized escrow system that enables trustless peer-to-peer trades with optional third-party dispute resolution. The protocol is fully on-chain, requires no backend for core escrow correctness, and is governed by a DAO.

### Key Features

- **Minimal Proxy Clones** — Gas-optimized escrow deployment via EIP-1167
- **Deterministic Addresses** — CREATE2 allows address prediction before deployment (for PDF verification)
- **Optional Agent Resolution** — Pre-selected agents can resolve disputes; or use "locked" 2-of-2 escrow
- **DAO Governance** — Protocol parameters controlled via timelock
- **Stablecoin Support** — USDC and USDT (oracle-free fee model)

## Contracts

| Contract | Description |
|----------|-------------|
| **EscrowFactory** | Creates escrow instances via CREATE2 clones. Upgradeable (UUPS). |
| **EscrowImplementation** | Individual escrow logic — state machine for funds, disputes, settlements |
| **FeeManager** | Token whitelist and protocol fee configuration |
| **AgentRegistry** | Agent staking (stablecoin + DAO token), MAV calculation, reputation tracking |

## Deployments

All contracts are verified on Etherscan.

### Ethereum Mainnet

| Contract | Address |
|----------|---------|
| EscrowFactory (Proxy) | [`0x11c6bb595824014e1c11c6b4a6ad2095cf7d22ab`](https://etherscan.io/address/0x11c6bb595824014e1c11c6b4a6ad2095cf7d22ab) |
| EscrowFactory (Implementation) | [`0x81860ae321ef1d51d66f6a217dc3613adef0151c`](https://etherscan.io/address/0x81860ae321ef1d51d66f6a217dc3613adef0151c) |
| EscrowImplementation | [`0xf9c16945022a6ac8739a621c8eea4218f26b852c`](https://etherscan.io/address/0xf9c16945022a6ac8739a621c8eea4218f26b852c) |
| FeeManager | [`0x9c364b9b5020bc63e074d43f7c68493c0bbdb0cd`](https://etherscan.io/address/0x9c364b9b5020bc63e074d43f7c68493c0bbdb0cd) |
| AgentRegistry | [`0xb528f6ba2d75c383dfe6cdab9957a6cd6b45d90d`](https://etherscan.io/address/0xb528f6ba2d75c383dfe6cdab9957a6cd6b45d90d) |

### Sepolia Testnet

| Contract | Address |
|----------|---------|
| EscrowFactory (Proxy) | [`0x9f5b706288ce48ae26a161664cd6b15b9c9ebc5e`](https://sepolia.etherscan.io/address/0x9f5b706288ce48ae26a161664cd6b15b9c9ebc5e) |
| EscrowFactory (Implementation) | [`0xfe4678b7b4893d984b98078cc2aec9d25b518d40`](https://sepolia.etherscan.io/address/0xfe4678b7b4893d984b98078cc2aec9d25b518d40) |
| EscrowImplementation | [`0xa28bb288425a8b82523a064a8fad7337a550a9d1`](https://sepolia.etherscan.io/address/0xa28bb288425a8b82523a064a8fad7337a550a9d1) |
| FeeManager | [`0x412c2dcdcd4d1de95c37246d0fb54f1a0b9a1f2f`](https://sepolia.etherscan.io/address/0x412c2dcdcd4d1de95c37246d0fb54f1a0b9a1f2f) |
| AgentRegistry | [`0x50cdb07a74a1898308eb2331940dd6b9263cce56`](https://sepolia.etherscan.io/address/0x50cdb07a74a1898308eb2331940dd6b9263cce56) |

## Development

### Prerequisites

- Node.js 18+
- npm or pnpm

### Installation

```bash
npm install
```

### Compile Contracts

```bash
npx hardhat compile
```

### Run Tests

```bash
# Run all tests
npx hardhat test

# Run only Solidity tests
npx hardhat test solidity

# Run only TypeScript tests
npx hardhat test nodejs
```

### Deploy

```bash
# Full deployment (deploy + configure + verify)
npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia

# Skip verification
SKIP_VERIFY=true npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia

# Verify only (after deployment)
VERIFY_ONLY=true npx hardhat run deploy/scripts/deploy.ts --network sepolia
```

> **Note**: Set `SEPOLIA_PRIVATE_KEY` and `SEPOLIA_RPC_URL` via Hardhat's keystore or environment variables.

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    DAO GOVERNANCE LAYER                          │
│  DAOToken ←→ DAOGovernor ←→ DAOTimelock (Treasury + Owner)      │
└─────────────────────────────────────────────────────────────────┘
                              │ owns
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                  ESCROW INFRASTRUCTURE LAYER                     │
│   EscrowFactory  ←→  AgentRegistry  ←→  FeeManager              │
└─────────────────────────────────────────────────────────────────┘
                              │ creates (CREATE2)
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                    ESCROW INSTANCE LAYER                         │
│           EscrowImplementation (minimal proxy clones)            │
│   States: FUNDED → FULFILLED → RELEASED / DISPUTED / SPLIT      │
└─────────────────────────────────────────────────────────────────┘
```

### Escrow Flow

1. **Create** — Buyer creates escrow atomically (create + fund in one tx)
2. **Fulfill** — Seller confirms delivery
3. **Release** — Buyer releases funds (or seller claims after protection period)

### Dispute Resolution

- **With Agent**: Agent resolves with configurable split (takes fee from resolution)
- **Agent Timeout**: If agent doesn't respond within 7 days, escrow returns to DISPUTED
- **Mutual Settlement**: Parties can propose/approve splits at any time
- **Locked Mode**: Escrows without agents use Satoshi's 2-of-2 game theory

## Security

### License

This project is licensed under **BUSL-1.1** (Business Source License).

- **Change Date**: February 11, 2030
- **Change License**: MIT

See [LICENSE](./LICENSE) for full terms.

### Audit Status

⚠️ **Pending** — These contracts have not yet been audited.

### Bug Bounty

Coming soon.

## Links

- Website: [zen.land](https://zen.land)
- Documentation: [docs.zen.land](https://docs.zen.land)
