/**
 * @fileoverview The launch test (deploy/v2/launch-test.ts, config.ts LAUNCH_TEST): mainnet's launch on the testnets. The
 * profile runs MAINNET's rules (fresh everywhere, proxy at MAINNET_PROXY_NONCE, FeeManagerV2, registry on the
 * Ethereum-side chain), reading back the DAOLand test DAO refuses a wrong DAO, the launch file is never overwritten, and
 * the proposal carries exactly the plan's DAO actions through the Sepolia bridges. No network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, getContractAddress, parseAbi, zeroAddress, type Address } from "viem";
import { LAUNCH_TEST, LAUNCH_TEST_CHAINS, LAUNCH_TEST_CREATOR, MAINNET_PROXY_NONCE, launchTestChains, launchTestProfile, mainnetProfile } from "../../../deploy/v2/config.ts";
import { LAUNCH_TEST_DAO, daoChecks, launchTestInput, filledLaunch, ownerOf, type DaoReads } from "../../../deploy/v2/launch-test.ts";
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
const SHARE = LAUNCH_TEST_DAO.totalSupply / 100n;

function goodReads(): DaoReads {
    return {
        dao: DAO,
        creator: LAUNCH_TEST_CREATOR,
        timelock: { minDelay: 60n, governorProposer: true, governorCanceller: true, anyoneExecutes: true, selfAdmin: true, factoryAdmin: false, creatorAdmin: false, creatorProposer: false },
        governor: { name: LAUNCH_TEST_DAO.daoName, token: DAO.token, timelock: DAO.timelock, votingDelay: 60n, votingPeriod: 300n, proposalThreshold: LAUNCH_TEST_DAO.proposalThreshold, quorumNumerator: 1n, clockMode: "mode=timestamp", manager: LAUNCH_TEST_CREATOR },
        token: { name: LAUNCH_TEST_DAO.tokenName, symbol: LAUNCH_TEST_DAO.tokenSymbol, totalSupply: LAUNCH_TEST_DAO.totalSupply, creatorBalance: SHARE, treasuryBalance: LAUNCH_TEST_DAO.totalSupply - SHARE, creatorVotes: SHARE, creatorDelegate: LAUNCH_TEST_CREATOR },
    };
}

describe("launch test profile (config.ts)", () => {
    const launch = { deployer: "0x6849E71a31698bdAD51EEC92C828A402D4A844D7", ...{ timelock: DAO.timelock, governor: DAO.governor, daoToken: DAO.token } } as const;

    it("is mainnetProfile's rules with a testnet name, its own records and the creator as proposer", () => {
        const p = launchTestProfile(launch);
        const m = mainnetProfile(launch);
        assert.equal(p.name, "testnet");
        assert.equal(p.deploymentsDir, "testnet-launch-test");
        assert.equal(p.proposer, LAUNCH_TEST_CREATOR);
        assert.equal(p.proxyNonce, MAINNET_PROXY_NONCE);
        assert.equal(p.feeManager, "FeeManagerV2");
        assert.equal(p.factoryProxy, m.factoryProxy);
        assert.equal(p.factoryProxy, getContractAddress({ from: launch.deployer, nonce: BigInt(MAINNET_PROXY_NONCE) }));
        assert.equal(p.timelockAlias, l1ToL2Alias(DAO.timelock));
        assert.equal(p.missing, undefined);
    });

    it("refuses to plan while the DAO isn't in the launch file", () => {
        const p = launchTestProfile({ ...launch, timelock: null, governor: null, daoToken: null });
        assert.deepEqual(p.missing, ["timelock", "daoToken"]);
    });

    it("every chain fresh; the registry and the 1 h accept time on Sepolia only; owners timelock / alias", () => {
        const c = launchTestChains(launchTestProfile(launch));
        assert.deepEqual(Object.values(c).map((x) => x.mode), ["fresh", "fresh", "fresh"]);
        assert.equal(c.sepoliaLaunchTest.agentRegistry, true);
        assert.ok(!c.arbitrumSepoliaLaunchTest.agentRegistry && !c.baseSepoliaLaunchTest.agentRegistry);
        assert.equal(c.sepoliaLaunchTest.owner, DAO.timelock);
        assert.equal(c.arbitrumSepoliaLaunchTest.owner, l1ToL2Alias(DAO.timelock));
        assert.equal(c.baseSepoliaLaunchTest.owner, l1ToL2Alias(DAO.timelock));
        assert.equal(c.sepoliaLaunchTest.sellerAcceptTime, 3600n);
        assert.equal(c.baseSepoliaLaunchTest.sellerAcceptTime, 7n * 86400n);
        assert.deepEqual(Object.values(c).map((x) => x.chainId), [11155111, 421614, 84532]);
        assert.deepEqual(Object.values(c).map((x) => ownerOf(x)), [DAO.timelock, l1ToL2Alias(DAO.timelock), l1ToL2Alias(DAO.timelock)]);
    });

    it("the committed launch file is the DAO made on Sepolia", () => {
        assert.equal(LAUNCH_TEST.timelock, DAO.timelock);
        assert.equal(LAUNCH_TEST.governor, DAO.governor);
        assert.equal(LAUNCH_TEST.daoToken, DAO.token);
        assert.equal(LAUNCH_TEST_CHAINS.sepoliaLaunchTest.profile, LAUNCH_TEST);
    });

    it("govern.ts: the creator proposes and votes, the test key queues and executes; funding only to known keys", () => {
        assert.equal(senderFor(LAUNCH_TEST_CHAINS.sepoliaLaunchTest, "propose").from, LAUNCH_TEST_CREATOR);
        assert.equal(senderFor(LAUNCH_TEST_CHAINS.sepoliaLaunchTest, "vote").keyEnv, "TESTNET_VOTER_KEY_FILE");
        assert.equal(checkFunding("sepolia", LAUNCH_TEST.deployer, "0.01").to, getAddress(LAUNCH_TEST.deployer));
        assert.equal(checkFunding("sepolia", LAUNCH_TEST_CREATOR, "0.01").to, LAUNCH_TEST_CREATOR);
        assert.throws(() => checkFunding("sepolia", DAO.timelock, "0.01"));
    });
});

describe("launch test DAO read back (dao check)", () => {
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
        ["another supply", (r) => (r.token.totalSupply = LAUNCH_TEST_DAO.totalSupply * 2n)],
    ];
    for (const [what, edit] of bad) {
        it(`refuses: ${what}`, () => {
            const r = goodReads();
            edit(r);
            assert.ok(daoChecks(r).some((x) => !x.ok));
        });
    }
});

describe("launch test file (launch-test.ts dao fill)", () => {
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

describe("launch test proposal", () => {
    const registry: Address = "0xdee8F5E9E5502cE366F4c0c4E028aB1405bc091F";
    const factory = LAUNCH_TEST.factoryProxy;
    const semver = (chain: string): DaoAction => ({ chain, target: factory, signature: "setImplementationSemver(uint256,string)", args: [2n, "2.0.0"], why: "label" });
    const actions = () => [
        { chain: LAUNCH_TEST_CHAINS.sepoliaLaunchTest, daoActions: [semver("sepoliaLaunchTest"), { chain: "sepoliaLaunchTest", target: registry, signature: "setMinStablecoinStake(uint256)", args: [10n * 10n ** 18n], why: "$10" }] },
        { chain: LAUNCH_TEST_CHAINS.arbitrumSepoliaLaunchTest, daoActions: [semver("arbitrumSepoliaLaunchTest")] },
        { chain: LAUNCH_TEST_CHAINS.baseSepoliaLaunchTest, daoActions: [semver("baseSepoliaLaunchTest")] },
    ];

    it("the plan's DAO actions, to the test DAO's timelock, through the Sepolia bridges", () => {
        const input = launchTestInput(actions(), 1);
        assert.match(input.title, /^ZIP-001 \(test\)/);
        assert.equal(input.timelock, LAUNCH_TEST.timelock);
        assert.deepEqual(input.actions.map((a) => a.chain), ["ethereum", "ethereum", "arbitrum", "base"]);
        const p = buildProposal(input, { timelock: LAUNCH_TEST.timelock });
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
        assert.throws(() => launchTestInput(actions().map((a) => ({ ...a, daoActions: [] })), 1), SendRefused);
    });
});
