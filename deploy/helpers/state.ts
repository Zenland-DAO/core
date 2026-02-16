/**
 * @file Deployment state management
 * @description Single Responsibility: Only handles state persistence and loading
 *              DRY: Centralized state management for resumable deployments
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import type { Address, Hash } from "viem";
import type {
  ContractDeployment,
  DeploymentState,
  NetworkConfig,
} from "../config/types.js";
import { logger } from "./logger.js";

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════════════

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEPLOYMENTS_DIR = join(__dirname, "..", "deployments");

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  STATE MANAGER
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Get the path to the deployment state file for a network
 */
function getStatePath(networkName: string): string {
  return join(DEPLOYMENTS_DIR, `${networkName}.json`);
}

/**
 * Ensure the deployments directory exists
 */
function ensureDeploymentsDir(): void {
  if (!existsSync(DEPLOYMENTS_DIR)) {
    mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  }
}

/**
 * Create a fresh deployment state
 */
function createFreshState(
  networkName: string,
  chainId: number,
  deployer: Address
): DeploymentState {
  return {
    network: networkName,
    chainId,
    deployer,
    contracts: {},
    configuration: {
      factorySetInRegistry: false,
      implementationRegistered: false,
      defaultVersionSet: false,
      implementationSemverSet: false,
      feeManagerOwnershipTransferred: false,
      agentRegistryOwnershipTransferred: false,
      factoryOwnershipTransferred: false,
      tokensWhitelisted: [],
    },
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Load deployment state from disk
 * @param networkName - Network name
 * @param chainId - Chain ID for validation
 * @param deployer - Deployer address
 * @returns Existing state or fresh state if none exists
 */
export function loadState(
  networkName: string,
  chainId: number,
  deployer: Address
): DeploymentState {
  const statePath = getStatePath(networkName);

  if (existsSync(statePath)) {
    try {
      const content = readFileSync(statePath, "utf-8");
      const state = JSON.parse(content) as DeploymentState;

      // Backward-compat: ensure new configuration keys exist when loading older state files
      state.configuration = {
        factorySetInRegistry: state.configuration?.factorySetInRegistry ?? false,
        implementationRegistered: state.configuration?.implementationRegistered ?? false,
        defaultVersionSet: state.configuration?.defaultVersionSet ?? false,
        implementationSemverSet: (state.configuration as any)?.implementationSemverSet ?? false,
        feeManagerOwnershipTransferred:
          (state.configuration as any)?.feeManagerOwnershipTransferred ?? false,
        agentRegistryOwnershipTransferred:
          (state.configuration as any)?.agentRegistryOwnershipTransferred ?? false,
        factoryOwnershipTransferred:
          (state.configuration as any)?.factoryOwnershipTransferred ?? false,
        tokensWhitelisted: state.configuration?.tokensWhitelisted ?? [],
      };

      // Validate chain ID matches
      if (state.chainId !== chainId) {
        logger.warn(
          `Chain ID mismatch in state file. Expected ${chainId}, got ${state.chainId}. Creating fresh state.`
        );
        return createFreshState(networkName, chainId, deployer);
      }

      // Warn if deployer changed (but still use existing state)
      if (state.deployer.toLowerCase() !== deployer.toLowerCase()) {
        logger.warn(
          `Deployer address changed. State was created by ${state.deployer}, current deployer is ${deployer}`
        );
      }

      logger.info(`Loaded existing deployment state from ${statePath}`);
      return state;
    } catch (error) {
      logger.warn(`Failed to parse state file: ${error}. Creating fresh state.`);
      return createFreshState(networkName, chainId, deployer);
    }
  }

  logger.info("No existing deployment state found. Starting fresh.");
  return createFreshState(networkName, chainId, deployer);
}

/**
 * Save deployment state to disk
 * @param state - Deployment state to save
 */
export function saveState(state: DeploymentState): void {
  ensureDeploymentsDir();

  const statePath = getStatePath(state.network);

  // Update timestamp
  state.updatedAt = new Date().toISOString();

  // Convert BigInt to string for JSON serialization
  const serializable = JSON.stringify(
    state,
    (_, value) => (typeof value === "bigint" ? value.toString() : value),
    2
  );

  writeFileSync(statePath, serializable, "utf-8");
  logger.info(`Saved deployment state to ${statePath}`);
}

/**
 * Record a contract deployment in state
 */
export function recordDeployment(
  state: DeploymentState,
  contractName: keyof DeploymentState["contracts"],
  address: Address,
  txHash: Hash,
  blockNumber: number,
  constructorArgs: unknown[]
): void {
  const deployment: ContractDeployment = {
    address,
    txHash,
    blockNumber,
    constructorArgs,
    verified: false,
    deployedAt: new Date().toISOString(),
  };

  state.contracts[contractName] = deployment;
  saveState(state);
}

/**
 * Mark a contract as verified
 */
export function markVerified(
  state: DeploymentState,
  contractName: keyof DeploymentState["contracts"]
): void {
  const contract = state.contracts[contractName];
  if (contract) {
    contract.verified = true;
    saveState(state);
  }
}

/**
 * Update configuration flag
 */
export function updateConfiguration(
  state: DeploymentState,
  key: keyof DeploymentState["configuration"],
  value: boolean | string[]
): void {
  (state.configuration as Record<string, boolean | string[]>)[key] = value;
  saveState(state);
}

/**
 * Add a whitelisted token to configuration
 */
export function addWhitelistedToken(
  state: DeploymentState,
  tokenSymbol: string
): void {
  if (!state.configuration.tokensWhitelisted.includes(tokenSymbol)) {
    state.configuration.tokensWhitelisted.push(tokenSymbol);
    saveState(state);
  }
}

/**
 * Check if a contract has been deployed
 */
export function isDeployed(
  state: DeploymentState,
  contractName: keyof DeploymentState["contracts"]
): boolean {
  return !!state.contracts[contractName]?.address;
}

/**
 * Get deployed contract address (throws if not deployed)
 */
export function getDeployedAddress(
  state: DeploymentState,
  contractName: keyof DeploymentState["contracts"]
): Address {
  const contract = state.contracts[contractName];
  if (!contract) {
    throw new Error(`Contract ${contractName} has not been deployed`);
  }
  return contract.address;
}

/**
 * Get all deployed contracts for summary
 */
export function getDeployedContracts(
  state: DeploymentState
): Array<{ name: string; address: string; verified: boolean }> {
  const contracts: Array<{ name: string; address: string; verified: boolean }> = [];

  for (const [name, deployment] of Object.entries(state.contracts)) {
    if (deployment) {
      contracts.push({
        name,
        address: deployment.address,
        verified: deployment.verified,
      });
    }
  }

  return contracts;
}

/**
 * Reset state (use with caution!)
 */
export function resetState(networkName: string): void {
  const statePath = getStatePath(networkName);
  if (existsSync(statePath)) {
    const backupPath = `${statePath}.backup.${Date.now()}`;
    const content = readFileSync(statePath, "utf-8");
    writeFileSync(backupPath, content, "utf-8");
    logger.warn(`Backed up existing state to ${backupPath}`);
  }
}
