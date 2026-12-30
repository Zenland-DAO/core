/**
 * @fileoverview v2-plan F3 (deploy/v2/f3.ts, config.ts F3): the Z19 launch rehearsed on the testnets. The F3 profile
 * runs MAINNET's rules (fresh everywhere, proxy at MAINNET_PROXY_NONCE, FeeManagerV2, registry on the Ethereum-side
 * chain), the DAOLand test DAO's read-back (runbook L2) refuses a wrong DAO, the launch file is never overwritten, and
 * L7's proposal carries exactly the plan's DAO actions through the Sepolia bridges. No network: the live chains were
 * rehearsed with `--dry-run` on anvil forks.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, getContractAddress, parseAbi, zeroAddress, type Address } from "viem";
import { F3, F3_CHAINS, F3_CREATOR, MAINNET_PROXY_NONCE, f3Chains, f3Profile, mainnetProfile } from "../../../deploy/v2/config.ts";
import { F3_DAO, daoChecks, f3Input, filledLaunch, ownerOf, type DaoReads } from "../../../deploy/v2/f3.ts";
import { checkFunding } from "../../../deploy/v2/fund-testnet.ts";
import { senderFor } from "../../../deploy/v2/govern.ts";
import { SendRefused } from "../../../deploy/v2/send.ts";
import { SEPOLIA_BRIDGE, buildProposal, l1ToL2Alias } from "../../../deploy/governance/crossChain.ts";
import type { DaoAction } from "../../../deploy/v2/plan.ts";

const DAO = {
    token: "0x711A3DCb9610c83a463f4C432D7A3cA7C9eEaB4d",
    timelock: "0x48FD6a996d28F57a0FA2A84A471dfFfa88d5d9C7",
    governor: "0x2749205F524C0BAFA1310Cd191239Aad11f51E97",
} as const satisfies Record<string, Address>;
const SHARE = F3_DAO.totalSupply / 100n;

function goodReads(): DaoReads {
    return {
        dao: DAO,
        creator: F3_CREATOR,
        timelock: { minDelay: 60n, governorProposer: true, governorCanceller: true, anyoneExecutes: true, selfAdmin: true, factoryAdmin: false, creatorAdmin: false, creatorProposer: false },
        governor: { name: F3_DAO.daoName, token: DAO.token, timelock: DAO.timelock, votingDelay: 60n, votingPeriod: 300n, proposalThreshold: F3_DAO.proposalThreshold, quorumNumerator: 1n, clockMode: "mode=timestamp", manager: F3_CREATOR },
        token: { name: F3_DAO.tokenName, symbol: F3_DAO.tokenSymbol, totalSupply: F3_DAO.totalSupply, creatorBalance: SHARE, treasuryBalance: F3_DAO.totalSupply - SHARE, creatorVotes: SHARE, creatorDelegate: F3_CREATOR },
    };
}

describe("F3 profile (config.ts)", () => {
    const launch = { deployer: "0x6849E71a31698bdAD51EEC92C828A402D4A844D7", ...{ timelock: DAO.timelock, governor: DAO.governor, daoToken: DAO.token } } as const;

    it("is mainnetProfile's rules with a testnet name, its own records and the creator as proposer", () => {
        const p = f3Profile(launch);
        const m = mainnetProfile(launch);
        assert.equal(p.name, "testnet");
        assert.equal(p.deploymentsDir, "testnet-f3");
        assert.equal(p.proposer, F3_CREATOR);
        assert.equal(p.proxyNonce, MAINNET_PROXY_NONCE);
        assert.equal(p.feeManager, "FeeManagerV2");
        assert.equal(p.factoryProxy, m.factoryProxy);
        assert.equal(p.factoryProxy, getContractAddress({ from: launch.deployer, nonce: BigInt(MAINNET_PROXY_NONCE) }));
        assert.equal(p.timelockAlias, l1ToL2Alias(DAO.timelock));
        assert.equal(p.missing, undefined);
    });

    it("refuses to plan while the DAO isn't in the launch file", () => {
        const p = f3Profile({ ...launch, timelock: null, governor: null, daoToken: null });
        assert.deepEqual(p.missing, ["timelock", "daoToken"]);
    });

    it("every chain fresh; the registry and the 1 h accept time on Sepolia only; owners timelock / alias", () => {
        const c = f3Chains(f3Profile(launch));
        assert.deepEqual(Object.values(c).map((x) => x.mode), ["fresh", "fresh", "fresh"]);
        assert.equal(c.sepoliaF3.agentRegistry, true);
        assert.ok(!c.arbitrumSepoliaF3.agentRegistry && !c.baseSepoliaF3.agentRegistry);
        assert.equal(c.sepoliaF3.owner, DAO.timelock);
        assert.equal(c.arbitrumSepoliaF3.owner, l1ToL2Alias(DAO.timelock));
        assert.equal(c.baseSepoliaF3.owner, l1ToL2Alias(DAO.timelock));
        assert.equal(c.sepoliaF3.sellerAcceptTime, 3600n);
        assert.equal(c.baseSepoliaF3.sellerAcceptTime, 7n * 86400n);
        assert.deepEqual(Object.values(c).map((x) => x.chainId), [11155111, 421614, 84532]);
        assert.deepEqual(Object.values(c).map((x) => ownerOf(x)), [DAO.timelock, l1ToL2Alias(DAO.timelock), l1ToL2Alias(DAO.timelock)]);
    });

    it("the committed launch file is the DAO made on Sepolia", () => {
        assert.equal(F3.timelock, DAO.timelock);
        assert.equal(F3.governor, DAO.governor);
        assert.equal(F3.daoToken, DAO.token);
        assert.equal(F3_CHAINS.sepoliaF3.profile, F3);
    });

    it("govern.ts: the creator proposes and votes, the test key queues and executes; funding only to known keys", () => {
        assert.equal(senderFor(F3_CHAINS.sepoliaF3, "propose").from, F3_CREATOR);
        assert.equal(senderFor(F3_CHAINS.sepoliaF3, "vote").keyEnv, "TESTNET_VOTER_KEY_FILE");
        assert.equal(checkFunding("sepolia", F3.deployer, "0.01").to, getAddress(F3.deployer));
        assert.equal(checkFunding("sepolia", F3_CREATOR, "0.01").to, F3_CREATOR);
        assert.throws(() => checkFunding("sepolia", DAO.timelock, "0.01"));
    });
});

describe("F3 test DAO read-back (runbook L2)", () => {
    it("a DAO as made passes every check", () => {
        const c = daoChecks(goodReads());
        assert.deepEqual(c.filter((x) => !x.ok), []);
    });

    const bad: [string, (r: DaoReads) => void][] = [
        ["the creator kept the timelock's admin role", (r) => (r.timelock.creatorAdmin = true)],
        ["DAOLand's factory kept the admin role", (r) => (r.timelock.factoryAdmin = true)],
        ["the governor can't propose to the timelock", (r) => (r.timelock.governorProposer = false)],
        ["a 3-hour timelock", (r) => (r.timelock.minDelay = 10_800n)],
        ["another quorum", (r) => (r.governor.quorumNumerator = 4n)],
        ["a governor wired to another timelock", (r) => (r.governor.timelock = zeroAddress)],
        ["a block-number clock", (r) => (r.governor.clockMode = "mode=blocknumber&from=default")],
        ["the creator holds nothing", (r) => ((r.token.creatorBalance = 0n), (r.token.creatorVotes = 0n))],
        ["the creator's votes not delegated", (r) => ((r.token.creatorVotes = 0n), (r.token.creatorDelegate = zeroAddress))],
        ["another supply", (r) => (r.token.totalSupply = F3_DAO.totalSupply * 2n)],
    ];
    for (const [what, edit] of bad) {
        it(`refuses: ${what}`, () => {
            const r = goodReads();
            edit(r);
            assert.ok(daoChecks(r).some((x) => !x.ok));
        });
    }
});

describe("F3 launch file (f3.ts dao fill)", () => {
    it("fills nulls and keeps the same values", () => {
        const f = filledLaunch({ deployer: "0x6849E71a31698bdAD51EEC92C828A402D4A844D7", timelock: null, governor: null, daoToken: null }, DAO);
        assert.equal(f.timelock, DAO.timelock);
        assert.equal(f.daoToken, DAO.token);
        assert.deepEqual(filledLaunch(f, DAO), f);
    });

    it("never overwrites a different DAO", () => {
        assert.throws(() => filledLaunch({ timelock: "0x0000000000000000000000000000000000000001", governor: null, daoToken: null }, DAO), SendRefused);
    });
});

describe("F3 proposal (runbook L7)", () => {
    const registry: Address = "0xdee8F5E9E5502cE366F4c0c4E028aB1405bc091F";
    const factory = F3.factoryProxy;
    const semver = (chain: string): DaoAction => ({ chain, target: factory, signature: "setImplementationSemver(uint256,string)", args: [2n, "2.0.0"], why: "label" });
    const actions = () => [
        { chain: F3_CHAINS.sepoliaF3, daoActions: [semver("sepoliaF3"), { chain: "sepoliaF3", target: registry, signature: "setMinStablecoinStake(uint256)", args: [10n * 10n ** 18n], why: "$10" }] },
        { chain: F3_CHAINS.arbitrumSepoliaF3, daoActions: [semver("arbitrumSepoliaF3")] },
        { chain: F3_CHAINS.baseSepoliaF3, daoActions: [semver("baseSepoliaF3")] },
    ];

    it("the plan's DAO actions, to the F3 timelock, through the Sepolia bridges", () => {
        const input = f3Input(actions(), 1);
        assert.match(input.title, /^ZIP-001 \(test\)/);
        assert.equal(input.timelock, F3.timelock);
        assert.deepEqual(input.actions.map((a) => a.chain), ["ethereum", "ethereum", "arbitrum", "base"]);
        const p = buildProposal(input, { timelock: F3.timelock });
        const g = p.governor;
        assert.equal(getAddress(g.targets[0]), getAddress(factory));
        assert.equal(getAddress(g.targets[1]), registry);
        assert.deepEqual(decodeFunctionData({ abi: parseAbi(["function setMinStablecoinStake(uint256)"]), data: g.calldatas[1] }).args, [10n * 10n ** 18n]);
        assert.equal(getAddress(g.targets[2]), getAddress(SEPOLIA_BRIDGE.arbitrumInbox));
        assert.equal(getAddress(g.targets[3]), getAddress(SEPOLIA_BRIDGE.baseOptimismPortal));
        for (const m of p.messages.slice(2)) assert.equal(getAddress(m.l2.calls[0].target), getAddress(factory));
        assert.ok(BigInt(p.executeValueWei) > 0n, "the Arbitrum ticket is paid by execute");
    });

    it("refuses an empty proposal", () => {
        assert.throws(() => f3Input(actions().map((a) => ({ ...a, daoActions: [] })), 1), SendRefused);
    });
});
