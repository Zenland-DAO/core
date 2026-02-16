/**
 * @fileoverview Shared test fixtures using loadFixture pattern
 * @description Provides reusable contract deployment fixtures for all tests
 */

import type { Address, WalletClient } from "viem";
import { parseUnits, encodeFunctionData } from "viem";
import { DAO_TEST_CONFIG } from "../helpers/dao.js";

// Type definitions for fixture returns
export interface ProtocolFixture {
    // Contracts
    usdc: any;
    dai: any;
    daoToken: any;
    feeManager: any;
    agentRegistry: any;
    escrowFactory: any;
    escrowImplementation: any;

    // Accounts
    owner: WalletClient;
    treasury: WalletClient;
    buyer: WalletClient;
    seller: WalletClient;
    agent: WalletClient;
    randomUser: WalletClient;

    // Helpers
    viem: any;
    networkHelpers: any;
}

export interface AgentFixture extends ProtocolFixture {
    agentStake: {
        stablecoin: bigint;
        daoToken: bigint;
    };
}

export interface EscrowFixture extends AgentFixture {
    escrow: any;
    escrowAddress: Address;
    escrowParams: {
        amount: bigint;
        buyerProtectionTime: bigint;
        termsHash: `0x${string}`;
    };
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════════

// Token amounts (realistic scenarios)
export const USDC_DECIMALS = 6;
export const DAI_DECIMALS = 18;

export const AMOUNTS = {
    // USDC amounts (6 decimals)
    SMALL_TRADE: parseUnits("100", USDC_DECIMALS), // $100
    MEDIUM_TRADE: parseUnits("1000", USDC_DECIMALS), // $1,000
    LARGE_TRADE: parseUnits("10000", USDC_DECIMALS), // $10,000

    // DAI amounts (18 decimals)
    DAI_TRADE: parseUnits("500", DAI_DECIMALS), // 500 DAI

    // Agent stakes (in WAD for registry)
    MIN_STABLECOIN_STAKE: parseUnits("100", 18), // $100 in WAD
    AGENT_STABLECOIN_STAKE: parseUnits("1000", USDC_DECIMALS), // $1,000 in USDC
    AGENT_DAO_STAKE: parseUnits("1000", DAI_DECIMALS), // 1000 DAO tokens
};

// Time constants
export const TIME = {
    ONE_DAY: 86400n,
    SEVEN_DAYS: 604800n,
    THIRTY_DAYS: 2592000n,
    MIN_BUYER_PROTECTION: 86400n, // 1 day
    DEFAULT_AGENT_RESPONSE: 604800n, // 7 days
};

// Fee configuration
export const FEES = {
    BPS: 100n, // 1%
    MIN_FEE: parseUnits("0.5", USDC_DECIMALS), // $0.50
    MAX_FEE: parseUnits("50", USDC_DECIMALS), // $50
    AGENT_ASSIGNMENT_FEE_BPS: 200n, // 2%
    AGENT_DISPUTE_FEE_BPS: 300n, // 3%
};

// Agent configuration
export const AGENT_CONFIG = {
    MIN_FEE_BPS: 10n, // 0.1%
    MAX_FEE_BPS: 1000n, // 10%
    MAV_MULTIPLIER: 20n,
    UNSTAKE_COOLDOWN: TIME.THIRTY_DAYS,
};

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   FIXTURES
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Deploy full protocol infrastructure
 * Use: const { usdc, feeManager, ... } = await networkHelpers.loadFixture(deployProtocolFixture);
 */
export async function createDeployProtocolFixture(
    viem: any,
    networkHelpers: any
): Promise<ProtocolFixture> {
    // Get wallet clients
    const [owner, treasury, buyer, seller, agent, randomUser] =
        await viem.getWalletClients();

    // Deploy mock tokens
    const usdc = await viem.deployContract("MockERC20", [
        "USD Coin",
        "USDC",
        USDC_DECIMALS,
    ]);
    const dai = await viem.deployContract("MockERC20", [
        "Dai Stablecoin",
        "DAI",
        DAI_DECIMALS,
    ]);
    const daoToken = await viem.deployContract("MockDAOToken", [
        "Zenland DAO",
        "ZEN",
    ]);

    // Deploy FeeManager
    const feeManager = await viem.deployContract("FeeManager", [
        owner.account.address,
        treasury.account.address,
    ]);

    // Whitelist USDC in FeeManager
    await feeManager.write.addWhitelistedToken([
        usdc.address,
        parseUnits("10", USDC_DECIMALS), // $10 minimum
        FEES.BPS,
        FEES.MIN_FEE,
        FEES.MAX_FEE,
    ]);

    // Whitelist DAI in FeeManager
    await feeManager.write.addWhitelistedToken([
        dai.address,
        parseUnits("10", DAI_DECIMALS), // 10 DAI minimum
        FEES.BPS,
        parseUnits("0.5", DAI_DECIMALS), // 0.5 DAI min fee
        parseUnits("50", DAI_DECIMALS), // 50 DAI max fee
    ]);

    // Deploy AgentRegistry
    const agentRegistry = await viem.deployContract("AgentRegistry", [
        owner.account.address,
        daoToken.address,
        feeManager.address,
    ]);

    // Deploy EscrowFactory implementation
    const escrowFactoryImpl = await viem.deployContract("EscrowFactory");

    // Deploy EscrowImplementation
    const escrowImplementation = await viem.deployContract("EscrowImplementation");

    // Encode the initialize function call for the proxy
    const initData = encodeFunctionData({
        abi: [{
            name: "initialize",
            type: "function",
            inputs: [
                { name: "agentRegistry_", type: "address" },
                { name: "feeManager_", type: "address" },
                { name: "owner_", type: "address" },
            ],
        }],
        functionName: "initialize",
        args: [agentRegistry.address, feeManager.address, owner.account.address],
    });

    // Deploy ERC1967Proxy pointing to EscrowFactory implementation
    const escrowFactoryProxy = await viem.deployContract("ERC1967Proxy", [
        escrowFactoryImpl.address,
        initData,
    ]);

    // Get EscrowFactory contract at proxy address
    const escrowFactory = await viem.getContractAt("EscrowFactory", escrowFactoryProxy.address);

    // Register escrow implementation v1
    await escrowFactory.write.registerImplementation([
        1n,
        escrowImplementation.address,
    ]);
    await escrowFactory.write.setDefaultVersion([1n]);

    // Set factory in AgentRegistry
    await agentRegistry.write.setEscrowFactory([escrowFactory.address]);

    return {
        usdc,
        dai,
        daoToken,
        feeManager,
        agentRegistry,
        escrowFactory,
        escrowImplementation,
        owner,
        treasury,
        buyer,
        seller,
        agent,
        randomUser,
        viem,
        networkHelpers,
    };
}

/**
 * Deploy protocol with a registered agent
 */
export async function createDeployWithAgentFixture(
    viem: any,
    networkHelpers: any
): Promise<AgentFixture> {
    const protocol = await createDeployProtocolFixture(viem, networkHelpers);
    const { usdc, daoToken, agentRegistry, agent } = protocol;

    const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
    const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

    // Mint tokens to agent
    await usdc.write.mint([agent.account.address, stablecoinStake]);
    await daoToken.write.mint([agent.account.address, daoTokenStake]);

    // Approve registry
    await usdc.write.approve([agentRegistry.address, stablecoinStake], {
        account: agent.account,
    });
    await daoToken.write.approve([agentRegistry.address, daoTokenStake], {
        account: agent.account,
    });

    // Register agent
    await agentRegistry.write.registerAgent(
        [
            usdc.address,
            stablecoinStake,
            daoTokenStake,
            FEES.AGENT_ASSIGNMENT_FEE_BPS,
            FEES.AGENT_DISPUTE_FEE_BPS,
            "Test Agent - 500+ trades",
            "telegram:@testagent",
        ],
        { account: agent.account }
    );

    return {
        ...protocol,
        agentStake: {
            stablecoin: stablecoinStake,
            daoToken: daoTokenStake,
        },
    };
}

/**
 * Deploy protocol with agent and create an escrow in FUNDED state
 */
export async function createDeployWithEscrowFixture(
    viem: any,
    networkHelpers: any
): Promise<EscrowFixture> {
    const agentFixture = await createDeployWithAgentFixture(viem, networkHelpers);
    const { usdc, feeManager, escrowFactory, buyer, seller, agent } = agentFixture;

    const amount = AMOUNTS.MEDIUM_TRADE;
    const buyerProtectionTime = TIME.SEVEN_DAYS;
    const termsHash =
        "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef" as `0x${string}`;
    const userSalt =
        "0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890" as `0x${string}`;

    // Calculate fee + assignment fee
    const quoteWithAgent = await escrowFactory.read.quoteCreateEscrowWithAgent([
        userSalt,
        buyer.account.address,
        agent.account.address,
        usdc.address,
        amount,
        1n,
    ]);
    const totalAmount = amount + quoteWithAgent.creationFee + quoteWithAgent.assignmentFee;

    // Mint USDC to buyer
    await usdc.write.mint([buyer.account.address, totalAmount]);

    // Approve factory
    await usdc.write.approve([escrowFactory.address, totalAmount], {
        account: buyer.account,
    });

    // Get predicted address
    const quote = quoteWithAgent;

    // Create escrow
    await escrowFactory.write.createEscrow(
        [
            {
                userSalt,
                seller: seller.account.address,
                agent: agent.account.address,
                token: usdc.address,
                amount,
                buyerProtectionTime,
                termsHash,
                version: 1n,
                expectedEscrow: quote.predictedEscrow,
            },
        ],
        { account: buyer.account }
    );

    // Get escrow contract instance
    const escrow = await viem.getContractAt(
        "EscrowImplementation",
        quote.predictedEscrow
    );

    // Seller accepts the escrow to make it ACTIVE
    await escrow.write.accept({ account: seller.account });

    return {
        ...agentFixture,
        escrow,
        escrowAddress: quote.predictedEscrow,
        escrowParams: {
            amount,
            buyerProtectionTime,
            termsHash,
        },
    };
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                                DAO FIXTURES
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * DAO fixture type - contains DAO contracts and creator
 */
export interface DAOFixture {
    // DAO contracts
    daoFactory: any;
    daoTokenImpl: any;
    daoGovernorImpl: any;
    daoTimelockImpl: any;

    // Deployed DAO
    daoToken: any;
    daoGovernor: any;
    daoTimelock: any;

    // DAO creator (has 1% voting power)
    daoCreator: WalletClient;

    // Helpers
    viem: any;
    networkHelpers: any;
}

/**
 * Protocol with DAO as owner fixture type
 */
export interface ProtocolWithDAOFixture extends DAOFixture {
    // Protocol contracts (owned by DAO Timelock)
    usdc: any;
    dai: any;
    mockDaoToken: any;
    feeManager: any;
    agentRegistry: any;
    escrowFactory: any;
    escrowFactoryImpl: any;
    escrowImplementation: any;

    // Additional accounts
    treasury: WalletClient;
    buyer: WalletClient;
    seller: WalletClient;
    agent: WalletClient;
    randomUser: WalletClient;
}

/**
 * Protocol with DAO and registered agent
 */
export interface ProtocolWithDAOAndAgentFixture extends ProtocolWithDAOFixture {
    agentStake: {
        stablecoin: bigint;
        daoToken: bigint;
    };
}

/**
 * Deploy DAO infrastructure only (DAOFactory + create a DAO)
 */
export async function createDeployDAOFixture(
    viem: any,
    networkHelpers: any
): Promise<DAOFixture> {
    const [daoCreator] = await viem.getWalletClients();

    // Deploy DAO implementation contracts
    const daoTokenImpl = await viem.deployContract("DAOToken");
    const daoGovernorImpl = await viem.deployContract("DAOGovernor");
    const daoTimelockImpl = await viem.deployContract("DAOTimelock");

    // Deploy DAOFactory
    const daoFactory = await viem.deployContract("DAOFactory", [
        daoTokenImpl.address,
        daoGovernorImpl.address,
        daoTimelockImpl.address,
    ]);

    // Create a DAO
    const createDAOParams = {
        daoName: "Zenland DAO",
        tokenName: "Zenland Governance Token",
        tokenSymbol: "ZEN",
        totalSupply: DAO_TEST_CONFIG.TOTAL_SUPPLY,
        votingDelay: DAO_TEST_CONFIG.VOTING_DELAY,
        votingPeriod: DAO_TEST_CONFIG.VOTING_PERIOD,
    };

    const tx = await daoFactory.write.createDAO([createDAOParams], {
        account: daoCreator.account,
    });

    // Get deployed DAO info
    const daoInfo = await daoFactory.read.getDAO([0n]);

    // Get contract instances
    const daoToken = await viem.getContractAt("DAOToken", daoInfo.token);
    const daoGovernor = await viem.getContractAt("DAOGovernor", daoInfo.governor);
    const daoTimelock = await viem.getContractAt("DAOTimelock", daoInfo.timelock);

    return {
        daoFactory,
        daoTokenImpl,
        daoGovernorImpl,
        daoTimelockImpl,
        daoToken,
        daoGovernor,
        daoTimelock,
        daoCreator,
        viem,
        networkHelpers,
    };
}

/**
 * Deploy protocol with DAO as owner of all contracts
 * This is the primary fixture for testing DAO governance over protocol
 */
export async function createDeployProtocolWithDAOFixture(
    viem: any,
    networkHelpers: any
): Promise<ProtocolWithDAOFixture> {
    // Get wallet clients
    const [daoCreator, treasury, buyer, seller, agent, randomUser] =
        await viem.getWalletClients();

    // Deploy DAO implementation contracts
    const daoTokenImpl = await viem.deployContract("DAOToken");
    const daoGovernorImpl = await viem.deployContract("DAOGovernor");
    const daoTimelockImpl = await viem.deployContract("DAOTimelock");

    // Deploy DAOFactory
    const daoFactory = await viem.deployContract("DAOFactory", [
        daoTokenImpl.address,
        daoGovernorImpl.address,
        daoTimelockImpl.address,
    ]);

    // Create a DAO with short delays for testing
    const createDAOParams = {
        daoName: "Zenland DAO",
        tokenName: "Zenland Governance Token",
        tokenSymbol: "ZEN",
        totalSupply: DAO_TEST_CONFIG.TOTAL_SUPPLY,
        votingDelay: DAO_TEST_CONFIG.VOTING_DELAY,
        votingPeriod: DAO_TEST_CONFIG.VOTING_PERIOD,
    };

    await daoFactory.write.createDAO([createDAOParams], {
        account: daoCreator.account,
    });

    // Get deployed DAO info
    const daoInfo = await daoFactory.read.getDAO([0n]);

    // Get DAO contract instances
    const daoToken = await viem.getContractAt("DAOToken", daoInfo.token);
    const daoGovernor = await viem.getContractAt("DAOGovernor", daoInfo.governor);
    const daoTimelock = await viem.getContractAt("DAOTimelock", daoInfo.timelock);

    // Deploy mock tokens for protocol
    const usdc = await viem.deployContract("MockERC20", [
        "USD Coin",
        "USDC",
        USDC_DECIMALS,
    ]);
    const dai = await viem.deployContract("MockERC20", [
        "Dai Stablecoin",
        "DAI",
        DAI_DECIMALS,
    ]);
    // MockDAOToken for agent staking (separate from governance token)
    const mockDaoToken = await viem.deployContract("MockDAOToken", [
        "Mock DAO Token",
        "MDAO",
    ]);

    // Deploy FeeManager with DAO Timelock as owner
    const feeManager = await viem.deployContract("FeeManager", [
        daoTimelock.address, // Owner is DAO Timelock
        treasury.account.address,
    ]);

    // Deploy AgentRegistry with DAO Timelock as owner
    const agentRegistry = await viem.deployContract("AgentRegistry", [
        daoTimelock.address, // Owner is DAO Timelock
        mockDaoToken.address,
        feeManager.address,
    ]);

    // Deploy EscrowFactory implementation
    const escrowFactoryImpl = await viem.deployContract("EscrowFactory");

    // Deploy EscrowImplementation
    const escrowImplementation = await viem.deployContract("EscrowImplementation");

    // Encode the initialize function call for the proxy with DAO Timelock as owner
    const initData = encodeFunctionData({
        abi: [{
            name: "initialize",
            type: "function",
            inputs: [
                { name: "agentRegistry_", type: "address" },
                { name: "feeManager_", type: "address" },
                { name: "owner_", type: "address" },
            ],
        }],
        functionName: "initialize",
        args: [agentRegistry.address, feeManager.address, daoTimelock.address], // Owner is DAO Timelock
    });

    // Deploy ERC1967Proxy pointing to EscrowFactory implementation
    const escrowFactoryProxy = await viem.deployContract("ERC1967Proxy", [
        escrowFactoryImpl.address,
        initData,
    ]);

    // Get EscrowFactory contract at proxy address
    const escrowFactory = await viem.getContractAt("EscrowFactory", escrowFactoryProxy.address);

    // We need to execute these through the DAO governance to set up the protocol
    // Uses full governance flow: propose → vote → queue → execute

    // First, whitelist USDC via governance
    await _timelockExecute(
        daoGovernor,
        daoCreator,
        feeManager.address,
        encodeFunctionData({
            abi: [{
                name: "addWhitelistedToken",
                type: "function",
                inputs: [
                    { name: "token", type: "address" },
                    { name: "minimum", type: "uint256" },
                    { name: "feeBps", type: "uint256" },
                    { name: "minFee", type: "uint256" },
                    { name: "maxFee", type: "uint256" },
                ],
            }],
            functionName: "addWhitelistedToken",
            args: [usdc.address, parseUnits("10", USDC_DECIMALS), FEES.BPS, FEES.MIN_FEE, FEES.MAX_FEE],
        }),
        "Setup: Whitelist USDC token",
        networkHelpers
    );

    // Whitelist DAI via governance
    await _timelockExecute(
        daoGovernor,
        daoCreator,
        feeManager.address,
        encodeFunctionData({
            abi: [{
                name: "addWhitelistedToken",
                type: "function",
                inputs: [
                    { name: "token", type: "address" },
                    { name: "minimum", type: "uint256" },
                    { name: "feeBps", type: "uint256" },
                    { name: "minFee", type: "uint256" },
                    { name: "maxFee", type: "uint256" },
                ],
            }],
            functionName: "addWhitelistedToken",
            args: [dai.address, parseUnits("10", DAI_DECIMALS), FEES.BPS, parseUnits("0.5", DAI_DECIMALS), parseUnits("50", DAI_DECIMALS)],
        }),
        "Setup: Whitelist DAI token",
        networkHelpers
    );

    // Register escrow implementation v1 via governance
    await _timelockExecute(
        daoGovernor,
        daoCreator,
        escrowFactory.address,
        encodeFunctionData({
            abi: [{
                name: "registerImplementation",
                type: "function",
                inputs: [
                    { name: "version", type: "uint256" },
                    { name: "implementation", type: "address" },
                ],
            }],
            functionName: "registerImplementation",
            args: [1n, escrowImplementation.address],
        }),
        "Setup: Register escrow implementation v1",
        networkHelpers
    );

    // Set default version via governance
    await _timelockExecute(
        daoGovernor,
        daoCreator,
        escrowFactory.address,
        encodeFunctionData({
            abi: [{
                name: "setDefaultVersion",
                type: "function",
                inputs: [{ name: "version", type: "uint256" }],
            }],
            functionName: "setDefaultVersion",
            args: [1n],
        }),
        "Setup: Set default escrow version to v1",
        networkHelpers
    );

    // Set factory in AgentRegistry via governance
    await _timelockExecute(
        daoGovernor,
        daoCreator,
        agentRegistry.address,
        encodeFunctionData({
            abi: [{
                name: "setEscrowFactory",
                type: "function",
                inputs: [{ name: "factory", type: "address" }],
            }],
            functionName: "setEscrowFactory",
            args: [escrowFactory.address],
        }),
        "Setup: Set EscrowFactory in AgentRegistry",
        networkHelpers
    );

    return {
        // DAO contracts
        daoFactory,
        daoTokenImpl,
        daoGovernorImpl,
        daoTimelockImpl,
        daoToken,
        daoGovernor,
        daoTimelock,
        daoCreator,

        // Protocol contracts
        usdc,
        dai,
        mockDaoToken,
        feeManager,
        agentRegistry,
        escrowFactory,
        escrowFactoryImpl,
        escrowImplementation,

        // Accounts
        treasury,
        buyer,
        seller,
        agent,
        randomUser,

        // Helpers
        viem,
        networkHelpers,
    };
}

/**
 * Deploy protocol with DAO as owner and a registered agent
 */
export async function createDeployProtocolWithDAOAndAgentFixture(
    viem: any,
    networkHelpers: any
): Promise<ProtocolWithDAOAndAgentFixture> {
    const protocol = await createDeployProtocolWithDAOFixture(viem, networkHelpers);
    const { usdc, mockDaoToken, agentRegistry, agent } = protocol;

    const stablecoinStake = AMOUNTS.AGENT_STABLECOIN_STAKE;
    const daoTokenStake = AMOUNTS.AGENT_DAO_STAKE;

    // Mint tokens to agent
    await usdc.write.mint([agent.account.address, stablecoinStake]);
    await mockDaoToken.write.mint([agent.account.address, daoTokenStake]);

    // Approve registry
    await usdc.write.approve([agentRegistry.address, stablecoinStake], {
        account: agent.account,
    });
    await mockDaoToken.write.approve([agentRegistry.address, daoTokenStake], {
        account: agent.account,
    });

    // Register agent
    await agentRegistry.write.registerAgent(
        [
            usdc.address,
            stablecoinStake,
            daoTokenStake,
            FEES.AGENT_ASSIGNMENT_FEE_BPS,
            FEES.AGENT_DISPUTE_FEE_BPS,
            "Test Agent - 500+ trades",
            "telegram:@testagent",
        ],
        { account: agent.account }
    );

    return {
        ...protocol,
        agentStake: {
            stablecoin: stablecoinStake,
            daoToken: daoTokenStake,
        },
    };
}

/**
 * Helper to execute a call through the governance flow (for test setup)
 * Uses full governance: propose → vote → queue → execute
 */
async function _timelockExecute(
    daoGovernor: any,
    daoCreator: any,
    target: Address,
    calldata: `0x${string}`,
    description: string,
    networkHelpers: any
): Promise<void> {
    const { proposeAndExecute, createProposal } = await import("../helpers/dao.js");
    
    const proposal = createProposal(target, calldata, description);
    await proposeAndExecute(daoGovernor, daoCreator, proposal, networkHelpers);
}
