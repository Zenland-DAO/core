/**
 * @fileoverview What the v2 launch deploys on each chain (docs/v2-spec.md §10, §15.1; v2-plan Z9, Z10, Z13, Z19, Z21).
 *
 * Plain data, no network (apart from reading the launch file, below). Token values were read on-chain on 2026-12-15
 * and are read again by state.ts / check.ts before anything is planned or accepted.
 *
 * Z19 (owner 2026-12-19): mainnet gets a FRESH stack on all 4 chains (MAINNET, CHAINS) from a new deploy key, owned by
 * a new Zenland DAO made with DAOLand. Its addresses are filled in deploy/v2/mainnet-launch.json once they exist
 * (deployer = W35, the DAO = DAOLand); until then plan/send refuse (`Profile.missing`). The old mainnet profile
 * (V1_MAINNET, V1_CHAINS: the live v1 factory 0xBA2C…0129 and its upgrade) is a record only: never sent (send.ts
 * refuses `retired`), kept because test-v1.ts copies that v1 stack and the testnet stacks still use the upgrade path.
 *
 * Rules this file encodes:
 * - The factory proxy has ONE address on every chain of a profile: CREATE by the profile's deployer at
 *   `Profile.proxyNonce` (33 for the v1 deployer and the testnet copies, MAINNET_PROXY_NONCE for the fresh key). The
 *   deployer must send nothing else at that nonce or after before the proxy, or the address is lost on that chain.
 * - Escrow v2 and Erc6492Deployer have ONE address on every chain: CREATE2 through CreateX with a permissioned salt
 *   (first 20 bytes = DEPLOYER, byte 21 = 0x00 "no chain id"), same production build everywhere.
 * - Owners: Ethereum = timelock; Arbitrum/Base = alias(timelock); Polygon = FxGovernanceReceiver (deployed first).
 *   Fee treasury = the same DAO-only address (MULTICHAIN §2.1). The deployer keeps no role anywhere.
 */

import { BRIDGE, l1ToL2Alias } from "../governance/crossChain.ts";
import { readLaunch, type MainnetLaunch } from "./launch.ts";
import { getContractAddress, zeroAddress, type Address, type Hex } from "viem";

export { LAUNCH_FILE, readLaunch, type MainnetLaunch } from "./launch.ts";

/**
 * The old Zenland DAO's timelock (CreateDAO, 3 h delay): owner of the live v1 factory. Z19: it owns nothing of v2; the
 * fresh stack and every mainnet cross-chain proposal use the new DAO's timelock from mainnet-launch.json. Kept for the
 * retired V1_MAINNET profile, test-v1.ts and the fork tests that need a real timelock on Ethereum.
 */
export const TIMELOCK: Address = "0xA9790aC657BD38C8Ef2568c1642b02d2B96F20dD";
/** Its L2 alias, 0xbA8A0AC657bd38c8Ef2568C1642b02d2B96F31eE. */
export const TIMELOCK_ALIAS: Address = l1ToL2Alias(TIMELOCK);

/**
 * The v1 deployer: made the live Ethereum factory at nonce 33. Z19: it deploys nothing in v2 (the fresh stack has its
 * own key, MAINNET.deployer); still the default deployer of loadRelease() and of the retired V1_MAINNET profile.
 */
export const DEPLOYER: Address = "0x2dEed2ebE9c1F177a541744C45c500F872D3aD8a";
/** The live v1 factory proxy on Ethereum since 2026-02-24 (never upgraded: Z19). */
export const FACTORY_PROXY: Address = "0xBA2C6322Fd59E2703A28D82Db572950297600129";
export const FACTORY_PROXY_NONCE = 33;

/** CreateX (pcaversaccio/createx). Its runtime code hash was the same on all 4 chains on 2026-12-15. */
export const CREATEX: Address = "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed";
export const CREATEX_CODEHASH: Hex = "0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f";

/** Last 11 bytes of each CreateX salt. Changing one changes that contract's address on every chain. */
export const SALT_ID = {
    Erc6492Deployer: 1n,
    EscrowImplementationV2: 2n,
} as const;

export const V2_VERSION = 2n;
export const DAY = 86_400n;
/** Factory default for agentResponseTime (EscrowFactory DEFAULT_AGENT_RESPONSE_TIME). */
export const AGENT_RESPONSE_TIME = 7n * DAY;

export interface TokenConfig {
    symbol: string;
    address: Address;
    decimals: number;
    /** In token units. Same values as Ethereum's FeeManager today ($1 minimum, 1 %, $0.50–$50). */
    minimum: bigint;
    feeBps: bigint;
    minFee: bigint;
    maxFee: bigint;
}

/** Ethereum's FeeManager values (read on-chain 2026-12-15) for a 6-decimal stablecoin. */
function usd6(symbol: string, address: Address): TokenConfig {
    return { symbol, address, decimals: 6, minimum: 1_000_000n, feeBps: 100n, minFee: 500_000n, maxFee: 50_000_000n };
}

export type MainnetChainName = "ethereum" | "arbitrum" | "base" | "polygon";
export type TestnetChainName = "sepolia" | "arbitrumSepolia" | "baseSepolia";
/** The F3 rehearsal's chains (v2-plan F3): the same testnets, the fresh stack under a DAOLand-made test DAO. */
export type F3ChainName = "sepoliaF3" | "arbitrumSepoliaF3" | "baseSepoliaF3";
export type ChainName = MainnetChainName | TestnetChainName | F3ChainName;

/**
 * Who deploys and who owns, for one set of chains: mainnet's, or the testnet launch's copy of it (v2-plan T2, Z16).
 * plan.ts, state.ts, check.ts and send.ts read everything deployer- and DAO-specific from here, so the testnet launch
 * runs the very code the mainnet launch will.
 */
export interface Profile {
    name: "mainnet" | "testnet";
    /** Sends every transaction of the plan; its nonce 33 is the factory proxy on every chain of the profile. */
    deployer: Address;
    factoryProxy: Address;
    /** The DAO timelock on the Ethereum-side chain: owner there, root owner of Polygon's receiver. */
    timelock: Address;
    /** Owner on Arbitrum- and Base-style chains (the timelock's L2 alias). */
    timelockAlias: Address;
    governor: Address;
    /**
     * Proposes and votes the v2 upgrade (proposal.ts, govern.ts): a holder with at least the governor's threshold of
     * votes. Mainnet: the v1 deployer. Testnet: TEST_VOTER, a test key (Z17), so govern.ts sends all four calls there.
     */
    proposer: Address;
    /** Nonce of the deployer's CREATE that is the factory proxy on every chain of the profile. */
    proxyNonce: number;
    /** FeeManager build fresh chains deploy: FeeManagerV2 (can't be renounced, D23) from Z21 on. */
    feeManager: "FeeManager" | "FeeManagerV2";
    /** DAO token AgentRegistryV2 stakes (Ethereum-side chain). */
    daoToken: Address;
    /** "upgrade" chains only: the Ethereum-side contracts the upgrade keeps (the live v1 stack or its testnet copy). */
    ethereum?: { feeManager: Address; agentRegistryV1: Address; escrowV1: Address; factoryImplV1: Address; daoToken: Address };
    /** Set = never send with this profile (send.ts refuses); the reason. */
    retired?: string;
    /** Launch values not known yet (mainnet-launch.json): planning and sending refuse while any is missing. */
    missing?: string[];
    /** Folder under deploy/deployments/ that send.ts writes `<chain>-v2.json` to ("" = deploy/deployments itself). */
    deploymentsDir: string;
}

export interface ChainConfig {
    name: ChainName;
    profile: Profile;
    chainId: number;
    /** Public read-only RPC (env override `<NAME>_RPC_URL`). */
    rpc: string;
    nativeSymbol: string;
    /**
     * "upgrade": Ethereum. The proxy exists; the deployer only deploys escrow v2, Erc6492Deployer, the factory
     *            implementation and AgentRegistryV2; the DAO proposal (step 9) does the upgrade.
     * "fresh":   new chain. Everything, ending with the proxy at nonce 33.
     */
    mode: "upgrade" | "fresh";
    /** Owner of the factory proxy and FeeManager, and the fee treasury. Polygon: filled in from the receiver. */
    owner: Address | "fx-receiver";
    sellerAcceptTime: bigint;
    tokens: TokenConfig[];
    /** Deployer nonces below this were used before v2 (Ethereum: v1 and other work). state.ts scans from here. */
    scanFromNonce: number;
    /** Polygon only: FxChild, the only caller FxGovernanceReceiver accepts. */
    fxChild?: Address;
    /** "fresh" chain that also deploys AgentRegistryV2(timelock, DAO token, its FeeManager): Ethereum in Z19. */
    agentRegistry?: boolean;
}

/** AgentRegistryV2 goes on this chain: the Ethereum-side chain of either path. */
export function deploysRegistry(chain: ChainConfig): boolean {
    return chain.mode === "upgrade" || !!chain.agentRegistry;
}

/** Ethereum contracts that stay (deploy/deployments/ethereum.json, on-chain). */
export const ETHEREUM_EXISTING = {
    feeManager: "0x14f582bd5dDbc3E8416B9D3A9e5f0d3b6CE4206f",
    agentRegistryV1: "0x3406c744958b182D6EdD2615Ff9E53f0fbC60802",
    escrowV1: "0xCD982ee65c573Aa45A4A41C57b3f60b68bE3d9AA",
    factoryImplV1: "0x5f2e840875B10315e4b09Fc40a48b37e1b960eC7",
    daoToken: "0xa6bE5AE3bC634cF44439845365a01c2Cd705F32D",
} as const satisfies Record<string, Address>;

/**
 * The Zenland DAO's governor on Ethereum (a CreateDAO `DAOGovernor` clone; read 2026-12-16): proposes to the timelock
 * above. Timestamp clock, voting delay 3 h, voting period 3 days, threshold = quorum = 1,000,000 ZEN (1 %), timelock 3 h.
 */
export const GOVERNOR: Address = "0x21D329b01BE3669e2501F1c6c964EB5464d36DB6";

/** Retired by Z19: the old DAO's upgrade of the live factory. A record; send.ts refuses it. */
export const V1_MAINNET: Profile = {
    name: "mainnet",
    deployer: DEPLOYER,
    factoryProxy: FACTORY_PROXY,
    timelock: TIMELOCK,
    timelockAlias: TIMELOCK_ALIAS,
    governor: GOVERNOR,
    proposer: DEPLOYER,
    proxyNonce: FACTORY_PROXY_NONCE,
    feeManager: "FeeManager",
    daoToken: ETHEREUM_EXISTING.daoToken,
    ethereum: ETHEREUM_EXISTING,
    deploymentsDir: "",
    retired: "Z19 (owner 2026-12-19): the live v1 factory is never upgraded; mainnet gets a fresh stack (CHAINS)",
};

/** Retired by Z19 (see V1_MAINNET): the upgrade plan for the live factory and the new chains at 0xBA2C…0129. */
export const V1_CHAINS: Record<MainnetChainName, ChainConfig> = {
    ethereum: {
        name: "ethereum",
        profile: V1_MAINNET,
        chainId: 1,
        rpc: process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
        nativeSymbol: "ETH",
        mode: "upgrade",
        owner: TIMELOCK,
        sellerAcceptTime: 3600n, // Z13: Ethereum keeps 1 hour (ZIP-002)
        tokens: [
            usd6("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"),
            usd6("USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7"),
        ],
        scanFromNonce: 123, // the deployer's nonce on 2026-12-15
    },
    arbitrum: {
        name: "arbitrum",
        profile: V1_MAINNET,
        chainId: 42161,
        rpc: process.env.ARBITRUM_RPC_URL ?? "https://arb1.arbitrum.io/rpc",
        nativeSymbol: "ETH",
        mode: "fresh",
        owner: TIMELOCK_ALIAS,
        sellerAcceptTime: 7n * DAY, // Z13
        tokens: [
            usd6("USDC", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"), // native Circle USDC
            usd6("USD₮0", "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9"),
        ],
        scanFromNonce: 0,
    },
    base: {
        name: "base",
        profile: V1_MAINNET,
        chainId: 8453,
        rpc: process.env.BASE_RPC_URL ?? "https://mainnet.base.org",
        nativeSymbol: "ETH",
        mode: "fresh",
        owner: TIMELOCK_ALIAS,
        sellerAcceptTime: 7n * DAY,
        tokens: [usd6("USDC", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")], // Z10: Base USDC only
        scanFromNonce: 0, // nonces 0–2 were used before v2 (none of them created anything state.ts recognises)
    },
    polygon: {
        name: "polygon",
        profile: V1_MAINNET,
        chainId: 137,
        rpc: process.env.POLYGON_RPC_URL ?? "https://polygon.drpc.org",
        nativeSymbol: "POL",
        mode: "fresh",
        owner: "fx-receiver",
        sellerAcceptTime: 7n * DAY,
        tokens: [
            usd6("USDC", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"), // native Circle USDC only (Z9), no USDC.e
            usd6("USDT0", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F"),
        ],
        scanFromNonce: 0,
        fxChild: BRIDGE.polygonFxChild,
    },
};


// ─────────────────────────────── the fresh mainnet stack (Z19, Z21) ───────────────────────────────

/**
 * The fresh key's proxy nonce on all 4 chains. Ethereum and Polygon need 8 transactions before it (nonces 0–7), so 10
 * leaves two spare nonces; the rest are empty self-transfers.
 */
export const MAINNET_PROXY_NONCE = 10;

/** The fresh mainnet profile for a launch file. Missing values become the zero address and are listed in `missing`. */
export function mainnetProfile(launch: MainnetLaunch): Profile {
    const missing = (Object.keys(launch) as (keyof MainnetLaunch)[]).filter((k) => k !== "governor" && launch[k] === null);
    const deployer = launch.deployer ?? zeroAddress;
    const timelock = launch.timelock ?? zeroAddress;
    return {
        name: "mainnet",
        deployer,
        factoryProxy: getContractAddress({ from: deployer, nonce: BigInt(MAINNET_PROXY_NONCE) }),
        timelock,
        timelockAlias: l1ToL2Alias(timelock),
        governor: launch.governor ?? zeroAddress,
        proposer: zeroAddress, // Z19: the new DAO's votes are made by hand, not by proposal.ts/govern.ts
        proxyNonce: MAINNET_PROXY_NONCE,
        feeManager: "FeeManagerV2",
        daoToken: launch.daoToken ?? zeroAddress,
        deploymentsDir: "mainnet-v2",
        missing: missing.length ? missing : undefined,
    };
}

export const MAINNET: Profile = mainnetProfile(readLaunch());

/** The fresh stack's chains (Z19): every chain "fresh", the same tokens and accept times as V1_CHAINS. */
export function mainnetChains(profile: Profile): Record<MainnetChainName, ChainConfig> {
    const fresh = (c: ChainConfig, owner: ChainConfig["owner"], extra: Partial<ChainConfig> = {}): ChainConfig => ({
        ...c,
        profile,
        mode: "fresh",
        owner,
        scanFromNonce: 0,
        ...extra,
    });
    return {
        ethereum: fresh(V1_CHAINS.ethereum, profile.timelock, { agentRegistry: true }),
        arbitrum: fresh(V1_CHAINS.arbitrum, profile.timelockAlias),
        base: fresh(V1_CHAINS.base, profile.timelockAlias),
        polygon: fresh(V1_CHAINS.polygon, "fx-receiver"),
    };
}

export const CHAINS: Record<MainnetChainName, ChainConfig> = mainnetChains(MAINNET);

/** AgentRegistryV2 values its constructor sets (spec §14); check.ts reads them back. */
export const REGISTRY_V2_DEFAULTS = {
    minStablecoinStake: 10n ** 18n,
    minDaoTokenStake: 100n * 10n ** 18n,
    maxAssignmentFeeBps: 1000n,
    maxDisputeFeeBps: 1000n,
    mavMultiplier: 20n,
    unstakeCooldown: 30n * DAY,
} as const;

/**
 * The values the Ethereum AgentRegistryV2 has after step 9's proposal: the v1 registry's live values, read on
 * 2026-12-16 (`getParameters()` of 0x3406…0802). The DAO raised v1's minimum stablecoin stake from the constructor's $1
 * to $10, so the new registry starts with the rules agents have today. The plan's DAO actions set every value that
 * differs from REGISTRY_V2_DEFAULTS; proposal.ts refuses if v1's live values moved since (update this, then rebuild).
 */
export const REGISTRY_V2_LAUNCH = {
    minStablecoinStake: 10n * 10n ** 18n,
    minDaoTokenStake: 100n * 10n ** 18n,
    maxAssignmentFeeBps: 1000n,
    maxDisputeFeeBps: 1000n,
    mavMultiplier: 20n,
    unstakeCooldown: 30n * DAY,
} as const;

/** Registry parameter → its setter in AgentRegistryV2 (same order as `getParameters()`). */
export const REGISTRY_SETTERS = {
    minStablecoinStake: "setMinStablecoinStake(uint256)",
    minDaoTokenStake: "setMinDaoTokenStake(uint256)",
    maxAssignmentFeeBps: "setMaxAssignmentFeeBps(uint256)",
    maxDisputeFeeBps: "setMaxDisputeFeeBps(uint256)",
    mavMultiplier: "setMavMultiplier(uint256)",
    unstakeCooldown: "setUnstakeCooldown(uint256)",
} as const satisfies Record<keyof typeof REGISTRY_V2_LAUNCH, string>;


// ─────────────────────────────── testnet launch (v2-plan T2, Z16) ───────────────────────────────

/**
 * The first testnet launch (T1/T2, 2026-12-17), kept as a record and left as it is (owner 2026-12-17, Z17): its test
 * DAO's 10 M voting share sits with a copied mainnet address, so no test key can vote there. Its deploy key made the factory
 * 0xE2cC…Aa00 on all three testnets (deploy/deployments/testnet-launch/).
 */
export const TESTNET_1 = {
    deployer: "0x124289e72687014dc575918C978aF5C87D34349E",
    dao: {
        token: "0x56d1A0aFAEDa7D10d19BB160517bb41FE5641F5F",
        governor: "0x0BF49ac4F118d8f40FC56e9C865991f670B11d1e",
        timelock: "0x5B2f1B8b3170E7D4A9654FF3ff17b894d187e9B2",
    },
} as const satisfies { deployer: Address; dao: Record<string, Address> };

/**
 * The second testnet launch (T1b/T2b, 2026-12-17), kept as a record and left as it is (owner 2026-12-18, Z18): test DAO
 * 2 copied mainnet's timings, so a vote took 3 days. Its deploy key made the factory 0xAeA4…820E on all three testnets
 * (deploy/deployments/testnet-launch-2/).
 */
export const TESTNET_2 = {
    deployer: "0xfB89a137dbC6317a9134413777669cAfa29D2DcF",
    dao: {
        token: "0xB23079652b11ca6A83cb262a64ca42fb6cE933A9",
        governor: "0x17aa0694E53f3FE3a8f3e1418262C12b84FB68Dc",
        timelock: "0x1F7B6C13455ae33581d27DA0d4cAa833bA1f35eF",
    },
} as const satisfies { deployer: Address; dao: Record<string, Address> };

/**
 * The testnet launch's deploy key (v2-plan T2c, Z18). Testnets only. It plays mainnet's deployer:
 * nonces 0–43 on Sepolia are the copy of mainnet's v1 stack (test-v1.ts, proxy at nonce 33 as on mainnet), then the
 * same 4 v2 transactions as Ethereum's; on Arbitrum Sepolia and Base Sepolia nonce 33 is the v2 proxy, so the factory
 * has one address on all three.
 */
export const TESTNET_DEPLOYER: Address = "0x43095a35f6374545668F356CF9de0897e9c2Ae72";
const testnetCreate = (nonce: number): Address => getContractAddress({ from: TESTNET_DEPLOYER, nonce: BigInt(nonce) });

/**
 * Test DAO 3 on Sepolia (step T1c, Z18, deploy/deployments/sepolia-test-dao-3.json): the one the testnet launch uses.
 * Mainnet's settings except the timings: 60 s voting delay, 300 s vote, 60 s timelock (test-dao.ts FAST_TIMINGS).
 */
export const TEST_DAO = {
    token: "0xA1E47910fa48073d69AC54C65CAE5968A38fEC22",
    governor: "0x18C82c0a96B381bbFd6d3AE15A6e184B457cB536",
    timelock: "0x80501335B8A58000C7fBd077eFA67ff057E6D0b1",
} as const satisfies Record<string, Address>;

/** The largest holder of the v1 DAO's token: 10,000,000 tZEN in test DAO 1. TEST_VOTER takes its place in later copies. */
export const LARGEST_V1_HOLDER: Address = "0xf112d64F1d38FcE0B83fa0df5899406295666537";

/**
 * Test DAO 2's and 3's voting wallet (Z17): a test key, in
 * LARGEST_V1_HOLDER's place with its 10,000,000 tZEN, self-delegated. Alone it passes the threshold (1 M) and the
 * quorum (1 %, and 8 % after the hub's vote 1), so the run proposes and votes T3 with it, and the hub run its votes.
 */
export const TEST_VOTER: Address = "0x7b7844c49A5DdB3ba486828b8A736C6aC45A744a";

/**
 * Nonces of the Sepolia v1 copy (test-v1.ts): fillers 0–28, then mainnet's order at mainnet's nonces: FeeManager 29,
 * AgentRegistry 30, EscrowImplementation 31, EscrowFactory implementation 32, proxy 33; settings and ownership
 * hand-over 34–43. test-v1.ts refuses a plan of any other length.
 */
export const TESTNET_V1_NONCES = 44;

export const TESTNET: Profile = {
    name: "testnet",
    deployer: TESTNET_DEPLOYER,
    factoryProxy: testnetCreate(FACTORY_PROXY_NONCE),
    timelock: TEST_DAO.timelock,
    timelockAlias: l1ToL2Alias(TEST_DAO.timelock),
    governor: TEST_DAO.governor,
    proposer: TEST_VOTER,
    proxyNonce: FACTORY_PROXY_NONCE,
    feeManager: "FeeManager", // T2c's stacks were made before FeeManagerV2 (Z21)
    daoToken: TEST_DAO.token,
    ethereum: {
        feeManager: testnetCreate(29),
        agentRegistryV1: testnetCreate(30),
        escrowV1: testnetCreate(31),
        factoryImplV1: testnetCreate(32),
        daoToken: TEST_DAO.token,
    },
    deploymentsDir: "testnet-launch-3",
};

/** Circle's test USDC (faucet.circle.com): the only token on the testnet launch's chains. */
function circleTestUsdc(address: Address): TokenConfig {
    return usd6("USDC", address);
}

export const TESTNET_CHAINS: Record<TestnetChainName, ChainConfig> = {
    sepolia: {
        name: "sepolia",
        profile: TESTNET,
        chainId: 11155111,
        rpc: process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com",
        nativeSymbol: "ETH",
        mode: "upgrade", // Ethereum's path: the v1 copy exists, the test DAO votes the upgrade (step T3)
        owner: TEST_DAO.timelock,
        sellerAcceptTime: 3600n, // as Ethereum (ZIP-002)
        tokens: [circleTestUsdc("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238")],
        scanFromNonce: TESTNET_V1_NONCES,
    },
    arbitrumSepolia: {
        name: "arbitrumSepolia",
        profile: TESTNET,
        chainId: 421614,
        rpc: process.env.ARBITRUM_SEPOLIA_RPC_URL ?? "https://arbitrum-sepolia-rpc.publicnode.com",
        nativeSymbol: "ETH",
        mode: "fresh",
        owner: TESTNET.timelockAlias,
        sellerAcceptTime: 7n * DAY,
        tokens: [circleTestUsdc("0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d")],
        scanFromNonce: 0,
    },
    baseSepolia: {
        name: "baseSepolia",
        profile: TESTNET,
        chainId: 84532,
        rpc: process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com",
        nativeSymbol: "ETH",
        mode: "fresh",
        owner: TESTNET.timelockAlias,
        sellerAcceptTime: 7n * DAY,
        tokens: [circleTestUsdc("0x036CbD53842c5426634e7929541eC2318f3dCF7e")],
        scanFromNonce: 0,
    },
};


// ─────────────────────────────── F3: Z19's launch rehearsed on the testnets ───────────────────────────────

/**
 * v2-plan F3 (owner OK 2026-12-22): the fresh stack of Z19 (MAINNET's code path: every chain "fresh", proxy at
 * MAINNET_PROXY_NONCE, FeeManagerV2, AgentRegistryV2 on the Ethereum-side chain) on Sepolia, Arbitrum Sepolia and Base
 * Sepolia, owned by a test DAO made with DAOLand's toolkit factory on Sepolia (f3.ts `dao`), as runbook L2–L7 will be on
 * mainnet. Its values live in deploy/v2/testnet-f3-launch.json (same shape as mainnet-launch.json); plan and send refuse
 * while one is null. The T2c stack (TESTNET) and new.zen.land are not touched.
 */
export const F3_LAUNCH_FILE: string = new URL("./testnet-f3-launch.json", import.meta.url).pathname;

/**
 * The F3 DAO's creator (a test key): it
 * plays the owner of runbook L2, makes the DAO, gets DAOLand's 1 % creator share and proposes and votes L7 alone.
 */
export const F3_CREATOR: Address = "0xB43Df8ef98aAD038C30247629bD53EF19628Fb7e";

/** The F3 rehearsal's profile: mainnetProfile's rules, a testnet name, its own records folder and proposer. */
export function f3Profile(launch: MainnetLaunch): Profile {
    return { ...mainnetProfile(launch), name: "testnet", proposer: F3_CREATOR, deploymentsDir: "testnet-f3" };
}

export const F3: Profile = f3Profile(readLaunch(F3_LAUNCH_FILE));

/** The fresh stack's chains for a profile on the testnets: Sepolia plays Ethereum (registry, 1 h accept time). */
export function f3Chains(profile: Profile): Record<F3ChainName, ChainConfig> {
    const fresh = (c: ChainConfig, name: F3ChainName, owner: Address, extra: Partial<ChainConfig> = {}): ChainConfig => ({
        ...c,
        name,
        profile,
        mode: "fresh",
        owner,
        scanFromNonce: 0,
        ...extra,
    });
    return {
        sepoliaF3: fresh(TESTNET_CHAINS.sepolia, "sepoliaF3", profile.timelock, { agentRegistry: true }),
        arbitrumSepoliaF3: fresh(TESTNET_CHAINS.arbitrumSepolia, "arbitrumSepoliaF3", profile.timelockAlias),
        baseSepoliaF3: fresh(TESTNET_CHAINS.baseSepolia, "baseSepoliaF3", profile.timelockAlias),
    };
}

export const F3_CHAINS: Record<F3ChainName, ChainConfig> = f3Chains(F3);

/** Mainnet chain ids: the testnet profile's key never signs on them (send.ts, test-v1.ts refuse). */
export const MAINNET_CHAIN_IDS: ReadonlySet<number> = new Set(Object.values(V1_CHAINS).map((c) => c.chainId));

export function chainByName(name: string): ChainConfig {
    const all = { ...CHAINS, ...TESTNET_CHAINS, ...F3_CHAINS } as Record<string, ChainConfig>;
    const c = all[name];
    if (!c) throw new Error(`unknown chain "${name}" (one of: ${Object.keys(all).join(", ")})`);
    return c;
}
