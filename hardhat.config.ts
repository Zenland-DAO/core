import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  // Hardhat v3 verification configuration (hardhat-verify plugin)
  // One API key works for all Etherscan-supported chains (API v2).
  verify: {
    etherscan: {
      apiKey: configVariable("ETHERSCAN_API_KEY"),
    },
  },
  solidity: {
    profiles: {
      default: {
        version: "0.8.28",
        settings: {
          optimizer: {
            enabled: true,
            runs: 1,
            details: {
              yulDetails: {
                optimizerSteps: "u",
              },
            },
          },
          viaIR: true,
          evmVersion: "cancun",
          // storageLayout: read by test/typescript/v2/StorageLayout.test.ts (v2 spec §9). No effect on bytecode.
          outputSelection: { "*": { "*": ["storageLayout"] } },
        },
      },
      production: {
        version: "0.8.28",
        settings: {
          optimizer: {
            enabled: true,
            runs: 200,
          },
          viaIR: true,
          evmVersion: "cancun",
          outputSelection: { "*": { "*": ["storageLayout"] } },
        },
      },
    },
    npmFilesToBuild: ["@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol"],
  },
  paths: {
    sources: "./contracts",
    cache: "./cache",
    artifacts: "./artifacts",
    tests: {
      solidity: "./test/solidity",
    },
  },
  // Arbitrum and Polygon have no hardfork history in Hardhat, so an eth_call on a fork's own block fails ("No known
  // hardfork"). Both run Cancun-level EVMs; that is also the contracts' evmVersion.
  chainDescriptors: {
    42161: { name: "Arbitrum One", hardforkHistory: { cancun: { blockNumber: 0 } } },
    137: { name: "Polygon PoS", hardforkHistory: { cancun: { blockNumber: 0 } } },
    421614: { name: "Arbitrum Sepolia", hardforkHistory: { cancun: { blockNumber: 0 } } },
  },
  networks: {
    // The test build profile (Yul optimizer off) makes EscrowFactoryV2 ≈ 25 KB; the production build is ≈ 19.8 KB.
    // Test networks allow it. The real 24 KB limit is enforced where it matters: the deploy dry run and
    // DeployV2Fork deploy the production build on the fork networks below, which keep the limit.
    default: {
      type: "edr-simulated",
      allowUnlimitedContractSize: true,
    },
    hardhatMainnet: {
      type: "edr-simulated",
      chainType: "l1",
      allowUnlimitedContractSize: true,
    },
    // Ethereum mainnet fork for the fork tests in test/typescript/v2 (read-only public RPC; runs with
    // ZENLAND_FORK=1). Nothing is sent to the real chain: transactions happen in the local fork only.
    // chainId = the real chain's, so deploy/v2 (step 2c) sees the chain it plans for and EIP-712 domains match.
    ethereumFork: {
      type: "edr-simulated",
      chainType: "l1",
      chainId: 1,
      forking: {
        url: process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
      },
    },
    // L2 forks for test/typescript/v2/CrossChainGovernanceFork.test.ts (docs/v2-spec.md §15, ZENLAND_FORK=1).
    // Read-only public RPCs; transactions happen in the local fork only.
    arbitrumFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 42161,
      forking: { url: process.env.ARBITRUM_RPC_URL ?? "https://arb1.arbitrum.io/rpc" },
    },
    baseFork: {
      type: "edr-simulated",
      chainType: "op",
      chainId: 8453,
      forking: { url: process.env.BASE_RPC_URL ?? "https://mainnet.base.org" },
    },
    polygonFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 137,
      forking: { url: process.env.POLYGON_RPC_URL ?? "https://polygon.drpc.org" },
    },
    // Testnet forks for test/typescript/v2/TestnetUpgradeFork.test.ts (v2-plan F1t: T7b's factory upgrade rehearsed on
    // the live testnet stack). Read-only public RPCs; transactions happen in the local fork only.
    sepoliaFork: {
      type: "edr-simulated",
      chainType: "l1",
      chainId: 11155111,
      forking: { url: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com" },
    },
    arbitrumSepoliaFork: {
      type: "edr-simulated",
      chainType: "generic",
      chainId: 421614,
      // Arbitrum's own RPC: publicnode has pruned the state of the block a fork starts from ("historical state … not available").
      forking: { url: process.env.ARBITRUM_SEPOLIA_RPC_URL ?? "https://sepolia-rollup.arbitrum.io/rpc" },
    },
    baseSepoliaFork: {
      type: "edr-simulated",
      chainType: "op",
      chainId: 84532,
      forking: { url: process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com" },
    },
    hardhatOp: {
      type: "edr-simulated",
      chainType: "op",
      allowUnlimitedContractSize: true,
    },
    sepolia: {
      type: "http",
      chainType: "l1",
      url: configVariable("SEPOLIA_RPC_URL"),
      accounts: [configVariable("SEPOLIA_PRIVATE_KEY")],
      allowUnlimitedContractSize: true,
    },
    // Read-only networks for `hardhat verify` after the launch deploy (deploy/v2/verify-args.ts prints the commands).
    // No accounts: nothing can be sent through them.
    ethereumVerify: { type: "http", chainType: "l1", url: process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com" },
    arbitrumVerify: { type: "http", chainType: "generic", url: process.env.ARBITRUM_RPC_URL ?? "https://arb1.arbitrum.io/rpc" },
    baseVerify: { type: "http", chainType: "op", url: process.env.BASE_RPC_URL ?? "https://mainnet.base.org" },
    polygonVerify: { type: "http", chainType: "generic", url: process.env.POLYGON_RPC_URL ?? "https://polygon.drpc.org" },
    // Same, for the testnet stack (v2-plan T2c).
    sepoliaVerify: { type: "http", chainType: "l1", url: "https://ethereum-sepolia-rpc.publicnode.com" },
    arbitrumSepoliaVerify: { type: "http", chainType: "generic", url: "https://sepolia-rollup.arbitrum.io/rpc" },
    baseSepoliaVerify: { type: "http", chainType: "op", url: "https://sepolia.base.org" },
    ethereum: {
      type: "http",
      chainType: "l1",
      url: configVariable("ETHEREUM_RPC_URL"),
      accounts: [configVariable("ETHEREUM_PRIVATE_KEY")],
      allowUnlimitedContractSize: true,
    },
  },
});
