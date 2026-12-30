/**
 * @fileoverview Cross-chain governance end to end on forks (docs/v2-spec.md §15.5).
 *
 * Runs only with ZENLAND_FORK=1 (public RPCs; every transaction happens in local forks, nothing is sent to a chain):
 *   ZENLAND_FORK=1 npx hardhat test nodejs test/typescript/v2/CrossChainGovernanceFork.test.ts
 *
 * 1. On Arbitrum, Base and Polygon forks: a real EscrowFactoryV2 proxy (initializeFresh) and FeeManager, owned by
 *    alias(timelock) on Arbitrum/Base and by a fresh FxGovernanceReceiver on Polygon.
 * 2. The builder (deploy/governance/crossChain.ts) makes one proposal: on each chain set sellerAcceptTime and the fee
 *    treasury (Polygon: both in one batch).
 * 3. On an Ethereum fork, a real timelock (the old DAO's, standing in for the new one, Z19) schedules it, waits its 3 h delay and executes it with the executor's ETH.
 * 4. From the real bridge events of that transaction: Arbitrum's MessageDelivered/InboxMessageDelivered, Base's
 *    TransactionDeposited, Polygon's StateSynced, the test checks the L2 sender each bridge reports and replays the
 *    message on its fork: Arbitrum and Base as that sender with the message's gas limit; Polygon through the real
 *    StateReceiver.commitState (Bor's system address) → real FxChild → receiver.
 * 5. The targets' values change; anyone else is refused, including a message someone else sends through FxRoot.
 *
 * Not covered locally: ArbOS's own ticket redeem and the OP deposit transaction type. Step 8 rehearses those on
 * Arbitrum Sepolia and Base Sepolia.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import {
    decodeAbiParameters,
    decodeEventLog,
    decodeFunctionData,
    encodeFunctionData,
    formatEther,
    getAddress,
    keccak256,
    parseAbi,
    parseUnits,
    sliceHex,
    hexToBigInt,
    toRlp,
    zeroHash,
    type Address,
    type Hex,
    type Log,
} from "viem";
import { BRIDGE, buildProposal as buildWith, type ProposalInput } from "../../../deploy/governance/crossChain.ts";
import { TIMELOCK, TIMELOCK_ALIAS } from "../../../deploy/v2/config.ts";

/**
 * The new DAO's timelock (Z19) doesn't exist yet, so the old DAO's real TimelockController on Ethereum stands in for
 * it: the builder is given it as the launch timelock. What is tested (the bridges, the senders they report, the
 * receiver) doesn't depend on which timelock it is.
 */
const buildProposal = (input: ProposalInput) => buildWith(input, { timelock: TIMELOCK });

const RUN = process.env.ZENLAND_FORK === "1";

const STATE_RECEIVER: Address = "0x0000000000000000000000000000000000001001";
const BOR_SYSTEM: Address = "0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE";
const NEW_ACCEPT_TIME = 2n * 86400n;
const NEW_TREASURY: Address = "0x000000000000000000000000000000000000dEaD";

const EVENTS = parseAbi([
    "event InboxMessageDelivered(uint256 indexed messageNum, bytes data)",
    "event MessageDelivered(uint256 indexed messageIndex, bytes32 indexed beforeInboxAcc, address inbox, uint8 kind, address sender, bytes32 messageDataHash, uint256 baseFeeL1, uint64 timestamp)",
    "event TransactionDeposited(address indexed from, address indexed to, uint256 indexed version, bytes opaqueData)",
    "event StateSynced(uint256 indexed id, address indexed contractAddress, bytes data)",
    "event StateCommitted(uint256 indexed stateId, bool success)",
]);
const STATE_RECEIVER_ABI = parseAbi([
    "function commitState(uint256 syncTime, bytes recordBytes) returns (bool)",
    "function lastStateId() view returns (uint256)",
]);
/** OwnableUnauthorizedAccount(address): by name, or by selector where the ABI doesn't list it. */
const NOT_OWNER = /OwnableUnauthorizedAccount|0x118cdaa7/;
const FX_ROOT_ABI = parseAbi(["function sendMessageToChild(address _receiver, bytes _data)"]);

type Conn = Awaited<ReturnType<typeof hre.network.connect>>;

/** Factory proxy + FeeManager on an L2 fork, as step 2c will deploy them, owned by `owner`. */
async function deployZenland(conn: Conn, owner: Address) {
    const { viem } = conn;
    const [deployer] = await viem.getWalletClients();
    const sigDeployer = await viem.deployContract("Erc6492Deployer");
    const escrowV2 = await viem.deployContract("EscrowImplementationV2");
    const impl = await viem.deployContract("EscrowFactoryV2", [sigDeployer.address]);
    const feeManager = await viem.deployContract("FeeManager", [owner, deployer.account.address]);
    const init = encodeFunctionData({
        abi: impl.abi,
        functionName: "initializeFresh",
        args: [feeManager.address, owner, escrowV2.address, 7n * 86400n],
    });
    const proxy = await viem.deployContract("ERC1967Proxy", [impl.address, init]);
    const factory = await viem.getContractAt("EscrowFactoryV2", proxy.address);
    assert.equal(getAddress(await factory.read.owner()), getAddress(owner));
    assert.equal(await factory.read.sellerAcceptTime(), 7n * 86400n);
    return { factory, feeManager };
}

/** Sends `data` to `to` on a fork as `from` (impersonated), with a gas limit. Returns the receipt status. */
async function sendAs(conn: Conn, from: Address, to: Address, data: Hex, gas: bigint) {
    const { viem, networkHelpers } = conn;
    await networkHelpers.impersonateAccount(from);
    await networkHelpers.setBalance(from, parseUnits("10", 18));
    const wallet = await viem.getWalletClient(from);
    const pc = await viem.getPublicClient();
    try {
        const hash = await wallet.sendTransaction({ to, data, gas, account: from, chain: wallet.chain });
        return (await pc.waitForTransactionReceipt({ hash })).status;
    } catch {
        return "reverted" as const;
    } finally {
        await networkHelpers.stopImpersonatingAccount(from);
    }
}

function logsOf(logs: Log[], address: Address, eventName: (typeof EVENTS)[number]["name"]) {
    return logs
        .filter((l) => getAddress(l.address) === getAddress(address))
        .map((l) => {
            try {
                return decodeEventLog({ abi: EVENTS, data: l.data, topics: l.topics });
            } catch {
                return undefined;
            }
        })
        .filter((e) => e?.eventName === eventName) as any[];
}

/** Arbitrum's retryable message body (Inbox): 9 words, then the L2 calldata. */
function decodeRetryable(data: Hex) {
    const word = (i: number) => hexToBigInt(sliceHex(data, 32 * i, 32 * (i + 1)));
    const addr = (i: number) => getAddress(sliceHex(data, 32 * i + 12, 32 * (i + 1)));
    const len = Number(word(8));
    return {
        to: addr(0),
        l2CallValue: word(1),
        deposit: word(2),
        maxSubmissionCost: word(3),
        excessFeeRefundAddress: addr(4),
        callValueRefundAddress: addr(5),
        gasLimit: word(6),
        maxFeePerGas: word(7),
        data: len === 0 ? ("0x" as Hex) : sliceHex(data, 32 * 9, 32 * 9 + len),
    };
}

/** OP deposit opaqueData: mint (32) ‖ value (32) ‖ gasLimit (8) ‖ isCreation (1) ‖ data. */
function decodeDeposit(opaque: Hex) {
    return {
        mint: hexToBigInt(sliceHex(opaque, 0, 32)),
        value: hexToBigInt(sliceHex(opaque, 32, 64)),
        gasLimit: hexToBigInt(sliceHex(opaque, 64, 72)),
        isCreation: hexToBigInt(sliceHex(opaque, 72, 73)) === 1n,
        data: sliceHex(opaque, 73),
    };
}

/** Delivers one StateSynced payload on the Polygon fork the way Bor does: system address → StateReceiver.commitState. */
async function commitState(polygon: Conn, data: Hex) {
    const pc = await polygon.viem.getPublicClient();
    const next = (await pc.readContract({ address: STATE_RECEIVER, abi: STATE_RECEIVER_ABI, functionName: "lastStateId" })) + 1n;
    let idHex = next.toString(16);
    if (idHex.length % 2) idHex = "0" + idHex;
    const record = toRlp([`0x${idHex}`, BRIDGE.polygonFxChild, data]);
    const call = encodeFunctionData({
        abi: STATE_RECEIVER_ABI,
        functionName: "commitState",
        args: [BigInt(Math.floor(Date.now() / 1000)), record],
    });
    const status = await sendAs(polygon, BOR_SYSTEM, STATE_RECEIVER, call, 10_000_000n);
    assert.equal(status, "success", "commitState itself must not revert");
    const logs = await pc.getLogs({ address: STATE_RECEIVER, event: EVENTS[4], fromBlock: "latest" });
    const committed = logs.find((l) => l.args.stateId === next);
    assert.ok(committed, "StateCommitted emitted");
    return { stateId: next, success: committed.args.success as boolean };
}

describe("Cross-chain governance on forks (spec §15)", { skip: !RUN && "set ZENLAND_FORK=1" }, function () {
    it("the real timelock's proposal reaches Arbitrum, Base and Polygon, and nobody else's does", async function () {
        const arbitrum = await hre.network.connect("arbitrumFork");
        const base = await hre.network.connect("baseFork");
        const polygon = await hre.network.connect("polygonFork");
        const ethereum = await hre.network.connect("ethereumFork");

        // The alias is an address nobody has a key for and that has no code on either L2.
        for (const c of [arbitrum, base]) {
            const pc = await c.viem.getPublicClient();
            assert.equal(await pc.getCode({ address: TIMELOCK_ALIAS }), undefined, "alias has no code");
        }

        // 1. targets on the L2 forks
        const arb = await deployZenland(arbitrum, TIMELOCK_ALIAS);
        const bas = await deployZenland(base, TIMELOCK_ALIAS);
        const receiver = await polygon.viem.deployContract("FxGovernanceReceiver", [BRIDGE.polygonFxChild, TIMELOCK]);
        const pol = await deployZenland(polygon, receiver.address);

        // 2. the proposal
        const proposal = buildProposal({
            title: "Fork test: seller accept time and treasury on three chains",
            polygonReceiver: receiver.address,
            actions: [
                { chain: "arbitrum", target: arb.factory.address, signature: "setSellerAcceptTime(uint256)", args: [NEW_ACCEPT_TIME.toString()] },
                { chain: "arbitrum", target: arb.feeManager.address, signature: "setTreasury(address)", args: [NEW_TREASURY] },
                { chain: "base", target: bas.factory.address, signature: "setSellerAcceptTime(uint256)", args: [NEW_ACCEPT_TIME.toString()] },
                { chain: "base", target: bas.feeManager.address, signature: "setTreasury(address)", args: [NEW_TREASURY] },
                { chain: "polygon", target: pol.factory.address, signature: "setSellerAcceptTime(uint256)", args: [NEW_ACCEPT_TIME.toString()] },
                { chain: "polygon", target: pol.feeManager.address, signature: "setTreasury(address)", args: [NEW_TREASURY] },
            ],
        });
        assert.deepEqual(proposal.messages.map((m) => m.chain), ["arbitrum", "arbitrum", "base", "base", "polygon"]);

        // 3. the real timelock on an Ethereum fork: schedule (as a proposer the timelock itself grants), wait, execute
        const { viem: eth, networkHelpers: ethHelpers } = ethereum;
        const ethPc = await eth.getPublicClient();
        const [proposer, executor, attacker] = await eth.getWalletClients();
        const timelock = await eth.getContractAt("DAOTimelock", TIMELOCK);
        assert.equal(await ethPc.getBalance({ address: TIMELOCK }), 0n, "the timelock holds no ETH");
        const delay = await timelock.read.getMinDelay();
        assert.equal(delay, 10800n);
        await ethHelpers.impersonateAccount(TIMELOCK);
        await ethHelpers.setBalance(TIMELOCK, parseUnits("1", 18));
        await timelock.write.grantRole([await timelock.read.PROPOSER_ROLE(), proposer.account.address], { account: TIMELOCK });
        await ethHelpers.stopImpersonatingAccount(TIMELOCK);
        await ethHelpers.setBalance(TIMELOCK, 0n);

        const { targets, values, calldatas } = proposal.governor;
        const salt = proposal.descriptionHash;
        await timelock.write.scheduleBatch([targets, values, calldatas, zeroHash, salt, delay], { account: proposer.account });
        await ethHelpers.time.increase(Number(delay) + 1);
        const executeHash = await timelock.write.executeBatch([targets, values, calldatas, zeroHash, salt], {
            account: executor.account,
            value: proposal.executeValueWei,
        });
        const receipt = await ethPc.waitForTransactionReceipt({ hash: executeHash });
        assert.equal(receipt.status, "success");
        assert.equal(await ethPc.getBalance({ address: TIMELOCK }), 0n, "all of the executor's ETH went to the Inbox");
        console.error(
            `    execute: ${receipt.gasUsed} L1 gas, ${formatEther(proposal.executeValueWei)} ETH attached ` +
                `(${proposal.messages.filter((m) => m.chain === "arbitrum").length} Arbitrum tickets)`,
        );

        // 4a. Arbitrum: what the Inbox and Bridge recorded
        const inboxMsgs = logsOf(receipt.logs, BRIDGE.arbitrumInbox, "InboxMessageDelivered");
        const bridgeMsgs = logsOf(receipt.logs, BRIDGE.arbitrumBridge, "MessageDelivered");
        assert.equal(inboxMsgs.length, 2);
        assert.equal(bridgeMsgs.length, 2);
        const arbMessages = proposal.messages.filter((m) => m.chain === "arbitrum");
        for (let i = 0; i < 2; i++) {
            const delivered = bridgeMsgs[i].args;
            assert.equal(delivered.kind, 9, "L1MessageType_submitRetryableTx");
            assert.equal(getAddress(delivered.sender), TIMELOCK_ALIAS, "Arbitrum reports the timelock's alias as sender");
            assert.equal(delivered.messageDataHash, keccak256(inboxMsgs[i].args.data));
            const t = decodeRetryable(inboxMsgs[i].args.data);
            const expected = arbMessages[i].l2;
            assert.equal(t.to, expected.calls[0].target);
            assert.equal(t.data, expected.calls[0].data);
            assert.equal(t.l2CallValue, 0n);
            assert.equal(t.deposit, arbMessages[i].valueWei);
            assert.equal(t.gasLimit, expected.gasLimit);
            assert.equal(t.maxFeePerGas, expected.maxFeePerGas);
            assert.equal(t.excessFeeRefundAddress, TIMELOCK_ALIAS);
            assert.equal(t.callValueRefundAddress, TIMELOCK_ALIAS);
            assert.equal(await sendAs(arbitrum, getAddress(delivered.sender), t.to, t.data, t.gasLimit), "success");
        }
        assert.equal(await arb.factory.read.sellerAcceptTime(), NEW_ACCEPT_TIME);
        assert.equal(getAddress(await arb.feeManager.read.treasury()), NEW_TREASURY);

        // 4b. Base: the portal's deposits
        const deposits = logsOf(receipt.logs, BRIDGE.baseOptimismPortal, "TransactionDeposited");
        assert.equal(deposits.length, 2);
        const baseMessages = proposal.messages.filter((m) => m.chain === "base");
        for (let i = 0; i < 2; i++) {
            const { from, to, opaqueData } = deposits[i].args;
            assert.equal(getAddress(from), TIMELOCK_ALIAS, "Base reports the timelock's alias as sender");
            const d = decodeDeposit(opaqueData);
            assert.equal(getAddress(to), baseMessages[i].l2.calls[0].target);
            assert.equal(d.data, baseMessages[i].l2.calls[0].data);
            assert.equal(d.mint, 0n);
            assert.equal(d.value, 0n);
            assert.equal(d.isCreation, false);
            assert.equal(d.gasLimit, baseMessages[i].l2.gasLimit);
            assert.equal(await sendAs(base, getAddress(from), getAddress(to), d.data, d.gasLimit), "success");
        }
        assert.equal(await bas.factory.read.sellerAcceptTime(), NEW_ACCEPT_TIME);
        assert.equal(getAddress(await bas.feeManager.read.treasury()), NEW_TREASURY);

        // 4c. Polygon: StateSender → (Bor) → StateReceiver → FxChild → receiver
        const synced = logsOf(receipt.logs, BRIDGE.polygonStateSender, "StateSynced");
        assert.equal(synced.length, 1);
        assert.equal(getAddress(synced[0].args.contractAddress), getAddress(BRIDGE.polygonFxChild));
        const [rootSender, fxReceiver] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes" }], synced[0].args.data);
        assert.equal(getAddress(rootSender), getAddress(TIMELOCK), "FxRoot reports the timelock as root sender");
        assert.equal(getAddress(fxReceiver), getAddress(receiver.address));
        const ok = await commitState(polygon, synced[0].args.data);
        assert.equal(ok.success, true);
        const polPc = await polygon.viem.getPublicClient();
        const executed = await polPc.getContractEvents({ address: receiver.address, abi: receiver.abi, eventName: "MessageExecuted", fromBlock: "latest" });
        assert.equal(executed.length, 1);
        assert.equal(executed[0].args.stateId, ok.stateId);
        assert.equal(await pol.factory.read.sellerAcceptTime(), NEW_ACCEPT_TIME);
        assert.equal(getAddress(await pol.feeManager.read.treasury()), NEW_TREASURY);

        // 5. nobody else: the L1 timelock address itself (not aliased) and a stranger on Arbitrum/Base;
        //    a stranger's own FxRoot message on Polygon
        const setBack = encodeFunctionData({ abi: arb.factory.abi, functionName: "setSellerAcceptTime", args: [7n * 86400n] });
        for (const [conn, t] of [[arbitrum, arb], [base, bas]] as const) {
            for (const who of [getAddress(TIMELOCK), attacker.account.address]) {
                await conn.networkHelpers.setBalance(who, parseUnits("1", 18));
                await assert.rejects(t.factory.simulate.setSellerAcceptTime([7n * 86400n], { account: who }), NOT_OWNER);
                await assert.rejects(t.feeManager.simulate.setTreasury([who], { account: who }), NOT_OWNER);
                assert.equal(await sendAs(conn, who, t.factory.address, setBack, 300_000n), "reverted");
            }
            assert.equal(await t.factory.read.sellerAcceptTime(), NEW_ACCEPT_TIME);
        }
        const forged = buildProposal({
            title: "forged",
            polygonReceiver: receiver.address,
            actions: [{ chain: "polygon", target: pol.factory.address, signature: "setSellerAcceptTime(uint256)", args: ["604800"] }],
        }).messages[0];
        const { args: fxArgs } = decodeFunctionData({ abi: FX_ROOT_ABI, data: forged.l1Data });
        const forgedHash = await attacker.sendTransaction({ to: BRIDGE.polygonFxRoot, data: forged.l1Data, chain: attacker.chain });
        const forgedReceipt = await ethPc.waitForTransactionReceipt({ hash: forgedHash });
        const forgedSync = logsOf(forgedReceipt.logs, BRIDGE.polygonStateSender, "StateSynced");
        assert.equal(forgedSync.length, 1, "anyone can send through FxRoot…");
        const [forgedRoot] = decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes" }], forgedSync[0].args.data);
        assert.equal(getAddress(forgedRoot), getAddress(attacker.account.address));
        assert.equal(fxArgs[0], getAddress(receiver.address));
        const refused = await commitState(polygon, forgedSync[0].args.data);
        assert.equal(refused.success, false, "…but the receiver refuses a root sender other than the timelock");
        assert.equal(await pol.factory.read.sellerAcceptTime(), NEW_ACCEPT_TIME);
        const [, failedAt] = await receiver.read.failed([refused.stateId]);
        assert.equal(failedAt, 0n, "a refused sender is not a retryable failure");
    });
});
