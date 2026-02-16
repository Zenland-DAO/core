/**
 * @file Type definitions for deployment configuration
 * @description Single Responsibility: Only contains type definitions
 */

import type { Address, Hash } from "viem";

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    TOKEN CONFIG
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface TokenConfig {
  /** Token contract address */
  address: Address;
  /** Token symbol (for display) */
  symbol: string;
  /** Token decimals */
  decimals: number;
  /** Minimum escrow amount in token units */
  minimum: bigint;
  /** Fee in basis points (e.g., 100 = 1%) */
  feeBps: number;
  /** Minimum fee in token units */
  minFee: bigint;
  /** Maximum fee in token units */
  maxFee: bigint;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    NETWORK CONFIG
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface NetworkConfig {
  /** Network name */
  name: string;
  /** Chain ID */
  chainId: number;
  /** Treasury address for protocol fees */
  treasury: Address;
  /** Optional DAO Timelock address (ownership target after deploy) */
  daoTimelock?: Address;
  /** DAO token address for agent staking */
  daoToken: Address;
  /** Whitelisted tokens configuration */
  tokens: Record<string, TokenConfig>;
  /** Block explorer URL for verification */
  explorerUrl: string;
  /** Etherscan API key (optional, uses env var if not provided) */
  etherscanApiKey?: string;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  DEPLOYMENT STATE
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface ContractDeployment {
  /** Deployed contract address */
  address: Address;
  /** Deployment transaction hash */
  txHash: Hash;
  /** Block number of deployment */
  blockNumber: number;
  /** Constructor arguments (for verification) */
  constructorArgs: unknown[];
  /** Whether contract has been verified on explorer */
  verified: boolean;
  /** Deployment timestamp */
  deployedAt: string;
}

export interface DeploymentConfiguration {
  /** Whether factory address has been set in AgentRegistry */
  factorySetInRegistry: boolean;
  /** Whether escrow implementation has been registered */
  implementationRegistered: boolean;
  /** Whether default version has been set */
  defaultVersionSet: boolean;
  /** Whether semver metadata has been set for implementation version 1 */
  implementationSemverSet: boolean;
  /** Whether FeeManager ownership has been transferred to timelock */
  feeManagerOwnershipTransferred: boolean;
  /** Whether AgentRegistry ownership has been transferred to timelock */
  agentRegistryOwnershipTransferred: boolean;
  /** Whether EscrowFactory ownership has been transferred to timelock */
  factoryOwnershipTransferred: boolean;
  /** List of whitelisted token symbols */
  tokensWhitelisted: string[];
}

export interface DeploymentState {
  /** Network name */
  network: string;
  /** Chain ID */
  chainId: number;
  /** Deployer address */
  deployer: Address;
  /** Deployed contracts */
  contracts: {
    FeeManager?: ContractDeployment;
    AgentRegistry?: ContractDeployment;
    EscrowImplementation?: ContractDeployment;
    EscrowFactoryImplementation?: ContractDeployment;
    EscrowFactory?: ContractDeployment;
  };
  /** Post-deployment configuration status */
  configuration: DeploymentConfiguration;
  /** Last updated timestamp */
  updatedAt: string;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  DEPLOYMENT RESULT
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface DeploymentResult {
  /** Contract name */
  name: string;
  /** Deployed address */
  address: Address;
  /** Transaction hash */
  txHash: Hash;
  /** Block number */
  blockNumber: number;
  /** Constructor arguments */
  constructorArgs: unknown[];
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  VERIFICATION
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface VerificationResult {
  /** Contract name */
  name: string;
  /** Contract address */
  address: Address;
  /** Whether verification succeeded */
  success: boolean;
  /** Error message if failed */
  error?: string;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  DEPLOY CONTEXT
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface DeployContext {
  /** Network configuration */
  config: NetworkConfig;
  /** Current deployment state */
  state: DeploymentState;
  /** Network name from hardhat */
  networkName: string;
}
