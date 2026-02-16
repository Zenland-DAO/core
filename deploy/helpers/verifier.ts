/**
 * @file Contract verification utilities
 * @description Single Responsibility: Only handles Etherscan verification
 *              DRY: Centralized verification logic
 */

import type { Address } from "viem";
import type { DeploymentState, VerificationResult } from "../config/types.js";
import { logger } from "./logger.js";
import { markVerified } from "./state.js";

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    TYPES
// ═══════════════════════════════════════════════════════════════════════════════════════

interface VerifyParams {
  address: Address;
  constructorArguments: unknown[];
  contract?: string; // For disambiguation (e.g., "contracts/core/FeeManager.sol:FeeManager")
}

interface HardhatRuntime {
  run: (task: string, params: Record<string, unknown>) => Promise<void>;
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  VERIFICATION
// ═══════════════════════════════════════════════════════════════════════════════════════

/**
 * Verify a single contract on Etherscan
 */
async function verifyContract(
  hre: HardhatRuntime,
  name: string,
  params: VerifyParams
): Promise<VerificationResult> {
  try {
    logger.wait(`Verifying ${name} at ${params.address}`);

    await hre.run("verify:verify", {
      address: params.address,
      constructorArguments: params.constructorArguments,
      contract: params.contract,
    });

    logger.success(`${name} verified successfully`);
    return { name, address: params.address, success: true };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Check if already verified
    if (errorMessage.includes("Already Verified") || errorMessage.includes("already verified")) {
      logger.success(`${name} already verified`);
      return { name, address: params.address, success: true };
    }

    logger.error(`Failed to verify ${name}: ${errorMessage}`);
    return { name, address: params.address, success: false, error: errorMessage };
  }
}

/**
 * Verify all deployed contracts
 */
export async function verifyAllContracts(
  hre: HardhatRuntime,
  state: DeploymentState
): Promise<VerificationResult[]> {
  logger.header("CONTRACT VERIFICATION");

  const results: VerificationResult[] = [];

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 1. Verify FeeManager
  // ═══════════════════════════════════════════════════════════════════════════════════

  const feeManager = state.contracts.FeeManager;
  if (feeManager && !feeManager.verified) {
    const result = await verifyContract(hre, "FeeManager", {
      address: feeManager.address,
      constructorArguments: feeManager.constructorArgs,
      contract: "contracts/core/FeeManager.sol:FeeManager",
    });
    results.push(result);
    if (result.success) {
      markVerified(state, "FeeManager");
    }
  } else if (feeManager?.verified) {
    logger.skip("FeeManager already verified");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 2. Verify AgentRegistry
  // ═══════════════════════════════════════════════════════════════════════════════════

  const agentRegistry = state.contracts.AgentRegistry;
  if (agentRegistry && !agentRegistry.verified) {
    const result = await verifyContract(hre, "AgentRegistry", {
      address: agentRegistry.address,
      constructorArguments: agentRegistry.constructorArgs,
      contract: "contracts/core/AgentRegistry.sol:AgentRegistry",
    });
    results.push(result);
    if (result.success) {
      markVerified(state, "AgentRegistry");
    }
  } else if (agentRegistry?.verified) {
    logger.skip("AgentRegistry already verified");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 3. Verify EscrowImplementation
  // ═══════════════════════════════════════════════════════════════════════════════════

  const escrowImpl = state.contracts.EscrowImplementation;
  if (escrowImpl && !escrowImpl.verified) {
    const result = await verifyContract(hre, "EscrowImplementation", {
      address: escrowImpl.address,
      constructorArguments: escrowImpl.constructorArgs,
      contract: "contracts/escrow/EscrowImplementation.sol:EscrowImplementation",
    });
    results.push(result);
    if (result.success) {
      markVerified(state, "EscrowImplementation");
    }
  } else if (escrowImpl?.verified) {
    logger.skip("EscrowImplementation already verified");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 4. Verify EscrowFactory Implementation
  // ═══════════════════════════════════════════════════════════════════════════════════

  const factoryImpl = state.contracts.EscrowFactoryImplementation;
  if (factoryImpl && !factoryImpl.verified) {
    const result = await verifyContract(hre, "EscrowFactoryImplementation", {
      address: factoryImpl.address,
      constructorArguments: factoryImpl.constructorArgs,
      contract: "contracts/core/EscrowFactory.sol:EscrowFactory",
    });
    results.push(result);
    if (result.success) {
      markVerified(state, "EscrowFactoryImplementation");
    }
  } else if (factoryImpl?.verified) {
    logger.skip("EscrowFactoryImplementation already verified");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 5. Verify EscrowFactory Proxy
  // ═══════════════════════════════════════════════════════════════════════════════════

  const factoryProxy = state.contracts.EscrowFactory;
  if (factoryProxy && !factoryProxy.verified) {
    const result = await verifyContract(hre, "EscrowFactory (Proxy)", {
      address: factoryProxy.address,
      constructorArguments: factoryProxy.constructorArgs,
      contract: "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy",
    });
    results.push(result);
    if (result.success) {
      markVerified(state, "EscrowFactory");
    }
  } else if (factoryProxy?.verified) {
    logger.skip("EscrowFactory (Proxy) already verified");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Summary
  // ═══════════════════════════════════════════════════════════════════════════════════

  const successful = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;

  console.log();
  logger.info(`Verification complete: ${successful} successful, ${failed} failed`);

  return results;
}

/**
 * Verify a single contract by name
 */
export async function verifySingleContract(
  hre: HardhatRuntime,
  state: DeploymentState,
  contractName: keyof DeploymentState["contracts"]
): Promise<VerificationResult | null> {
  const contract = state.contracts[contractName];

  if (!contract) {
    logger.error(`Contract ${contractName} not found in deployment state`);
    return null;
  }

  if (contract.verified) {
    logger.skip(`${contractName} already verified`);
    return { name: contractName, address: contract.address, success: true };
  }

  // Map contract names to their source paths
  const contractPaths: Record<string, string> = {
    FeeManager: "contracts/core/FeeManager.sol:FeeManager",
    AgentRegistry: "contracts/core/AgentRegistry.sol:AgentRegistry",
    EscrowImplementation: "contracts/escrow/EscrowImplementation.sol:EscrowImplementation",
    EscrowFactoryImplementation: "contracts/core/EscrowFactory.sol:EscrowFactory",
    EscrowFactory: "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy",
  };

  const result = await verifyContract(hre, contractName, {
    address: contract.address,
    constructorArguments: contract.constructorArgs,
    contract: contractPaths[contractName],
  });

  if (result.success) {
    markVerified(state, contractName);
  }

  return result;
}
