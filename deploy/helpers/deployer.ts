/**
 * @file Deployment utilities using Hardhat 3 viem integration
 * @description Single Responsibility: Handles contract deployment logic
 *              DRY: Reusable deployment functions for all contracts
 *              Interface Segregation: Separate functions for different deployment types
 */

import type { Address, Hash, PublicClient, WalletClient, Abi } from "viem";
import { encodeDeployData, encodeFunctionData } from "viem";
import type { DeploymentResult, DeploymentState, NetworkConfig } from "../config/types.js";
import { logger } from "./logger.js";
import { isDeployed, recordDeployment, getDeployedAddress } from "./state.js";

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  TYPES
// ═══════════════════════════════════════════════════════════════════════════════════════

export interface DeployerContext {
  viem: {
    deployContract: (name: string, args?: unknown[], options?: unknown) => Promise<any>;
    sendDeploymentTransaction: (
      name: string,
      args?: unknown[],
      options?: unknown
    ) => Promise<{
      contract: any;
      deploymentTransaction: { hash: Hash };
    }>;
    getContractAt: (name: string, address: Address) => Promise<unknown>;
  };
  publicClient: PublicClient;
  walletClient: WalletClient;
  deployer: Address;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  DEPLOY FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Deploy FeeManager contract
 */
export async function deployFeeManager(
  ctx: DeployerContext,
  state: DeploymentState,
  config: NetworkConfig
): Promise<DeploymentResult | null> {
  const contractName = "FeeManager";

  // Skip if already deployed
  if (isDeployed(state, contractName)) {
    logger.skip(`${contractName} already deployed at ${state.contracts[contractName]!.address}`);
    return null;
  }

  logger.wait(`Deploying ${contractName}`);

  const constructorArgs = [ctx.deployer, config.treasury];

  // Hardhat v3 viem's `deployContract` doesn't reliably expose the deployment tx.
  // Use `sendDeploymentTransaction` to get the tx hash, then read the deployed
  // address from the receipt.
  const { deploymentTransaction } = await ctx.viem.sendDeploymentTransaction(
    contractName,
    constructorArgs
  );

  const receipt = await ctx.publicClient.waitForTransactionReceipt({
    hash: deploymentTransaction.hash,
    confirmations: 1,
  });

  if (!receipt.contractAddress) {
    throw new Error(`${contractName} deployment receipt missing contractAddress`);
  }

  const contractAddress = receipt.contractAddress as Address;

  recordDeployment(
    state,
    contractName,
    contractAddress,
    deploymentTransaction.hash,
    Number(receipt.blockNumber),
    constructorArgs
  );

  logger.deployment(contractName, contractAddress, deploymentTransaction.hash);

  return {
    name: contractName,
    address: contractAddress,
    txHash: deploymentTransaction.hash,
    blockNumber: Number(receipt.blockNumber),
    constructorArgs,
  };
}

/**
 * Deploy AgentRegistry contract
 */
export async function deployAgentRegistry(
  ctx: DeployerContext,
  state: DeploymentState,
  config: NetworkConfig
): Promise<DeploymentResult | null> {
  const contractName = "AgentRegistry";

  // Skip if already deployed
  if (isDeployed(state, contractName)) {
    logger.skip(`${contractName} already deployed at ${state.contracts[contractName]!.address}`);
    return null;
  }

  // Ensure FeeManager is deployed first
  const feeManagerAddress = getDeployedAddress(state, "FeeManager");

  logger.wait(`Deploying ${contractName}`);

  const constructorArgs = [ctx.deployer, config.daoToken, feeManagerAddress];

  const { deploymentTransaction } = await ctx.viem.sendDeploymentTransaction(
    contractName,
    constructorArgs
  );

  const receipt = await ctx.publicClient.waitForTransactionReceipt({
    hash: deploymentTransaction.hash,
    confirmations: 1,
  });

  if (!receipt.contractAddress) {
    throw new Error(`${contractName} deployment receipt missing contractAddress`);
  }

  const contractAddress = receipt.contractAddress as Address;

  recordDeployment(
    state,
    contractName,
    contractAddress,
    deploymentTransaction.hash,
    Number(receipt.blockNumber),
    constructorArgs
  );

  logger.deployment(contractName, contractAddress, deploymentTransaction.hash);

  return {
    name: contractName,
    address: contractAddress,
    txHash: deploymentTransaction.hash,
    blockNumber: Number(receipt.blockNumber),
    constructorArgs,
  };
}

/**
 * Deploy EscrowImplementation contract
 */
export async function deployEscrowImplementation(
  ctx: DeployerContext,
  state: DeploymentState
): Promise<DeploymentResult | null> {
  const contractName = "EscrowImplementation";

  // Skip if already deployed
  if (isDeployed(state, contractName)) {
    logger.skip(`${contractName} already deployed at ${state.contracts[contractName]!.address}`);
    return null;
  }

  logger.wait(`Deploying ${contractName}`);

  // No constructor args
  const constructorArgs: unknown[] = [];

  const { deploymentTransaction } = await ctx.viem.sendDeploymentTransaction(
    contractName,
    constructorArgs
  );

  const receipt = await ctx.publicClient.waitForTransactionReceipt({
    hash: deploymentTransaction.hash,
    confirmations: 1,
  });

  if (!receipt.contractAddress) {
    throw new Error(`${contractName} deployment receipt missing contractAddress`);
  }

  const contractAddress = receipt.contractAddress as Address;

  recordDeployment(
    state,
    contractName,
    contractAddress,
    deploymentTransaction.hash,
    Number(receipt.blockNumber),
    constructorArgs
  );

  logger.deployment(contractName, contractAddress, deploymentTransaction.hash);

  return {
    name: contractName,
    address: contractAddress,
    txHash: deploymentTransaction.hash,
    blockNumber: Number(receipt.blockNumber),
    constructorArgs,
  };
}

/**
 * Deploy EscrowFactory with UUPS proxy pattern
 */
export async function deployEscrowFactory(
  ctx: DeployerContext,
  state: DeploymentState,
  config: NetworkConfig
): Promise<{ implementation: DeploymentResult | null; proxy: DeploymentResult | null }> {
  const implContractName = "EscrowFactoryImplementation";
  const proxyContractName = "EscrowFactory";

  let implementationResult: DeploymentResult | null = null;
  let proxyResult: DeploymentResult | null = null;

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 1: Deploy Implementation
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!isDeployed(state, implContractName)) {
    logger.wait(`Deploying ${implContractName}`);

    const constructorArgs: unknown[] = [];
    const { deploymentTransaction } = await ctx.viem.sendDeploymentTransaction(
      "EscrowFactory",
      constructorArgs
    );

    const receipt = await ctx.publicClient.waitForTransactionReceipt({
      hash: deploymentTransaction.hash,
      confirmations: 1,
    });

    if (!receipt.contractAddress) {
      throw new Error(`${implContractName} deployment receipt missing contractAddress`);
    }

    const contractAddress = receipt.contractAddress as Address;

    recordDeployment(
      state,
      implContractName,
      contractAddress,
      deploymentTransaction.hash,
      Number(receipt.blockNumber),
      constructorArgs
    );

    logger.deployment(implContractName, contractAddress, deploymentTransaction.hash);

    implementationResult = {
      name: implContractName,
      address: contractAddress,
      txHash: deploymentTransaction.hash,
      blockNumber: Number(receipt.blockNumber),
      constructorArgs,
    };
  } else {
    logger.skip(`${implContractName} already deployed at ${state.contracts[implContractName]!.address}`);
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 2: Deploy Proxy with initialization
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!isDeployed(state, proxyContractName)) {
    const implementationAddress = getDeployedAddress(state, implContractName);
    const agentRegistryAddress = getDeployedAddress(state, "AgentRegistry");
    const feeManagerAddress = getDeployedAddress(state, "FeeManager");

    logger.wait(`Deploying ${proxyContractName} (ERC1967 Proxy)`);

    // Encode initialization data for EscrowFactory.initialize(agentRegistry, feeManager, owner)
    const initData = encodeFunctionData({
      abi: [
        {
          name: "initialize",
          type: "function",
          inputs: [
            { name: "agentRegistry_", type: "address" },
            { name: "feeManager_", type: "address" },
            { name: "owner_", type: "address" },
          ],
          outputs: [],
        },
      ],
      functionName: "initialize",
      args: [agentRegistryAddress, feeManagerAddress, ctx.deployer],
    });

    // Deploy ERC1967Proxy pointing to implementation with init data
    const proxyConstructorArgs = [implementationAddress, initData];

    const { deploymentTransaction } = await ctx.viem.sendDeploymentTransaction(
      "ERC1967Proxy",
      proxyConstructorArgs
    );

    const receipt = await ctx.publicClient.waitForTransactionReceipt({
      hash: deploymentTransaction.hash,
      confirmations: 1,
    });

    if (!receipt.contractAddress) {
      throw new Error(`${proxyContractName} deployment receipt missing contractAddress`);
    }

    const proxyAddress = receipt.contractAddress as Address;

    recordDeployment(
      state,
      proxyContractName,
      proxyAddress,
      deploymentTransaction.hash,
      Number(receipt.blockNumber),
      proxyConstructorArgs
    );

    logger.deployment(
      `${proxyContractName} (Proxy)`,
      proxyAddress,
      deploymentTransaction.hash
    );

    proxyResult = {
      name: proxyContractName,
      address: proxyAddress,
      txHash: deploymentTransaction.hash,
      blockNumber: Number(receipt.blockNumber),
      constructorArgs: proxyConstructorArgs,
    };
  } else {
    logger.skip(`${proxyContractName} already deployed at ${state.contracts[proxyContractName]!.address}`);
  }

  return { implementation: implementationResult, proxy: proxyResult };
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                              CONFIGURATION FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Get contract instance at address (typed as any for flexibility)
 */
export async function getContractAt(
  ctx: DeployerContext,
  contractName: string,
  address: Address
): Promise<any> {
  return ctx.viem.getContractAt(contractName, address);
}

/**
 * Wait for transaction and log result
 */
export async function waitForTx(
  ctx: DeployerContext,
  txHash: Hash,
  description: string
): Promise<void> {
  logger.wait(description);
  await ctx.publicClient.waitForTransactionReceipt({
    hash: txHash,
    confirmations: 1,
  });
  logger.success(description);
}
