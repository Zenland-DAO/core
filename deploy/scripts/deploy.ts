/**
 * @file Main deployment script for Zenland V2 Escrow System
 * @description Orchestrates the full deployment, configuration, and verification
 * 
 * Usage:
 *   npx hardhat run deploy/scripts/deploy.ts --build-profile production --network sepolia
 * 
 * Options (via environment variables):
 *   SKIP_VERIFY=true     - Skip contract verification
 *   VERIFY_ONLY=true     - Only run verification (no deployment)
 *   CONFIGURE_ONLY=true  - Only run configuration (no deployment)
 */

import { network } from "hardhat";
import type { Address } from "viem";
import hre from "hardhat";
import { verifyContract } from "@nomicfoundation/hardhat-verify/verify";
import { getNetworkConfig, isLocalNetwork } from "../config/index.js";
import {
  logger,
  loadState,
  saveState,
  getDeployedContracts,
  getDeployedAddress,
  isDeployed,
  updateConfiguration,
  addWhitelistedToken,
  deployFeeManager,
  deployAgentRegistry,
  deployEscrowImplementation,
  deployEscrowFactory,
  getContractAt,
  waitForTx,
  verifyAllContracts,
  type DeployerContext,
} from "../helpers/index.js";

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    MAIN SCRIPT
// ═══════════════════════════════════════════════════════════════════════════════════════

async function main() {
  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 1: Initialize context
  // ═══════════════════════════════════════════════════════════════════════════════════

  const { viem, networkName } = await network.connect();
  const publicClient = await viem.getPublicClient();
  const [walletClient] = await viem.getWalletClients();
  const deployer = walletClient.account.address;
  const chainId = await publicClient.getChainId();

  // Get network config
  const config = getNetworkConfig(networkName);

  // Load or create deployment state
  const state = loadState(networkName, chainId, deployer);

  // Create deployer context
  const ctx: DeployerContext = {
    viem,
    publicClient,
    walletClient,
    deployer,
  };

  // Log deployment info
  logger.header("ZENLAND V2 ESCROW DEPLOYMENT");
  logger.keyValue("Network", networkName);
  logger.keyValue("Chain ID", chainId.toString());
  logger.keyValue("Deployer", deployer);
  logger.keyValue("Treasury", config.treasury);
  logger.keyValue("DAO Token", config.daoToken);
  console.log();

  // Check for special modes
  const skipVerify = process.env.SKIP_VERIFY === "true";
  const verifyOnly = process.env.VERIFY_ONLY === "true";
  const configureOnly = process.env.CONFIGURE_ONLY === "true";

  if (verifyOnly) {
    logger.info("Running in VERIFY_ONLY mode");
    await runVerification(state, networkName);
    return;
  }

  if (configureOnly) {
    logger.info("Running in CONFIGURE_ONLY mode");
    await runConfiguration(ctx, state, config);
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 2: Deploy contracts
  // ═══════════════════════════════════════════════════════════════════════════════════

  await runDeployment(ctx, state, config);

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 3: Configure contracts
  // ═══════════════════════════════════════════════════════════════════════════════════

  await runConfiguration(ctx, state, config);

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 4: Verify contracts (if not local network)
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!skipVerify && !isLocalNetwork(networkName)) {
    await runVerification(state, networkName);
  } else if (skipVerify) {
    logger.info("Skipping verification (SKIP_VERIFY=true)");
  } else if (isLocalNetwork(networkName)) {
    logger.info("Skipping verification (local network)");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // Step 5: Print summary
  // ═══════════════════════════════════════════════════════════════════════════════════

  const contracts = getDeployedContracts(state);
  logger.summary(contracts, config.explorerUrl);

  logger.success("Deployment complete!");
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  DEPLOYMENT
// ═══════════════════════════════════════════════════════════════════════════════════════

async function runDeployment(
  ctx: DeployerContext,
  state: ReturnType<typeof loadState>,
  config: ReturnType<typeof getNetworkConfig>
) {
  logger.header("DEPLOYING CONTRACTS");

  const totalSteps = 4;
  let currentStep = 0;

  // 1. Deploy FeeManager
  currentStep++;
  logger.step(currentStep, totalSteps, "FeeManager");
  await deployFeeManager(ctx, state, config);

  // 2. Deploy AgentRegistry
  currentStep++;
  logger.step(currentStep, totalSteps, "AgentRegistry");
  await deployAgentRegistry(ctx, state, config);

  // 3. Deploy EscrowImplementation
  currentStep++;
  logger.step(currentStep, totalSteps, "EscrowImplementation");
  await deployEscrowImplementation(ctx, state);

  // 4. Deploy EscrowFactory (impl + proxy)
  currentStep++;
  logger.step(currentStep, totalSteps, "EscrowFactory (UUPS Proxy)");
  await deployEscrowFactory(ctx, state, config);

  logger.success("All contracts deployed!");
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════════════

async function runConfiguration(
  ctx: DeployerContext,
  state: ReturnType<typeof loadState>,
  config: ReturnType<typeof getNetworkConfig>
) {
  logger.header("CONFIGURING CONTRACTS");

  // Get contract addresses
  const factoryAddress = getDeployedAddress(state, "EscrowFactory");
  const agentRegistryAddress = getDeployedAddress(state, "AgentRegistry");
  const feeManagerAddress = getDeployedAddress(state, "FeeManager");
  const escrowImplAddress = getDeployedAddress(state, "EscrowImplementation");

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 1. Set Factory address in AgentRegistry
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!state.configuration.factorySetInRegistry) {
    logger.config("Setting EscrowFactory address in AgentRegistry");

    const agentRegistry = await getContractAt(ctx, "AgentRegistry", agentRegistryAddress) as any;
    const tx = await agentRegistry.write.setEscrowFactory([factoryAddress]);

    await waitForTx(ctx, tx, "AgentRegistry.setEscrowFactory()");
    updateConfiguration(state, "factorySetInRegistry", true);
  } else {
    logger.skip("Factory already set in AgentRegistry");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 2. Register EscrowImplementation in Factory
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!state.configuration.implementationRegistered) {
    logger.config("Registering EscrowImplementation (version 1)");

    const factory = await getContractAt(ctx, "EscrowFactory", factoryAddress) as any;
    const tx = await factory.write.registerImplementation([1n, escrowImplAddress]);

    await waitForTx(ctx, tx, "EscrowFactory.registerImplementation(1)");
    updateConfiguration(state, "implementationRegistered", true);
  } else {
    logger.skip("Implementation already registered");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 3. Set default version in Factory
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!state.configuration.defaultVersionSet) {
    logger.config("Setting default version to 1");

    const factory = await getContractAt(ctx, "EscrowFactory", factoryAddress) as any;
    const tx = await factory.write.setDefaultVersion([1n]);

    await waitForTx(ctx, tx, "EscrowFactory.setDefaultVersion(1)");
    updateConfiguration(state, "defaultVersionSet", true);
  } else {
    logger.skip("Default version already set");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 3.5 Set implementation semver metadata (optional)
  // ═══════════════════════════════════════════════════════════════════════════════════

  if (!state.configuration.implementationSemverSet) {
    logger.config('Setting EscrowImplementation semver for version 1 → "1.0.0"');

    const factory = await getContractAt(ctx, "EscrowFactory", factoryAddress) as any;
    const currentOwner = await factory.read.owner();

    // If ownership was already transferred (e.g. older deployments), don't hard-fail.
    // The timelock can still set this via governance later.
    if ((currentOwner as string).toLowerCase() !== (ctx.deployer as string).toLowerCase()) {
      logger.warn(
        `Skipping semver set: EscrowFactory owner is ${currentOwner}, deployer is ${ctx.deployer}`
      );
      updateConfiguration(state, "implementationSemverSet", true);
    } else {
      try {
        const tx = await factory.write.setImplementationSemver([1n, "1.0.0"]);
        await waitForTx(ctx, tx, "EscrowFactory.setImplementationSemver(1, 1.0.0)");
      } catch (err: any) {
        // Backward-compat: existing deployments may still be running an older
        // EscrowFactory implementation without this method. We don't want to
        // block configuration/ownership transfer in that case.
        logger.warn(
          `Failed to set implementation semver (safe to ignore on old deployments): ${
            err?.shortMessage ?? err?.message ?? err
          }`
        );
      }

      updateConfiguration(state, "implementationSemverSet", true);
    }
  } else {
    logger.skip("Implementation semver already set");
  }

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 4. Whitelist tokens in FeeManager
  // ═══════════════════════════════════════════════════════════════════════════════════

  const feeManager = await getContractAt(ctx, "FeeManager", feeManagerAddress) as any;

  for (const [symbol, tokenConfig] of Object.entries(config.tokens)) {
    if (state.configuration.tokensWhitelisted.includes(symbol)) {
      logger.skip(`${symbol} already whitelisted`);
      continue;
    }

    logger.config(`Whitelisting ${symbol}`, tokenConfig.address);

    const tx = await feeManager.write.addWhitelistedToken([
      tokenConfig.address,
      tokenConfig.minimum,
      tokenConfig.feeBps,
      tokenConfig.minFee,
      tokenConfig.maxFee,
    ]);

    await waitForTx(ctx, tx, `FeeManager.addWhitelistedToken(${symbol})`);
    addWhitelistedToken(state, symbol);
  }

  logger.success("Configuration complete!");

  // ═══════════════════════════════════════════════════════════════════════════════════
  // 5. Transfer ownership to DAO timelock (optional)
  // ═══════════════════════════════════════════════════════════════════════════════════

  const daoTimelock = config.daoTimelock;

  if (!daoTimelock || daoTimelock === "0x0000000000000000000000000000000000000000") {
    logger.skip("No daoTimelock configured - skipping ownership transfers");
    return;
  }

  async function transferOwnershipIfNeeded(
    label: string,
    contract: any,
    flag:
      | "feeManagerOwnershipTransferred"
      | "agentRegistryOwnershipTransferred"
      | "factoryOwnershipTransferred",
    waitLabel: string
  ) {
    if (state.configuration[flag]) {
      logger.skip(`${label} ownership already transferred`);
      return;
    }

    logger.config(`Transferring ${label} ownership to DAO Timelock`, daoTimelock);
    const currentOwner = await contract.read.owner();
    if ((currentOwner as string).toLowerCase() !== daoTimelock.toLowerCase()) {
      const tx = await contract.write.transferOwnership([daoTimelock]);
      await waitForTx(ctx, tx, waitLabel);
    }

    updateConfiguration(state, flag, true);
  }

  const agentRegistry = await getContractAt(ctx, "AgentRegistry", agentRegistryAddress) as any;
  const factory = await getContractAt(ctx, "EscrowFactory", factoryAddress) as any;

  await transferOwnershipIfNeeded(
    "FeeManager",
    feeManager,
    "feeManagerOwnershipTransferred",
    "FeeManager.transferOwnership(daoTimelock)"
  );

  await transferOwnershipIfNeeded(
    "AgentRegistry",
    agentRegistry,
    "agentRegistryOwnershipTransferred",
    "AgentRegistry.transferOwnership(daoTimelock)"
  );

  await transferOwnershipIfNeeded(
    "EscrowFactory",
    factory,
    "factoryOwnershipTransferred",
    "EscrowFactory.transferOwnership(daoTimelock)"
  );
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                  VERIFICATION
// ═══════════════════════════════════════════════════════════════════════════════════════

async function runVerification(
  state: ReturnType<typeof loadState>,
  networkName: string
) {
  logger.info("Waiting 30 seconds before verification to allow Etherscan indexing...");
  await new Promise((resolve) => setTimeout(resolve, 30000));

  // Hardhat v3 doesn't expose `hre.run()`.
  // Instead, use the programmatic API from @nomicfoundation/hardhat-verify.
  // We keep verifyAllContracts() for sequencing / state bookkeeping, but we
  // provide a minimal adapter with a `run()` method that maps `verify:verify`
  // invocations to `verifyContract()`.
  const hreRuntime = {
    run: async (_task: string, params: Record<string, unknown>) => {
      const { address, constructorArguments, contract } = params as any;
      await verifyContract(
        {
          address,
          constructorArgs: constructorArguments ?? [],
          contract,
          provider: "etherscan",
        },
        hre as any
      );
    },
  };

  await verifyAllContracts(hreRuntime as any, state);
}

// ═══════════════════════════════════════════════════════════════════════════════════════
//                                    EXECUTE
// ═══════════════════════════════════════════════════════════════════════════════════════

main().catch((error) => {
  logger.error(`Deployment failed: ${error.message}`);
  console.error(error);
  process.exit(1);
});
