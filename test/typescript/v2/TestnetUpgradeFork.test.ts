/**
 * @fileoverview T7b rehearsed on forks (v2-plan F1t, spec D23): the live testnet factory (test DAO 3's stack, T2c)
 * takes the fresh-only EscrowFactoryV2 by a plain `upgradeToAndCall(impl, 0x)` from its owner, and nothing that lives
 * on it breaks.
 *
 * Runs only with ZENLAND_FORK=1, on the production build (the bytes T7b deploys; deploy/v2/check.ts compares with them):
 *   ZENLAND_FORK=1 npx hardhat test nodejs --build-profile production test/typescript/v2/TestnetUpgradeFork.test.ts
 * Reads Sepolia, Arbitrum Sepolia and Base Sepolia through public RPCs; every transaction happens in a local fork.
 * Run it from branch `v2-testnet`: the testnet stack was built before v2's comment edits (C1), which moved the CreateX
 * addresses of escrow v2 and the 6492 helper, so on `v2` the live SIG_DEPLOYER no longer matches this build's.
 *
 * Per chain:
 * 1. Before: every getter and raw slots 0–8 (+ the OpenZeppelin namespaces) of the live proxy; every escrow the live
 *    factory made (events) has isEscrow. Deals made on the fork with the old code, left half-way: offers (released
 *    later, in dispute with the agent invited, published, approved, revoked), orders (named seller pending, open with
 *    an applicant); Sepolia also v1 escrows on the v1 copy with an agent registered on the v1 registry (one case
 *    opened before the upgrade, one after).
 * 2. As the owner (Sepolia: test DAO 3's timelock; L2s: its alias): upgradeToAndCall(F1 build with the live
 *    SIG_DEPLOYER, 0x).
 * 3. After: implementation slot moved, everything else identical; deploy/v2/check.ts (check-chain) has no FAIL; every
 *    live escrow and every fork deal still has isEscrow; the live deals still open are finished (release, accept,
 *    cancel, agent decides); the half-way fork deals finish, v1 ones through the old registry (onCaseClosed and
 *    onCaseOpened ask the upgraded factory's isEscrow); new offer, private publish (D22), open and named orders work;
 *    the v1 path and initializeFresh are refused; registerImplementation refuses a v1 escrow.
 * S3d runs it again for spec D24: before, a private order's text is refused; after, a private order (named seller or
 * sellers apply) carries its locked text in OrderTermsText.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import {
    createPublicClient,
    decodeEventLog,
    encodeAbiParameters,
    getAbiItem,
    getAddress,
    http,
    keccak256,
    numberToHex,
    parseEther,
    parseUnits,
    toEventSelector,
    toFunctionSelector,
    toHex,
    zeroAddress,
    type Abi,
    type AbiEvent,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { OFFER_TYPES } from "./offerTypes.js";
import { TESTNET_CHAINS, type ChainConfig, type TestnetChainName } from "../../../deploy/v2/config.ts";
import { TEST_DEPLOYER } from "../../../deploy/v2/testnet.ts";
import { runChecks } from "../../../deploy/v2/check.ts";
import { loadRelease } from "../../../deploy/v2/release.ts";

const RUN = process.env.ZENLAND_FORK === "1";
/** A locked terms text in the SDK's `zl1.` shape (the contract never reads it). */
const LOCKED_TEXT = "zl1.AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8w";

const SLOT = {
    eip1967Impl: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
    initializable: "0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00",
    ownable: "0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300",
    reentrancy: "0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00",
    factoryV2: "0x881fe7a388264216ef202e24b4866c0cc8f70c5866298c39402cf3135ee12400",
} as const;
const USDC_BALANCE_SLOT = 9n; // Circle FiatToken v2.2: balanceAndBlacklistStates (balance in the low 255 bits)

/** Blocks where each testnet's factory proxy was made (deploy/deployments/testnet-launch-3). */
const FACTORY_START_BLOCK: Record<TestnetChainName, bigint> = {
    sepolia: 12_361_980n,
    arbitrumSepolia: 338_692_570n,
    baseSepolia: 73_325_577n,
};
const SEPOLIA_V1 = {
    registry: "0x590dE0ECf071A4AED6541D29de83cb49Abfe3D4f" as Address,
    daoToken: "0xA1E47910fa48073d69AC54C65CAE5968A38fEC22" as Address, // test DAO 3's tZEN
};

/** EscrowImplementationV2.state() values (EscrowTypesV2.EscrowState). */
const S = { PENDING: 0, ACTIVE: 1, FULFILLED: 2, RELEASED: 3, DISPUTED: 4, AGENT_INVITED: 5, AGENT_RESOLVED: 6, REFUNDED: 7, SPLIT: 8, OPEN: 9 } as const;

describe("T7b rehearsal: the testnet factory takes the fresh-only build (D23)", { skip: !RUN && "set ZENLAND_FORK=1" }, function () {
    for (const name of ["sepolia", "arbitrumSepolia", "baseSepolia"] as const) {
        it(`${name}: upgrade keeps state, live and half-way deals finish, new flows work`, async function () {
            await rehearse(name);
        });
    }
});

async function rehearse(name: TestnetChainName) {
    const chain: ChainConfig = TESTNET_CHAINS[name];
    const release = loadRelease({ deployer: chain.profile.deployer }); // refuses a non-production build
    const FACTORY = chain.profile.factoryProxy;
    const usdcAddress = chain.tokens[0].address;
    const log = (s: string) => console.error(`  [${name}] ${s}`);

    const { viem, networkHelpers } = await hre.network.connect(`${name}Fork`);
    const pc = (await viem.getPublicClient()) as unknown as PublicClient;
    const forkBlock = await pc.getBlockNumber();
    const remote = createPublicClient({ transport: http(chain.rpc) }) as PublicClient;
    const [deployer, buyer, seller, agent, applicant, v1Agent] = await viem.getWalletClients();

    const oldF = await viem.getContractAt("EscrowFactory", FACTORY); // v1 ABI: the live code still has createEscrow
    const f = await viem.getContractAt("EscrowFactoryV2", FACTORY);
    const usdc = await viem.getContractAt("MockERC20", usdcAddress); // ERC-20 ABI is enough
    const escrowAt = (a: Address) => viem.getContractAt("EscrowImplementationV2", a);
    const as = async (who: Address) => {
        await networkHelpers.impersonateAccount(who);
        await networkHelpers.setBalance(who, parseEther("10"));
        return { account: who };
    };

    const owner = getAddress(await f.read.owner());
    assert.equal(owner, getAddress(chain.owner as Address), "the live owner is the profile's (test DAO 3's timelock / alias)");
    const liveSigDeployer = getAddress(await f.read.SIG_DEPLOYER());
    assert.equal(liveSigDeployer, getAddress(release.sigDeployer), "the live SIG_DEPLOYER is this release's CreateX address");

    // ── 1. before ─────────────────────────────────────────────────────────────────────────────────────────────
    const snapshot = async () => ({
        slots: await Promise.all(
            [...Array.from({ length: 9 }, (_, i) => numberToHex(i, { size: 32 })), SLOT.initializable, SLOT.ownable, SLOT.reentrancy, SLOT.factoryV2].map(
                (slot) => pc.getStorageAt({ address: FACTORY, slot: slot as Hex }),
            ),
        ),
        owner: await f.read.owner(),
        latestVersion: await f.read.latestVersion(),
        impl1: await f.read.escrowImplementations([1n]),
        impl2: await f.read.escrowImplementations([2n]),
        semver1: await f.read.implementationSemver([1n]),
        semver2: await f.read.implementationSemver([2n]),
        feeManager: await f.read.feeManager(),
        agentResponseTime: await f.read.agentResponseTime(),
        sellerAcceptTime: await f.read.sellerAcceptTime(),
        domainSeparator: await f.read.domainSeparator(),
        eip712Domain: await f.read.eip712Domain(),
        sigDeployer: await f.read.SIG_DEPLOYER(),
    });
    const before = await snapshot();
    const checksBefore = await runChecks(pc, chain, release);
    assert.ok(checksBefore.failed > 0, "before the upgrade the live code is not this build (check FAILs on the implementation)");

    const live = await liveEscrows(remote, FACTORY, FACTORY_START_BLOCK[name], forkBlock, f.abi as Abi, oldF.abi as Abi);
    log(`${live.v2.length} v2 and ${live.v1.length} v1 escrows made by the live factory; fork block ${forkBlock}`);
    for (const e of [...live.v2, ...live.v1]) assert.equal(await f.read.isEscrow([e]), true, `live escrow ${e} is recorded`);

    // Money for the fork's test accounts.
    const fund = async (who: Address, amount: bigint) => {
        const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, USDC_BALANCE_SLOT]));
        await networkHelpers.setStorageAt(usdcAddress, slot, amount);
        assert.equal(await usdc.read.balanceOf([who]), amount, "USDC balance slot (FiatToken v2.2 slot 9)");
    };
    await fund(buyer.account.address, parseUnits("10000", 6));
    await usdc.write.approve([FACTORY, parseUnits("10000", 6)], { account: buyer.account });

    const chainId = await pc.getChainId();
    const domain = { name: "Zenland", version: "2", chainId, verifyingContract: FACTORY } as const;
    const amount = parseUnits("10", 6);
    let saltN = 0;
    const offer = async (over: Partial<Record<string, unknown>> = {}) => ({
        seller: seller.account.address,
        buyer: zeroAddress as Address,
        token: usdcAddress,
        amount,
        agent: agent.account.address,
        agentAssignmentFeeBps: 100n,
        agentDisputeFeeBps: 300n,
        buyerProtectionTime: 86_400n,
        termsHash: keccak256(toHex(`F1t terms ${name}`)),
        title: "F1t fork offer",
        salt: keccak256(toHex(`F1t-offer-${name}-${forkBlock}-${saltN++}`)),
        validUntil: BigInt((await pc.getBlock()).timestamp) + 30n * 86_400n,
        version: 2n,
        openMarket: false,
        ...over,
    });
    type Offer = Awaited<ReturnType<typeof offer>>;
    const sign = (o: Offer) => seller.signTypedData({ domain, types: OFFER_TYPES, primaryType: "Offer", message: o as any });
    const order = (over: Partial<Record<string, unknown>> = {}) => ({
        salt: keccak256(toHex(`F1t-order-${name}-${forkBlock}-${saltN++}`)),
        seller: zeroAddress as Address,
        token: usdcAddress,
        amount,
        agent: agent.account.address,
        agentAssignmentFeeBps: 100n,
        agentDisputeFeeBps: 300n,
        buyerProtectionTime: 86_400n,
        termsHash: keccak256(toHex(`F1t order terms ${name}`)),
        title: "F1t fork order",
        version: 2n,
        expectedEscrow: zeroAddress as Address,
        openMarket: false,
        ...over,
    });

    // Half-way deals made with the old code.
    const accept = async (o: Offer, sig: Hex) => {
        const q = await f.read.quoteOffer([o, sig]);
        await f.write.acceptOffer([o, sig], { account: buyer.account });
        return q.escrow as Address;
    };
    const oA = await offer();
    const toRelease = await accept(oA, await sign(oA));
    const oB = await offer();
    const disputed = await accept(oB, await sign(oB));
    await (await escrowAt(disputed)).write.openDispute({ account: buyer.account });
    await (await escrowAt(disputed)).write.inviteAgent({ account: seller.account });

    const oPub = await offer({ openMarket: true });
    const sigPub = await sign(oPub);
    await f.write.publishOffer([oPub, sigPub, ""], { account: deployer.account }); // anyone may publish
    const oApproved = await offer();
    await f.write.approveOffer([await f.read.hashOffer([oApproved])], { account: seller.account });
    const oRevoked = await offer();
    const sigRevoked = await sign(oRevoked);
    await f.write.revokeOffer([await f.read.hashOffer([oRevoked])], { account: seller.account });

    const pNamed = order({ seller: seller.account.address });
    const qNamed = await f.read.quoteOrder([pNamed, buyer.account.address]);
    await f.write.createOrder([pNamed, ""], { account: buyer.account });
    const pOpen = order({ openMarket: true });
    const qOpen = await f.read.quoteOrder([pOpen, buyer.account.address]);
    await f.write.createOrder([pOpen, "Open order text"], { account: buyer.account });
    await (await escrowAt(qOpen.escrow)).write.applyToOrder(["I can do it"], { account: applicant.account });
    // S3d: the live code still refuses a private order's text (spec D24 lifts this).
    await revertsWith(
        f.write.createOrder([order({ seller: seller.account.address }), LOCKED_TEXT], { account: buyer.account }),
        "Factory__TermsTextNotListed()",
    );
    const forkDeals = [toRelease, disputed, qNamed.escrow as Address, qOpen.escrow as Address];

    // Sepolia: v1 escrows on the v1 copy, with an agent on the v1 registry (none is registered today: register one).
    let v1: Awaited<ReturnType<typeof v1Setup>> | undefined;
    // Only while the live code still has the v1 path (T7b's rehearsal): since T7b it is gone (S3d's rehearsal skips this).
    const liveHasV1 = await oldF.read.defaultVersion().then(
        () => true,
        () => false,
    );
    if (name === "sepolia" && liveHasV1) v1 = await v1Setup();

    // ── 2. the upgrade, as T7b's vote will execute it ─────────────────────────────────────────────────────────
    const impl = await viem.deployContract("EscrowFactoryV2", [liveSigDeployer]);
    await oldF.write.upgradeToAndCall([impl.address, "0x"], await as(owner));
    await networkHelpers.stopImpersonatingAccount(owner);

    // ── 3. after ──────────────────────────────────────────────────────────────────────────────────────────────
    const implSlot = await pc.getStorageAt({ address: FACTORY, slot: SLOT.eip1967Impl });
    assert.equal(getAddress(`0x${implSlot!.slice(26)}`), getAddress(impl.address), "implementation slot = F1's build");
    assert.deepEqual(await snapshot(), before, "every getter, raw slot 0–8, _initialized, owner, guard and the ERC-7201 base unchanged");
    const checksAfter = await runChecks(pc, chain, release);
    for (const l of checksAfter.lines) if (l.status !== "ok") log(`check ${l.status}: ${l.what}${l.detail ? `: ${l.detail}` : ""}`);
    assert.equal(checksAfter.failed, 0, "check-chain: no FAIL after the upgrade");
    log(`check-chain after: ${checksAfter.lines.length - checksAfter.failed - checksAfter.pending} ok, ${checksAfter.pending} pending`);

    for (const e of [...live.v2, ...live.v1, ...forkDeals]) assert.equal(await f.read.isEscrow([e]), true, `${e} still recorded`);

    // Live deals still open finish (from their real parties, impersonated).
    let finished = 0;
    for (const e of live.v2) if (await finishLive(e)) finished++;
    log(`${finished} live v2 deals were still open and finished after the upgrade`);

    // Half-way fork deals finish.
    const sellerUsdc0 = await usdc.read.balanceOf([seller.account.address]);
    await (await escrowAt(toRelease)).write.release({ account: buyer.account });
    assert.equal((await usdc.read.balanceOf([seller.account.address])) - sellerUsdc0, amount, "released offer paid the seller");
    await (await escrowAt(disputed)).write.agentResolve([5000n, 5000n], { account: agent.account });
    assert.equal(await (await escrowAt(disputed)).read.state(), S.AGENT_RESOLVED);
    const named = await escrowAt(qNamed.escrow);
    await named.write.accept({ account: seller.account });
    await named.write.release({ account: buyer.account });
    assert.equal(await named.read.state(), S.RELEASED);
    const open = await escrowAt(qOpen.escrow);
    await open.write.assignSeller([applicant.account.address], { account: buyer.account });
    await open.write.release({ account: buyer.account });
    assert.equal(await open.read.state(), S.RELEASED);

    // Offer statuses in the ERC-7201 namespace survived: published (signed) pays, approved pays with no signature,
    // revoked stays refused.
    assert.equal(await (await escrowAt(await accept(oPub, sigPub))).read.state(), S.ACTIVE, "offer published before the upgrade pays");
    assert.equal(await (await escrowAt(await accept(oApproved, "0x"))).read.state(), S.ACTIVE, "offer approved before the upgrade pays");
    await revertsWith(f.write.acceptOffer([oRevoked, sigRevoked], { account: buyer.account }), "Factory__OfferRevoked()");

    // New flows on the new code.
    const oNew = await offer();
    const fresh = await escrowAt(await accept(oNew, await sign(oNew)));
    await fresh.write.confirmFulfillment({ account: seller.account });
    await fresh.write.release({ account: buyer.account });
    assert.equal(await fresh.read.state(), S.RELEASED);

    const oPrivate = await offer({ buyer: applicant.account.address, openMarket: false }); // D22: private, named buyer
    const sigPrivate = await sign(oPrivate);
    // Audit A-28: only the seller makes a private offer public.
    await revertsWith(
        f.write.publishOffer([oPrivate, sigPrivate, "Private terms text"], { account: deployer.account }),
        "Factory__PrivateOfferNotFromSeller()",
    );
    const pubHash = await f.write.publishOffer([oPrivate, sigPrivate, "Private terms text"], { account: seller.account });
    const pubLogs = (await pc.waitForTransactionReceipt({ hash: pubHash })).logs.flatMap((l) => {
        try {
            return [decodeEventLog({ abi: f.abi as Abi, data: l.data, topics: l.topics as any })];
        } catch {
            return [];
        }
    });
    const published = pubLogs.find((e) => e.eventName === "OfferPublished") as any;
    assert.equal(published?.args.offer.openMarket, false, "D22: a private offer is published with openMarket = false");
    assert.ok(pubLogs.some((e) => e.eventName === "OfferTermsText"), "its text is emitted");
    await revertsWith(f.write.acceptOffer([oPrivate, sigPrivate], { account: buyer.account }), "Factory__OfferNotForYou(address)");
    await fund(applicant.account.address, parseUnits("100", 6));
    await usdc.write.approve([FACTORY, parseUnits("100", 6)], { account: applicant.account });
    const qPrivate = await f.read.quoteOffer([oPrivate, sigPrivate]);
    await f.write.acceptOffer([oPrivate, sigPrivate], { account: applicant.account });
    assert.equal(await (await escrowAt(qPrivate.escrow)).read.state(), S.ACTIVE, "the named buyer pays a published private offer");

    const pOpen2 = order({ openMarket: true, agent: zeroAddress, agentAssignmentFeeBps: 0n, agentDisputeFeeBps: 0n });
    const qOpen2 = await f.read.quoteOrder([pOpen2, buyer.account.address]);
    await f.write.createOrder([pOpen2, "text"], { account: buyer.account });
    assert.equal(await f.read.isEscrow([qOpen2.escrow]), true);
    const buyerUsdc0 = await usdc.read.balanceOf([buyer.account.address]);
    await (await escrowAt(qOpen2.escrow)).write.cancelOrder({ account: buyer.account });
    assert.equal((await usdc.read.balanceOf([buyer.account.address])) - buyerUsdc0, qOpen2.total, "cancelled open order refunds everything");

    // S3d (spec D24): a private order carries its locked text, named seller or sellers apply; an empty one emits none.
    const factoryEvents = async (hash: Hex) =>
        (await pc.waitForTransactionReceipt({ hash })).logs.flatMap((l) => {
            try {
                return [decodeEventLog({ abi: f.abi as Abi, data: l.data, topics: l.topics as any }) as any];
            } catch {
                return [];
            }
        });
    for (const p of [order({ seller: seller.account.address }), order()]) {
        const q = await f.read.quoteOrder([p, buyer.account.address]);
        const events = await factoryEvents(await f.write.createOrder([p, LOCKED_TEXT], { account: buyer.account }));
        const text = events.find((e) => e.eventName === "OrderTermsText");
        assert.equal(text?.args.escrow, getAddress(q.escrow), "OrderTermsText names the private order's escrow");
        assert.equal(text?.args.termsText, LOCKED_TEXT, "the locked text is emitted as sent");
        assert.equal(text?.args.salt, p.salt);
        assert.equal(await (await escrowAt(q.escrow)).read.state(), p.seller === zeroAddress ? S.OPEN : S.PENDING);
    }
    const pPlain = order({ seller: seller.account.address });
    const plainEvents = await factoryEvents(await f.write.createOrder([pPlain, ""], { account: buyer.account }));
    assert.ok(!plainEvents.some((e) => e.eventName === "OrderTermsText"), "a private order without a text emits none, as before");
    assert.equal(await f.read.escrowImplementations([2n]), before.impl2, "escrow version 2 unchanged");

    // Refused on the upgraded proxy.
    const createEscrowSel = "0x7d7b88b7";
    await assert.rejects(
        buyer.sendTransaction({ to: FACTORY, data: (createEscrowSel + "00".repeat(9 * 32)) as Hex }),
        "the v1 createEscrow is gone",
    );
    // initializeFresh never runs on the live proxy, not even from the owner: _initialized is already 2.
    await revertsWith(
        f.write.initializeFresh([before.feeManager, buyer.account.address, before.impl2, 3600n], { account: buyer.account }),
        "InvalidInitialization()",
    );
    await revertsWith(f.write.initializeFresh([before.feeManager, owner, before.impl2, 3600n], await as(owner)), "InvalidInitialization()");
    if (name === "sepolia") {
        // The v1 escrow can't be registered again under a new version.
        await revertsWith(f.write.registerImplementation([3n, before.impl1], await as(owner)), "Factory__NotApi2(uint256)");
    }
    await networkHelpers.stopImpersonatingAccount(owner);

    // Sepolia: the v1 escrows finish through the old registry, which asks the upgraded factory's isEscrow.
    if (v1) await v1.finish();

    assert.deepEqual((await snapshot()).slots.slice(2, 4), before.slots.slice(2, 4), "slots 2 and 3 never written by any of it");
    log("all green");

    // ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────

    /** Moves one live deal to a terminal state from its real parties; false if it was already finished. */
    async function finishLive(e: Address): Promise<boolean> {
        const c = await escrowAt(e);
        const state = Number(await c.read.state());
        const [b, s, a] = [await c.read.buyer(), await c.read.seller(), await c.read.agent()];
        switch (state) {
            case S.PENDING:
                await c.write.accept(await as(s));
                await c.write.release(await as(b));
                break;
            case S.ACTIVE:
            case S.FULFILLED:
                await c.write.release(await as(b));
                break;
            case S.OPEN:
                await c.write.cancelOrder(await as(b));
                break;
            case S.DISPUTED:
                if (a === zeroAddress) return false;
                await c.write.inviteAgent(await as(b));
                await c.write.agentResolve([5000n, 5000n], await as(a));
                break;
            case S.AGENT_INVITED:
                await c.write.agentResolve([5000n, 5000n], await as(a));
                break;
            default:
                return false;
        }
        const end = Number(await c.read.state());
        assert.ok([S.RELEASED, S.AGENT_RESOLVED, S.REFUNDED, S.SPLIT].includes(end as any), `live deal ${e} finished (state ${end})`);
        return true;
    }

    async function v1Setup() {
        const registry = await viem.getContractAt("AgentRegistry", SEPOLIA_V1.registry);
        const zen = await viem.getContractAt("MockERC20", SEPOLIA_V1.daoToken);
        assert.equal(getAddress(await registry.read.escrowFactory()), getAddress(FACTORY));
        const stable = parseUnits("10", 6);
        const daoStake = await registry.read.minDaoTokenStake();
        await zen.write.transfer([v1Agent.account.address, daoStake], await as(TEST_DEPLOYER)); // the test key's tZEN reserve
        await networkHelpers.stopImpersonatingAccount(TEST_DEPLOYER);
        await fund(v1Agent.account.address, stable);
        await usdc.write.approve([SEPOLIA_V1.registry, stable], { account: v1Agent.account });
        await zen.write.approve([SEPOLIA_V1.registry, daoStake], { account: v1Agent.account });
        await registry.write.registerAgent([usdcAddress, stable, daoStake, 50n, 400n, "F1t fork agent", "fork"], { account: v1Agent.account });

        const v1Params = (salt: string) => ({
            userSalt: keccak256(toHex(`${salt}-${forkBlock}`)),
            seller: seller.account.address,
            agent: v1Agent.account.address,
            token: usdcAddress,
            amount,
            buyerProtectionTime: 86_400n,
            termsHash: keccak256(toHex("v1 terms")),
            version: 0n,
            expectedEscrow: zeroAddress as Address,
        });
        const make = async (salt: string) => {
            const at = await oldF.read.predictAddress([v1Params(salt).userSalt, buyer.account.address, 0n]);
            await oldF.write.createEscrow([v1Params(salt)], { account: buyer.account });
            const e = await viem.getContractAt("EscrowImplementation", at);
            assert.equal(await oldF.read.isEscrow([at]), true);
            return e;
        };
        const cases = async () => (await registry.read.getAgentInfo([v1Agent.account.address])).activeCases;
        // Case opened before the upgrade, closed after it.
        const openedBefore = await make("F1t-v1-a");
        await openedBefore.write.accept({ account: seller.account });
        await openedBefore.write.openDispute({ account: buyer.account });
        await openedBefore.write.inviteAgent({ account: seller.account });
        assert.equal(await cases(), 1n, "v1 registry counted the case (isEscrow through the old code)");
        // Accepted before the upgrade; its case opens and closes after it.
        const openedAfter = await make("F1t-v1-b");
        await openedAfter.write.accept({ account: seller.account });

        return {
            async finish() {
                await openedBefore.write.agentResolve([5000n, 5000n], { account: v1Agent.account });
                assert.equal(await cases(), 0n, "onCaseClosed passed the upgraded factory's isEscrow");
                await openedAfter.write.openDispute({ account: buyer.account });
                await openedAfter.write.inviteAgent({ account: buyer.account });
                assert.equal(await cases(), 1n, "onCaseOpened passed the upgraded factory's isEscrow");
                await openedAfter.write.agentResolve([10_000n, 0n], { account: v1Agent.account });
                assert.equal(await cases(), 0n);
            },
        };
    }
}

/**
 * A revert with this custom error. viem names it on some chain types and only prints the raw selector on others
 * (Base Sepolia's op fork: "unrecognized custom error (return data: 0x12bbd7d3)"), so either counts.
 */
async function revertsWith(p: Promise<unknown>, errorSignature: string) {
    const name = errorSignature.slice(0, errorSignature.indexOf("("));
    const selector = toFunctionSelector(errorSignature);
    await assert.rejects(p, (e: any) => {
        const text = `${e?.message ?? ""} ${e?.cause?.message ?? ""} ${e?.details ?? ""}`;
        assert.ok(text.includes(name) || text.includes(selector), `expected ${name} (${selector}), got: ${text.slice(0, 400)}`);
        return true;
    });
}

/** Every escrow the live factory made: EscrowCreatedV2 and v1's EscrowCreated, read from the real chain in chunks. */
async function liveEscrows(client: PublicClient, factory: Address, from: bigint, to: bigint, v2Abi: Abi, v1Abi: Abi) {
    const topic = (abi: Abi, name: string) => toEventSelector(getAbiItem({ abi, name }) as AbiEvent);
    const v2Topic = topic(v2Abi, "EscrowCreatedV2");
    const v1Topic = topic(v1Abi, "EscrowCreated");
    const v2: Address[] = [];
    const v1: Address[] = [];
    let step = 50_000n;
    for (let start = from; start <= to; ) {
        const end = start + step - 1n > to ? to : start + step - 1n;
        let logs;
        try {
            logs = await client.getLogs({ address: factory, fromBlock: start, toBlock: end });
        } catch (e) {
            if (step <= 1_000n) throw e;
            step /= 4n;
            continue;
        }
        for (const l of logs) {
            // Both events index the escrow first.
            if (l.topics[0] === v2Topic) v2.push(getAddress(`0x${l.topics[1]!.slice(26)}`));
            else if (l.topics[0] === v1Topic) v1.push(getAddress(`0x${l.topics[1]!.slice(26)}`));
        }
        start = end + 1n;
    }
    return { v2, v1 };
}
