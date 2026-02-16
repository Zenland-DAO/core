/**
 * @fileoverview DAO governance test helpers
 * @description Utility functions for testing DAO governance flows
 */

import type { Address, Hash } from "viem";
import { encodeFunctionData, keccak256, toBytes } from "viem";

// ═══════════════════════════════════════════════════════════════════════════════════
//                                   CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Governor proposal states (from OpenZeppelin)
 */
export enum ProposalState {
    Pending = 0,
    Active = 1,
    Canceled = 2,
    Defeated = 3,
    Succeeded = 4,
    Queued = 5,
    Expired = 6,
    Executed = 7,
}

/**
 * Vote types for Governor
 */
export enum VoteType {
    Against = 0,
    For = 1,
    Abstain = 2,
}

/**
 * DAO configuration for tests (faster than production)
 */
export const DAO_TEST_CONFIG = {
    VOTING_DELAY: 1n, // 1 second
    VOTING_PERIOD: 100n, // 100 seconds
    TIMELOCK_DELAY: 86400n, // 1 day (matches DAOFactory.TIMELOCK_MIN_DELAY)
    TOTAL_SUPPLY: 1_000_000n * 10n ** 18n, // 1M tokens
    CREATOR_ALLOCATION_PERCENT: 1n, // 1%
};

// ═══════════════════════════════════════════════════════════════════════════════════
//                               GOVERNANCE HELPERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Parameters for a governance proposal
 */
export interface ProposalParams {
    targets: Address[];
    values: bigint[];
    calldatas: `0x${string}`[];
    description: string;
}

/**
 * Result of a governance execution
 */
export interface GovernanceResult {
    proposalId: bigint;
    txHash: Hash;
}

/**
 * Compute the proposal ID from parameters (matches Governor.hashProposal)
 */
export function computeProposalId(params: ProposalParams): bigint {
    const descriptionHash = keccak256(toBytes(params.description));
    
    // This matches the OpenZeppelin Governor.hashProposal calculation
    // Note: In practice we'll get this from the propose event
    return 0n; // Placeholder - we'll get the actual ID from events
}

/**
 * Create a simple single-target proposal
 */
export function createProposal(
    target: Address,
    calldata: `0x${string}`,
    description: string
): ProposalParams {
    return {
        targets: [target],
        values: [0n],
        calldatas: [calldata],
        description,
    };
}

/**
 * Create a multi-target proposal (batch)
 */
export function createBatchProposal(
    targets: Address[],
    calldatas: `0x${string}`[],
    description: string
): ProposalParams {
    return {
        targets,
        values: targets.map(() => 0n),
        calldatas,
        description,
    };
}

/**
 * Execute full governance flow: propose → vote → queue → execute
 * 
 * @param governor - The governor contract instance
 * @param timelock - The timelock contract instance
 * @param proposer - Wallet client with voting power to propose
 * @param params - Proposal parameters
 * @param networkHelpers - Hardhat network helpers for time manipulation
 * @returns The proposal ID and execution tx hash
 */
export async function proposeAndExecute(
    governor: any,
    proposer: any,
    params: ProposalParams,
    networkHelpers: any
): Promise<GovernanceResult> {
    // 1. Propose
    const proposeTx = await governor.write.propose(
        [params.targets, params.values, params.calldatas, params.description],
        { account: proposer.account }
    );

    // Get proposal ID from event (simplified - we compute it)
    const descriptionHash = keccak256(toBytes(params.description));
    const proposalId = await governor.read.hashProposal([
        params.targets,
        params.values,
        params.calldatas,
        descriptionHash,
    ]);

    // 2. Wait for voting delay
    const votingDelay = await governor.read.votingDelay();
    await networkHelpers.time.increase(votingDelay + 1n);

    // 3. Vote
    await governor.write.castVote([proposalId, VoteType.For], {
        account: proposer.account,
    });

    // 4. Wait for voting period to end
    const votingPeriod = await governor.read.votingPeriod();
    await networkHelpers.time.increase(votingPeriod + 1n);

    // 5. Queue
    await governor.write.queue(
        [params.targets, params.values, params.calldatas, descriptionHash],
        { account: proposer.account }
    );

    // 6. Wait for timelock delay (DAOFactory.TIMELOCK_MIN_DELAY = 1 day)
    await networkHelpers.time.increase(DAO_TEST_CONFIG.TIMELOCK_DELAY + 1n);

    // 7. Execute
    const executeTx = await governor.write.execute(
        [params.targets, params.values, params.calldatas, descriptionHash],
        { account: proposer.account }
    );

    return {
        proposalId,
        txHash: executeTx,
    };
}

/**
 * Advance time past voting delay and cast a vote
 */
export async function advanceAndVote(
    governor: any,
    proposalId: bigint,
    voter: any,
    vote: VoteType,
    networkHelpers: any
): Promise<void> {
    const votingDelay = await governor.read.votingDelay();
    await networkHelpers.time.increase(votingDelay + 1n);
    
    await governor.write.castVote([proposalId, vote], {
        account: voter.account,
    });
}

/**
 * Advance time past voting period
 */
export async function advancePastVotingPeriod(
    governor: any,
    networkHelpers: any
): Promise<void> {
    const votingPeriod = await governor.read.votingPeriod();
    await networkHelpers.time.increase(votingPeriod + 1n);
}

/**
 * Queue and execute a succeeded proposal
 */
export async function queueAndExecute(
    governor: any,
    params: ProposalParams,
    executor: any,
    networkHelpers: any,
    timelockDelay: bigint = DAO_TEST_CONFIG.TIMELOCK_DELAY
): Promise<Hash> {
    const descriptionHash = keccak256(toBytes(params.description));

    // Queue
    await governor.write.queue(
        [params.targets, params.values, params.calldatas, descriptionHash],
        { account: executor.account }
    );

    // Wait for timelock
    await networkHelpers.time.increase(timelockDelay + 1n);

    // Execute
    return await governor.write.execute(
        [params.targets, params.values, params.calldatas, descriptionHash],
        { account: executor.account }
    );
}

// ═══════════════════════════════════════════════════════════════════════════════════
//                              CALLDATA ENCODERS
// ═══════════════════════════════════════════════════════════════════════════════════

/**
 * Encode FeeManager.addWhitelistedToken call
 */
export function encodeFeeManagerAddToken(
    token: Address,
    minimum: bigint,
    feeBps: bigint,
    minFee: bigint,
    maxFee: bigint
): `0x${string}` {
    return encodeFunctionData({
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
        args: [token, minimum, feeBps, minFee, maxFee],
    });
}

/**
 * Encode FeeManager.removeWhitelistedToken call
 */
export function encodeFeeManagerRemoveToken(token: Address): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "removeWhitelistedToken",
            type: "function",
            inputs: [{ name: "token", type: "address" }],
        }],
        functionName: "removeWhitelistedToken",
        args: [token],
    });
}

/**
 * Encode FeeManager.updateTokenMinimum call
 */
export function encodeFeeManagerUpdateMinimum(
    token: Address,
    minimum: bigint
): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "updateTokenMinimum",
            type: "function",
            inputs: [
                { name: "token", type: "address" },
                { name: "minimum", type: "uint256" },
            ],
        }],
        functionName: "updateTokenMinimum",
        args: [token, minimum],
    });
}

/**
 * Encode FeeManager.updateTokenFeeConfig call
 */
export function encodeFeeManagerUpdateFeeConfig(
    token: Address,
    feeBps: bigint,
    minFee: bigint,
    maxFee: bigint
): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "updateTokenFeeConfig",
            type: "function",
            inputs: [
                { name: "token", type: "address" },
                { name: "feeBps", type: "uint256" },
                { name: "minFee", type: "uint256" },
                { name: "maxFee", type: "uint256" },
            ],
        }],
        functionName: "updateTokenFeeConfig",
        args: [token, feeBps, minFee, maxFee],
    });
}

/**
 * Encode FeeManager.setTreasury call
 */
export function encodeFeeManagerSetTreasury(newTreasury: Address): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setTreasury",
            type: "function",
            inputs: [{ name: "newTreasury", type: "address" }],
        }],
        functionName: "setTreasury",
        args: [newTreasury],
    });
}

/**
 * Encode EscrowFactory.registerImplementation call
 */
export function encodeFactoryRegisterImplementation(
    version: bigint,
    implementation: Address
): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "registerImplementation",
            type: "function",
            inputs: [
                { name: "version", type: "uint256" },
                { name: "implementation", type: "address" },
            ],
        }],
        functionName: "registerImplementation",
        args: [version, implementation],
    });
}

/**
 * Encode EscrowFactory.setDefaultVersion call
 */
export function encodeFactorySetDefaultVersion(version: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setDefaultVersion",
            type: "function",
            inputs: [{ name: "version", type: "uint256" }],
        }],
        functionName: "setDefaultVersion",
        args: [version],
    });
}

/**
 * Encode EscrowFactory.setAgentResponseTime call
 */
export function encodeFactorySetAgentResponseTime(responseTime: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setAgentResponseTime",
            type: "function",
            inputs: [{ name: "responseTime", type: "uint256" }],
        }],
        functionName: "setAgentResponseTime",
        args: [responseTime],
    });
}

/**
 * Encode EscrowFactory.setSellerAcceptTime call
 */
export function encodeFactorySetSellerAcceptTime(acceptTime: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setSellerAcceptTime",
            type: "function",
            inputs: [{ name: "acceptTime", type: "uint256" }],
        }],
        functionName: "setSellerAcceptTime",
        args: [acceptTime],
    });
}

/**
 * Encode EscrowFactory.upgradeToAndCall call (UUPS upgrade)
 */
export function encodeFactoryUpgrade(
    newImplementation: Address,
    data: `0x${string}` = "0x"
): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "upgradeToAndCall",
            type: "function",
            inputs: [
                { name: "newImplementation", type: "address" },
                { name: "data", type: "bytes" },
            ],
        }],
        functionName: "upgradeToAndCall",
        args: [newImplementation, data],
    });
}

/**
 * Encode AgentRegistry.slashStablecoin call
 */
export function encodeRegistrySlashStablecoin(
    agent: Address,
    amount: bigint,
    recipient: Address
): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "slashStablecoin",
            type: "function",
            inputs: [
                { name: "agent", type: "address" },
                { name: "amount", type: "uint256" },
                { name: "recipient", type: "address" },
            ],
        }],
        functionName: "slashStablecoin",
        args: [agent, amount, recipient],
    });
}

/**
 * Encode AgentRegistry.slashDaoToken call
 */
export function encodeRegistrySlashDaoToken(
    agent: Address,
    amount: bigint,
    recipient: Address
): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "slashDaoToken",
            type: "function",
            inputs: [
                { name: "agent", type: "address" },
                { name: "amount", type: "uint256" },
                { name: "recipient", type: "address" },
            ],
        }],
        functionName: "slashDaoToken",
        args: [agent, amount, recipient],
    });
}

/**
 * Encode AgentRegistry.setMinStablecoinStake call
 */
export function encodeRegistrySetMinStablecoinStake(amount: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setMinStablecoinStake",
            type: "function",
            inputs: [{ name: "amount", type: "uint256" }],
        }],
        functionName: "setMinStablecoinStake",
        args: [amount],
    });
}

/**
 * Encode AgentRegistry.setMinDaoTokenStake call
 */
export function encodeRegistrySetMinDaoTokenStake(amount: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setMinDaoTokenStake",
            type: "function",
            inputs: [{ name: "amount", type: "uint256" }],
        }],
        functionName: "setMinDaoTokenStake",
        args: [amount],
    });
}

/**
 * Encode AgentRegistry.setMaxAssignmentFeeBps call
 */
export function encodeRegistrySetMaxAssignmentFeeBps(bps: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setMaxAssignmentFeeBps",
            type: "function",
            inputs: [{ name: "bps", type: "uint256" }],
        }],
        functionName: "setMaxAssignmentFeeBps",
        args: [bps],
    });
}

/**
 * Encode AgentRegistry.setMaxDisputeFeeBps call
 */
export function encodeRegistrySetMaxDisputeFeeBps(bps: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setMaxDisputeFeeBps",
            type: "function",
            inputs: [{ name: "bps", type: "uint256" }],
        }],
        functionName: "setMaxDisputeFeeBps",
        args: [bps],
    });
}

/**
 * Encode AgentRegistry.setMavMultiplier call
 */
export function encodeRegistrySetMavMultiplier(multiplier: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setMavMultiplier",
            type: "function",
            inputs: [{ name: "multiplier", type: "uint256" }],
        }],
        functionName: "setMavMultiplier",
        args: [multiplier],
    });
}

/**
 * Encode AgentRegistry.setUnstakeCooldown call
 */
export function encodeRegistrySetUnstakeCooldown(period: bigint): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setUnstakeCooldown",
            type: "function",
            inputs: [{ name: "period", type: "uint256" }],
        }],
        functionName: "setUnstakeCooldown",
        args: [period],
    });
}

/**
 * Encode Ownable.transferOwnership call
 */
export function encodeTransferOwnership(newOwner: Address): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "transferOwnership",
            type: "function",
            inputs: [{ name: "newOwner", type: "address" }],
        }],
        functionName: "transferOwnership",
        args: [newOwner],
    });
}

/**
 * Encode DAOGovernor.setManager call
 */
export function encodeGovernorSetManager(newManager: Address): `0x${string}` {
    return encodeFunctionData({
        abi: [{
            name: "setManager",
            type: "function",
            inputs: [{ name: "newManager", type: "address" }],
        }],
        functionName: "setManager",
        args: [newManager],
    });
}
