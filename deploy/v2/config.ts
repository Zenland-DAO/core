/**
 * @fileoverview What the v2 deploy tools put on each chain (docs/v2-spec.md).
 *
 * Plain data, no network (apart from reading the launch file, below). Token values were read on-chain on 2026-12-15
 * and are read again by state.ts / check.ts before anything is planned or accepted.
 *
 * Mainnet gets a FRESH stack on every chain (MAINNET, CHAINS) from a deploy key used for nothing else, owned by the
 * Zenland DAO on Ethereum. The deployer's and the DAO's addresses are in deploy/v2/mainnet-launch.json; while one is
 * missing, plan and send refuse (`Profile.missing`). The v1 mainnet profile (V1_MAINNET, V1_CHAINS: the v1 factory
 * 0xBA2C…0129 and a plan to upgrade it) is a record only: send.ts refuses it (`retired`). It is kept because test-v1.ts
 * copies that v1 stack and one testnet stack still uses the upgrade path.
 *
 * Rules this file encodes:
 * - The factory proxy has ONE address on every chain of a profile: CREATE by the profile's deployer at
 *   `Profile.proxyNonce` (33 for the v1 deployer and the testnet copies, MAINNET_PROXY_NONCE for the fresh key). The
 *   deployer must send nothing else at that nonce or after before the proxy, or the address is lost on that chain.
 * - Escrow v2 and Erc6492Deployer have ONE address on every chain: CREATE2 through CreateX with a permissioned salt
 *   (first 20 bytes = DEPLOYER, byte 21 = 0x00 "no chain id"), same production build everywhere.
 * - Owners: Ethereum = timelock; Arbitrum/Base = alias(timelock); Polygon = FxGovernanceReceiver (deployed first).
 *   Fee treasury = the same address, so only the DAO can move fees. The deployer keeps no role anywhere.
 */

import { BRIDGE, l1ToL2Alias } from "../governance/crossChain.ts";
import { readLaunch, type MainnetLaunch } from "./launch.ts";
import { getContractAddress, zeroAddress, type Address, type Hex } from "viem";

export { LAUNCH_FILE, readLaunch, type MainnetLaunch } from "./launch.ts";

/**
 * The first Zenland DAO's timelock (3 h delay): owner of the v1 factory. It owns nothing of v2: the fresh stack and every
 * mainnet cross-chain proposal use the timelock from mainnet-launch.json. Kept for the retired V1_MAINNET profile,
 * test-v1.ts and the fork tests that need a real timelock on Ethereum.
 */
export const TIMELOCK: Address = "0xA9790aC657BD38C8Ef2568c1642b02d2B96F20dD";
/** Its L2 alias, 0xbA8A0AC657bd38c8Ef2568C1642b02d2B96F31eE. */
export const TIMELOCK_ALIAS: Address = l1ToL2Alias(TIMELOCK);

/**
 * The v1 deployer: made the v1 Ethereum factory at nonce 33. It deploys nothing in v2 (the fresh stack has its own key,
 * MAINNET.deployer); still the default deployer of loadRelease() and of the retired V1_MAINNET profile.
 */
export const DEPLOYER: Address = "0x2dEed2ebE9c1F177a541744C45c500F872D3aD8a";
/** The live v1 factory proxy on Ethereum since 2026-02-24. Never upgraded. */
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
/** The launch test's chains: the same testnets, with mainnet's fresh stack under a test DAO made with DAOLand. */
export type LaunchTestChainName = "sepoliaLaunchTest" | "arbitrumSepoliaLaunchTest" | "baseSepoliaLaunchTest";
export type ChainName = MainnetChainName | TestnetChainName | LaunchTestChainName;

/**
 * Who deploys and who owns, for one set of chains: mainnet's, or a testnet copy of it. plan.ts, state.ts, check.ts and
 * send.ts read everything deployer- and DAO-specific from here, so the testnets run the very code mainnet does.
 */
export interface Profile {
    name: "mainnet" | "testnet";
    /** Sends every transaction of the plan; its CREATE at `proxyNonce` is the factory proxy on every chain. */
    deployer: Address;
    factoryProxy: Address;
    /** The DAO timelock on the Ethereum-side chain: owner there, root owner of Polygon's receiver. */
    timelock: Address;
    /** Owner on Arbitrum- and Base-style chains (the timelock's L2 alias). */
    timelockAlias: Address;
    governor: Address;
    /**
     * Proposes and votes with govern.ts and proposal.ts: a holder with at least the governor's threshold of votes.
     * Testnets: a test key. Mainnet's fresh profile: none (zero address), its DAO's votes are not sent by these tools.
     */
    proposer: Address;
    /** Nonce of the deployer's CREATE that is the factory proxy on every chain of the profile. */
    proxyNonce: number;
    /** FeeManager build fresh chains deploy: FeeManagerV2 (its ownership can't be renounced), or v1's FeeManager on the older testnet stacks. */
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
     * "upgrade": a chain with a v1 proxy. The deployer only deploys escrow v2, Erc6492Deployer, the factory
     *            implementation and AgentRegistryV2; a DAO proposal (proposal.ts) does the upgrade.
     * "fresh":   new chain. Everything, ending with the proxy at the profile's proxy nonce.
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
    /** "fresh" chain that also deploys AgentRegistryV2(timelock, DAO token, its FeeManager): Ethereum. */
    agentRegistry?: boolean;
}

/** AgentRegistryV2 goes on this chain: the Ethereum-side chain of either path. */
export function deploysRegistry(chain: ChainConfig): boolean {
    return chain.mode === "upgrade" || !!chain.agentRegistry;
}

/** Ethereum's v1 contracts (deploy/deployments/ethereum.json, on-chain). */
export const ETHEREUM_EXISTING = {
    feeManager: "0x14f582bd5dDbc3E8416B9D3A9e5f0d3b6CE4206f",
    agentRegistryV1: "0x3406c744958b182D6EdD2615Ff9E53f0fbC60802",
    escrowV1: "0xCD982ee65c573Aa45A4A41C57b3f60b68bE3d9AA",
    factoryImplV1: "0x5f2e840875B10315e4b09Fc40a48b37e1b960eC7",
    daoToken: "0xa6bE5AE3bC634cF44439845365a01c2Cd705F32D",
} as const satisfies Record<string, Address>;

/**
 * The first Zenland DAO's governor on Ethereum (a `DAOGovernor` clone; read 2026-12-16): proposes to the timelock above.
 * Timestamp clock, voting delay 3 h, voting period 3 days, threshold = quorum = 1,000,000 ZEN (1 %), timelock 3 h.
 */
export const GOVERNOR: Address = "0x21D329b01BE3669e2501F1c6c964EB5464d36DB6";

/** Retired: an upgrade of the v1 factory by the first DAO. A record; send.ts refuses it. */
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
    retired: "the v1 factory is never upgraded; mainnet has a fresh stack (CHAINS)",
};

/** Retired (see V1_MAINNET): an upgrade plan for the v1 factory, with the other chains at 0xBA2C…0129 too. */
export const V1_CHAINS: Record<MainnetChainName, ChainConfig> = {
    ethereum: {
        name: "ethereum",
        profile: V1_MAINNET,
        chainId: 1,
        rpc: process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com",
        nativeSymbol: "ETH",
        mode: "upgrade",
        owner: TIMELOCK,
        sellerAcceptTime: 3600n, // 1 hour, as the DAO set it on v1 (ZIP-002)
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
        sellerAcceptTime: 7n * DAY,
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
        tokens: [usd6("USDC", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")], // Base: USDC only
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
            usd6("USDC", "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"), // native Circle USDC only, no USDC.e
            usd6("USDT0", "0xc2132D05D31c914a87C6611C10748AEb04B58e8F"),
        ],
        scanFromNonce: 0,
        fxChild: BRIDGE.polygonFxChild,
    },
};


// ─────────────────────────────── the fresh mainnet stack ───────────────────────────────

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
        proposer: zeroAddress, // the DAO's votes are not sent by proposal.ts/govern.ts
        proxyNonce: MAINNET_PROXY_NONCE,
        feeManager: "FeeManagerV2",
        daoToken: launch.daoToken ?? zeroAddress,
        deploymentsDir: "mainnet-v2",
        missing: missing.length ? missing : undefined,
    };
}

export const MAINNET: Profile = mainnetProfile(readLaunch());

/** The fresh stack's chains: every chain "fresh", the same tokens and accept times as V1_CHAINS. */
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

/** AgentRegistryV2 values its constructor sets; check.ts reads them back. */
export const REGISTRY_V2_DEFAULTS = {
    minStablecoinStake: 10n ** 18n,
    minDaoTokenStake: 100n * 10n ** 18n,
    maxAssignmentFeeBps: 1000n,
    maxDisputeFeeBps: 1000n,
    mavMultiplier: 20n,
    unstakeCooldown: 30n * DAY,
} as const;

/**
 * The values the Ethereum AgentRegistryV2 has after the DAO's first proposal: the v1 registry's live values, read on
 * 2026-12-16 (`getParameters()` of 0x3406…0802). The DAO raised v1's minimum stablecoin stake from the constructor's $1
 * to $10, so the new registry starts with the rules agents had on v1. The plan's DAO actions set every value that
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


// ─────────────────────────────── testnet launches ───────────────────────────────

/**
 * The first testnet launch (2026-12-17), a record nothing is sent to any more: in its test DAO the 10 M voting share sits
 * with a copied mainnet address, so no test key can vote there. Its deploy key made the factory 0xE2cC…Aa00 on all three
 * testnets (deploy/deployments/testnet-launch/).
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
 * The second testnet launch (2026-12-17), a record nothing is sent to any more: its test DAO copied mainnet's timings, so
 * a vote took 3 days. Its deploy key made the factory 0xAeA4…820E on all three testnets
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
 * The deploy key of the testnet launch in use (the third). Testnets only. It plays mainnet's v1 deployer: nonces 0–43 on
 * Sepolia are the copy of mainnet's v1 stack (test-v1.ts, proxy at nonce 33 as on mainnet), then the 4 v2 transactions
 * of an "upgrade" chain; on Arbitrum Sepolia and Base Sepolia nonce 33 is the v2 proxy, so the factory has one address on
 * all three.
 */
export const TESTNET_DEPLOYER: Address = "0x43095a35f6374545668F356CF9de0897e9c2Ae72";
const testnetCreate = (nonce: number): Address => getContractAddress({ from: TESTNET_DEPLOYER, nonce: BigInt(nonce) });

/**
 * Test DAO 3 on Sepolia (deploy/deployments/sepolia-test-dao-3.json): the one the testnet launch uses.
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
 * Test DAO 2's and 3's voting wallet: a test key, in LARGEST_V1_HOLDER's place with its 10,000,000 tZEN, self-delegated.
 * Alone it passes the threshold (1 M) and the quorum (1 %), so it can propose and pass a test vote by itself.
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
    feeManager: "FeeManager", // this stack was made before FeeManagerV2 existed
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
        mode: "upgrade", // Ethereum's path: the v1 copy exists, the test DAO votes the upgrade
        owner: TEST_DAO.timelock,
        sellerAcceptTime: 3600n, // as Ethereum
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


// ─────────────────────────────── launch test: mainnet's fresh stack on the testnets ───────────────────────────────

/**
 * The launch test: the fresh stack by MAINNET's code path (every chain "fresh", proxy at MAINNET_PROXY_NONCE,
 * FeeManagerV2, AgentRegistryV2 on the Ethereum-side chain) on Sepolia, Arbitrum Sepolia and Base Sepolia, owned by a test
 * DAO made with DAOLand's toolkit factory on Sepolia (launch-test.ts `dao`). Its values live in
 * deploy/v2/testnet-launch-test.json (same shape as mainnet-launch.json); plan and send refuse while one is null. The
 * other testnet stacks (TESTNET) are not touched.
 */
export const LAUNCH_TEST_FILE: string = new URL("./testnet-launch-test.json", import.meta.url).pathname;

/**
 * The creator of the launch test's DAO (a test key): makes the DAO, gets DAOLand's 1 % creator share, and proposes and
 * votes alone.
 */
export const LAUNCH_TEST_CREATOR: Address = "0xB43Df8ef98aAD038C30247629bD53EF19628Fb7e";

/** The launch test's profile: mainnetProfile's rules, a testnet name, its own records folder and proposer. */
export function launchTestProfile(launch: MainnetLaunch): Profile {
    return { ...mainnetProfile(launch), name: "testnet", proposer: LAUNCH_TEST_CREATOR, deploymentsDir: "testnet-launch-test" };
}

export const LAUNCH_TEST: Profile = launchTestProfile(readLaunch(LAUNCH_TEST_FILE));

/** The fresh stack's chains for a profile on the testnets: Sepolia plays Ethereum (registry, 1 h accept time). */
export function launchTestChains(profile: Profile): Record<LaunchTestChainName, ChainConfig> {
    const fresh = (c: ChainConfig, name: LaunchTestChainName, owner: Address, extra: Partial<ChainConfig> = {}): ChainConfig => ({
        ...c,
        name,
        profile,
        mode: "fresh",
        owner,
        scanFromNonce: 0,
        ...extra,
    });
    return {
        sepoliaLaunchTest: fresh(TESTNET_CHAINS.sepolia, "sepoliaLaunchTest", profile.timelock, { agentRegistry: true }),
        arbitrumSepoliaLaunchTest: fresh(TESTNET_CHAINS.arbitrumSepolia, "arbitrumSepoliaLaunchTest", profile.timelockAlias),
        baseSepoliaLaunchTest: fresh(TESTNET_CHAINS.baseSepolia, "baseSepoliaLaunchTest", profile.timelockAlias),
    };
}

export const LAUNCH_TEST_CHAINS: Record<LaunchTestChainName, ChainConfig> = launchTestChains(LAUNCH_TEST);

/** Mainnet chain ids: a testnet key never signs on them (send.ts, test-v1.ts refuse). */
export const MAINNET_CHAIN_IDS: ReadonlySet<number> = new Set(Object.values(V1_CHAINS).map((c) => c.chainId));

export function chainByName(name: string): ChainConfig {
    const all = { ...CHAINS, ...TESTNET_CHAINS, ...LAUNCH_TEST_CHAINS } as Record<string, ChainConfig>;
    const c = all[name];
    if (!c) throw new Error(`unknown chain "${name}" (one of: ${Object.keys(all).join(", ")})`);
    return c;
}
