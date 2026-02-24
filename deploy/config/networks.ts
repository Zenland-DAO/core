/**
 * @file Network-specific deployment configurations
 * @description Single Responsibility: Only contains network configurations
 *              Open/Closed: Easy to add new networks without modifying existing ones
 */

import type { NetworkConfig } from "./types.js";

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    SEPOLIA CONFIG
// ═══════════════════════════════════════════════════════════════════════════════════════

export const SEPOLIA_CONFIG: NetworkConfig = {
  name: "sepolia",
  chainId: 11155111,
  treasury: "0xFEa9A7879118BD78247b40C6301B29043E4E8051", // DAOTimelock address
  daoTimelock: "0xFEa9A7879118BD78247b40C6301B29043E4E8051", // DAOTimelock address
  daoToken: "0xe4b758C752DD784FFA1f3D402e4401F4dD52F1ee",
  explorerUrl: "https://sepolia.etherscan.io",
  tokens: {
    USDC: {
      address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
      symbol: "USDC",
      decimals: 6,
      minimum: 1_000_000n,      // $1 minimum (1e6)
      feeBps: 100,               // 1%
      minFee: 500_000n,          // $0.50 (5e5)
      maxFee: 50_000_000n,       // $50 (5e7)
    },
    USDT: {
      address: "0x7169D38820dfd117C3FA1f22a697dBA58d90BA06",
      symbol: "USDT",
      decimals: 6,
      minimum: 1_000_000n,      // $1 minimum (1e6)
      feeBps: 100,               // 1%
      minFee: 500_000n,          // $0.50 (5e5)
      maxFee: 50_000_000n,       // $50 (5e7)
    },
  },
};

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    ETHEREUM CONFIG
// ═══════════════════════════════════════════════════════════════════════════════════════

// Ethereum mainnet deployment configuration
export const ETHEREUM_CONFIG: NetworkConfig = {
  name: "ethereum",
  chainId: 1,
  treasury: "0xA9790aC657BD38C8Ef2568c1642b02d2B96F20dD", // DAOTimelock address
  daoTimelock: "0xA9790aC657BD38C8Ef2568c1642b02d2B96F20dD", // DAOTimelock address
  daoToken: "0xa6bE5AE3bC634cF44439845365a01c2Cd705F32D",
  explorerUrl: "https://etherscan.io",
  tokens: {
    USDC: {
      address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      symbol: "USDC",
      decimals: 6,
      minimum: 1_000_000n,
      feeBps: 100,
      minFee: 500_000n,
      maxFee: 50_000_000n,
    },
    USDT: {
      address: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
      symbol: "USDT",
      decimals: 6,
      minimum: 1_000_000n,
      feeBps: 100,
      minFee: 500_000n,
      maxFee: 50_000_000n,
    },
  },
};

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                 LOCAL/HARDHAT CONFIG
// ═══════════════════════════════════════════════════════════════════════════════════════

// For local testing - addresses will be replaced with deployed mock tokens
export const LOCALHOST_CONFIG: NetworkConfig = {
  name: "localhost",
  chainId: 31337,
  treasury: "0x0000000000000000000000000000000000000000", // Will use deployer
  daoTimelock: "0x0000000000000000000000000000000000000000", // Will use deployer (no transfer)
  daoToken: "0x0000000000000000000000000000000000000000", // Will deploy mock
  explorerUrl: "",
  tokens: {}, // Will deploy mock tokens
};

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                 NETWORK CONFIG MAP
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Map of network names to their configurations
 * Add new networks here as they become available
 */
export const NETWORK_CONFIGS: Record<string, NetworkConfig> = {
  sepolia: SEPOLIA_CONFIG,
  ethereum: ETHEREUM_CONFIG,
  localhost: LOCALHOST_CONFIG,
  hardhat: LOCALHOST_CONFIG,
  hardhatMainnet: LOCALHOST_CONFIG,
  hardhatOp: LOCALHOST_CONFIG,
};

/**
 * Get network configuration by name
 * @param networkName - Name of the network
 * @returns Network configuration or throws if not found
 */
export function getNetworkConfig(networkName: string): NetworkConfig {
  const config = NETWORK_CONFIGS[networkName];
  if (!config) {
    throw new Error(
      `Network configuration not found for "${networkName}". ` +
      `Available networks: ${Object.keys(NETWORK_CONFIGS).join(", ")}`
    );
  }
  return config;
}

/**
 * Check if a network is a local/test network
 * @param networkName - Name of the network
 * @returns True if local network
 */
export function isLocalNetwork(networkName: string): boolean {
  return ["localhost", "hardhat", "hardhatMainnet", "hardhatOp"].includes(networkName);
}
