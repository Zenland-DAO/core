/**
 * @fileoverview Ethereum fork: AgentRegistryV2 against the real DAO token, FeeManager, USDC and timelock
 * (docs/v2-spec.md §14.2 rule 6).
 *
 * Runs only with ZENLAND_FORK=1 (reads mainnet through a public RPC; every transaction stays in the local fork):
 *   ZENLAND_FORK=1 npx hardhat test nodejs test/typescript/v2/AgentRegistryV2Fork.test.ts
 *
 * Deploys the new registry with owner = the timelock, as the launch will. An agent registers with real USDC and
 * DAO tokens, asks to leave, the timelock slashes and freezes during the cooldown, a stranger can't, and the agent
 * withdraws exactly the rest after 30 days. The old registry is only read (its agent count, for step 7b).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { encodeAbiParameters, getAddress, keccak256, parseUnits, type Address } from "viem";

const FACTORY: Address = "0xba2c6322fd59e2703a28d82db572950297600129";
const TIMELOCK: Address = "0xA9790aC657BD38C8Ef2568c1642b02d2B96F20dD";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDC_BALANCE_SLOT = 9n; // FiatTokenV2: balanceAndBlacklistStates mapping
const DAY = 24n * 60n * 60n;

const RUN = process.env.ZENLAND_FORK === "1";

describe("Ethereum fork: AgentRegistryV2 owned by the timelock (spec §14)", { skip: !RUN && "set ZENLAND_FORK=1" }, function () {
    it("registers, slashes and freezes during the cooldown, withdraws the rest", async function () {
        const { viem, networkHelpers } = await hre.network.connect("ethereumFork");
        const [, agent, stranger, recipient] = await viem.getWalletClients();

        const factory = await viem.getContractAt("EscrowFactory", FACTORY);
        const oldRegistry = await viem.getContractAt("AgentRegistry", await factory.read.agentRegistry());
        const daoTokenAddr = await oldRegistry.read.daoToken();
        const feeManagerAddr = await factory.read.feeManager();
        const usdc = await viem.getContractAt("MockERC20", USDC); // ERC-20 ABI is enough
        const zen = await viem.getContractAt("MockERC20", daoTokenAddr);

        const oldAgents = await oldRegistry.read.getAgentList();
        console.error(`old registry: ${oldAgents.length} agents (they re-register in step 7b)`);

        const registry = await viem.deployContract("AgentRegistryV2", [TIMELOCK, daoTokenAddr, feeManagerAddr]);
        assert.equal(getAddress(await registry.read.owner()), getAddress(TIMELOCK));

        // fund the agent: USDC by storage slot, DAO tokens from the old registry's staked balance (fork only)
        const usdcStake = parseUnits("500", 6);
        const zenStake = parseUnits("100", 18);
        const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [agent.account.address, USDC_BALANCE_SLOT]));
        await networkHelpers.setStorageAt(USDC, slot, usdcStake);
        await networkHelpers.impersonateAccount(oldRegistry.address);
        await networkHelpers.setBalance(oldRegistry.address, parseUnits("1", 18));
        await zen.write.transfer([agent.account.address, zenStake], { account: oldRegistry.address });

        await usdc.write.approve([registry.address, usdcStake], { account: agent.account });
        await zen.write.approve([registry.address, zenStake], { account: agent.account });
        await registry.write.registerAgent([USDC, usdcStake, zenStake, 100n, 200n, "Fork agent", "@fork"], { account: agent.account });
        assert.equal(await registry.read.isEligible([agent.account.address]), true, "USDC is whitelisted in the real FeeManager");
        assert.equal(await registry.read.getMaxArbitratableValue([agent.account.address]), parseUnits("500", 18) * 20n);

        await registry.write.requestUnstake({ account: agent.account });

        // a stranger can't slash or freeze
        await assert.rejects(registry.write.slash([agent.account.address, 1n, 0n, stranger.account.address, ""], { account: stranger.account }));
        await assert.rejects(registry.write.setFrozen([agent.account.address, true, ""], { account: stranger.account }));

        // the timelock slashes and freezes during the cooldown
        await networkHelpers.impersonateAccount(TIMELOCK);
        await networkHelpers.setBalance(TIMELOCK, parseUnits("1", 18));
        await networkHelpers.time.increase(10n * DAY);
        await registry.write.slash(
            [agent.account.address, parseUnits("200", 6), parseUnits("40", 18), recipient.account.address, "fork test"],
            { account: TIMELOCK },
        );
        assert.equal(await usdc.read.balanceOf([recipient.account.address]), parseUnits("200", 6));
        assert.equal(await zen.read.balanceOf([recipient.account.address]), parseUnits("40", 18));
        await registry.write.setFrozen([agent.account.address, true, "vote running"], { account: TIMELOCK });

        await networkHelpers.time.increase(20n * DAY);
        await assert.rejects(registry.write.withdraw({ account: agent.account }), "frozen agent can't withdraw");
        await registry.write.setFrozen([agent.account.address, false, ""], { account: TIMELOCK });

        await registry.write.withdraw({ account: agent.account });
        assert.equal(await usdc.read.balanceOf([agent.account.address]), parseUnits("300", 6));
        assert.equal(await zen.read.balanceOf([agent.account.address]), parseUnits("60", 18));
        assert.equal(await usdc.read.balanceOf([registry.address]), 0n);
        assert.equal(await zen.read.balanceOf([registry.address]), 0n);
        assert.equal(await registry.read.isAgent([agent.account.address]), false);
    });
});
