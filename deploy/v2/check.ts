/**
 * @fileoverview Reads every value step 2c (and, on Ethereum, the step-9 DAO upgrade) should have set on a chain and
 * compares it with config.ts and this release's bytecode. Read-only.
 *
 * Each line is ok, FAIL, or "pending" (Ethereum before the DAO upgrade: the deployer's part can be done while the
 * proposal isn't). `allOk` = no FAIL and no pending.
 */

import { decodeErrorResult, encodeFunctionData, getAddress, numberToHex, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { AGENT_RESPONSE_TIME, CREATEX_CODEHASH, deploysRegistry, REGISTRY_V2_DEFAULTS, REGISTRY_V2_LAUNCH, V2_VERSION, type ChainConfig } from "./config.ts";
import { createAddress, sameRuntime, type Release } from "./release.ts";
import { readChainState, resolvedOwner } from "./state.ts";

export interface CheckLine {
    status: "ok" | "FAIL" | "pending";
    what: string;
    detail?: string;
}

const ABI = parseAbi([
    "function owner() view returns (address)",
    "function feeManager() view returns (address)",
    "function sellerAcceptTime() view returns (uint256)",
    "function agentResponseTime() view returns (uint256)",
    "function escrowImplementations(uint256) view returns (address)",
    "function latestVersion() view returns (uint256)",
    "function SIG_DEPLOYER() view returns (address)",
    "function implementationSemver(uint256) view returns (string)",
    "function eip712Domain() view returns (bytes1, string, string, uint256, address, bytes32, uint256[])",
    "function escrowApiVersion() view returns (uint256)",
    "function treasury() view returns (address)",
    "function getWhitelistedTokens() view returns (address[])",
    "function getTokenConfig(address) view returns ((bool isWhitelisted, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee))",
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)",
    "function FX_CHILD() view returns (address)",
    "function ROOT_OWNER() view returns (address)",
    "function daoToken() view returns (address)",
    "function minStablecoinStake() view returns (uint256)",
    "function minDaoTokenStake() view returns (uint256)",
    "function unstakeCooldown() view returns (uint256)",
    "function maxAssignmentFeeBps() view returns (uint256)",
    "function maxDisputeFeeBps() view returns (uint256)",
    "function mavMultiplier() view returns (uint256)",
]);

/** Deployer, proxy, timelock and Ethereum's kept contracts come from `chain.profile` (mainnet or the testnet launch). */
export async function runChecks(client: PublicClient, chain: ChainConfig, release: Release) {
    const { deployer: DEPLOYER, factoryProxy: FACTORY_PROXY, timelock: TIMELOCK } = chain.profile;
    const ETHEREUM_EXISTING = chain.profile.ethereum!; // "upgrade" chains only
    const lines: CheckLine[] = [];
    const add = (ok: boolean, what: string, detail?: string) => lines.push({ status: ok ? "ok" : "FAIL", what, detail });
    const pending = (what: string, detail?: string) => lines.push({ status: "pending", what, detail });
    const read = async <T>(address: Address, functionName: string, args: unknown[] = []): Promise<T | undefined> => {
        try {
            return (await client.readContract({ address, abi: ABI, functionName: functionName as any, args: args as any })) as T;
        } catch {
            return undefined;
        }
    };
    /** A raw factory slot (D23 removed the getters of slots 2 and 3). */
    const slotWord = async (slot: bigint, as: "uint" | "address" = "uint"): Promise<bigint | Address> => {
        const word = BigInt((await client.getStorageAt({ address: FACTORY_PROXY, slot: numberToHex(slot, { size: 32 }) })) ?? 0);
        return as === "address" ? getAddress(numberToHex(word, { size: 20 })) : word;
    };
    const eq = (a: unknown, b: unknown) =>
        typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
    const expect = (what: string, got: unknown, want: unknown) => add(eq(got, want), what, `${String(got)}${eq(got, want) ? "" : ` (want ${String(want)})`}`);

    const state = await readChainState(client, chain, release);
    add(state.chainId === chain.chainId, "chain id", String(state.chainId));
    add(state.createXCodeHash === CREATEX_CODEHASH, "CreateX code hash", state.createXCodeHash);

    // Same address everywhere.
    add(!!state.sigDeployer, "Erc6492Deployer at its CreateX address with this build's code", release.sigDeployer);
    add(!!state.escrowV2, "escrow v2 at its CreateX address with this build's code", release.escrowV2);
    expect("escrow v2 escrowApiVersion()", await read<bigint>(release.escrowV2, "escrowApiVersion"), 2n);

    // Factory proxy.
    const owner = resolvedOwner(chain, state.receiver);
    add(state.proxy.hasCode, "factory proxy has code", FACTORY_PROXY);
    if (!state.proxy.hasCode) return finish();
    if (chain.mode === "fresh") {
        add(sameRuntime(release.ERC1967Proxy, await client.getCode({ address: FACTORY_PROXY })), "factory proxy code is ERC1967Proxy of this build");
    }
    const impl = state.proxy.implementation!;
    const implIsV2 = sameRuntime(release.EscrowFactoryV2, await client.getCode({ address: impl }));
    if (chain.mode === "upgrade" && !implIsV2) {
        if (eq(impl, ETHEREUM_EXISTING.factoryImplV1)) pending("factory upgraded to v2 (DAO proposal, step 9)", `implementation is still v1 ${impl}`);
        else add(false, "factory implementation", `${impl} is neither v1 nor this build's v2`);
        add(!!state.factoryImpl, "factory v2 implementation deployed, waiting for the upgrade", state.factoryImpl?.address);
    } else {
        add(implIsV2, "factory implementation is EscrowFactoryV2 of this build", impl);
        expect("factory SIG_DEPLOYER()", await read(FACTORY_PROXY, "SIG_DEPLOYER"), release.sigDeployer);
        // D23: a v1 proxy upgraded by plain upgradeToAndCall keeps _initialized = 1 (no migrateToV2 any more); one made
        // fresh or migrated before D23 has 2. initializeFresh refuses both (it also needs owner() == 0).
        const init = state.proxy.initialized;
        add(chain.mode === "upgrade" ? init === 1n || init === 2n : init === 2n, "factory _initialized", `${String(init)}${chain.mode === "upgrade" ? " (1 or 2)" : " (want 2)"}`);
        expect(`factory escrowImplementations(${V2_VERSION})`, await read(FACTORY_PROXY, "escrowImplementations", [V2_VERSION]), release.escrowV2);
        expect("factory latestVersion()", await read(FACTORY_PROXY, "latestVersion"), V2_VERSION);
        const domain = await read<readonly unknown[]>(FACTORY_PROXY, "eip712Domain");
        expect("EIP-712 domain chain id", domain?.[3], BigInt(chain.chainId));
        expect("EIP-712 domain verifying contract", domain?.[4], FACTORY_PROXY);
        const semver = await read<string>(FACTORY_PROXY, "implementationSemver", [V2_VERSION]);
        if (semver === "2.0.0") add(true, "implementationSemver(2)", semver);
        else pending("implementationSemver(2) = \"2.0.0\" (optional DAO action)", JSON.stringify(semver));
    }
    expect("factory owner()", await read(FACTORY_PROXY, "owner"), owner);
    expect("factory sellerAcceptTime()", await read(FACTORY_PROXY, "sellerAcceptTime"), chain.sellerAcceptTime);
    expect("factory agentResponseTime()", await read(FACTORY_PROXY, "agentResponseTime"), AGENT_RESPONSE_TIME);
    const feeManager = await read<Address>(FACTORY_PROXY, "feeManager");
    if (chain.mode === "upgrade") {
        expect("factory feeManager()", feeManager, ETHEREUM_EXISTING.feeManager);
        // D23: no getters for v1's defaultVersion/agentRegistry any more; raw slots 3 and 2 keep v1's values.
        expect("factory slot 3 (v1 agentRegistry, unused since D23)", await slotWord(3n, "address"), ETHEREUM_EXISTING.agentRegistryV1);
        expect("factory escrowImplementations(1)", await read(FACTORY_PROXY, "escrowImplementations", [1n]), ETHEREUM_EXISTING.escrowV1);
        expect("factory slot 2 (v1 defaultVersion, unused since D23)", await slotWord(2n), 1n);
    } else {
        expect("factory feeManager() is the FeeManager found", feeManager, state.feeManager?.address);
        expect("factory slot 3 empty (no v1 registry)", await slotWord(3n, "address"), "0x0000000000000000000000000000000000000000");
        expect("factory escrowImplementations(1) (no v1 on new chains)", await read(FACTORY_PROXY, "escrowImplementations", [1n]), "0x0000000000000000000000000000000000000000");
        expect("factory slot 2 empty (no v1 default version)", await slotWord(2n), 0n);
    }

    // FeeManager.
    if (feeManager) {
        if (chain.mode === "fresh") {
            const fmBuild = chain.profile.feeManager;
            add(sameRuntime(release[fmBuild], await client.getCode({ address: feeManager })), `FeeManager code is this build's ${fmBuild}`);
            // AU14-N4: prove it is FeeManagerV2 by behaviour too: renounceOwnership() from the owner itself reverts.
            if (fmBuild === "FeeManagerV2" && owner) {
                const why = await renounceRefusal(feeManager, owner);
                add(why === "Fee__RenounceDisabled", "FeeManager renounceOwnership() from its owner reverts Fee__RenounceDisabled", why);
            }
        }
        expect("FeeManager owner()", await read(feeManager, "owner"), owner);
        expect("FeeManager treasury()", await read(feeManager, "treasury"), owner);
        const listed = ((await read<Address[]>(feeManager, "getWhitelistedTokens")) ?? []).map((a) => getAddress(a));
        const want = chain.tokens.map((t) => getAddress(t.address));
        add(listed.length === want.length && want.every((a) => listed.includes(a)), "FeeManager tokens are exactly " + chain.tokens.map((t) => t.symbol).join(", "), listed.join(", "));
        for (const t of chain.tokens) {
            const c = await read<{ isWhitelisted: boolean; minimum: bigint; feeBps: bigint; minFee: bigint; maxFee: bigint }>(feeManager, "getTokenConfig", [t.address]);
            const ok = !!c && c.isWhitelisted && c.minimum === t.minimum && c.feeBps === t.feeBps && c.minFee === t.minFee && c.maxFee === t.maxFee;
            add(ok, `${t.symbol} fee config`, c ? `min ${c.minimum}, ${c.feeBps} bps, fee ${c.minFee}–${c.maxFee}` : "unreadable");
            expect(`${t.symbol} symbol() on-chain`, await read(t.address, "symbol"), t.symbol);
            expect(`${t.symbol} decimals() on-chain`, Number(await read(t.address, "decimals")), t.decimals);
        }
    }

    // Polygon receiver.
    if (chain.owner === "fx-receiver") {
        add(!!state.receiver, "FxGovernanceReceiver (FxChild, timelock) deployed by the deployer", state.receiver?.address);
        if (state.receiver) {
            expect("receiver FX_CHILD()", await read(state.receiver.address, "FX_CHILD"), chain.fxChild);
            expect("receiver ROOT_OWNER()", await read(state.receiver.address, "ROOT_OWNER"), TIMELOCK);
        }
    }

    // Ethereum: AgentRegistryV2 (with this chain's FeeManager: the kept one, or the fresh one).
    if (deploysRegistry(chain)) {
        add(!!state.registryV2, "AgentRegistryV2 (owner timelock, DAO token, FeeManager) deployed", state.registryV2?.address);
        if (state.registryV2) {
            const r = state.registryV2.address;
            for (const key of Object.keys(REGISTRY_V2_LAUNCH) as (keyof typeof REGISTRY_V2_LAUNCH)[]) {
                const got = await read<bigint>(r, key);
                const want = REGISTRY_V2_LAUNCH[key];
                if (got !== want && got === REGISTRY_V2_DEFAULTS[key]) pending(`AgentRegistryV2 ${key}() = ${want} (DAO proposal, step 9)`, `${got}, the constructor's value`);
                else expect(`AgentRegistryV2 ${key}()`, got, want);
            }
            expect("AgentRegistryV2 owner()", await read(r, "owner"), TIMELOCK);
            expect("AgentRegistryV2 daoToken()", await read(r, "daoToken"), chain.profile.daoToken);
            expect("AgentRegistryV2 feeManager()", await read(r, "feeManager"), feeManager);
        }
    }

    // The deployer keeps nothing, and its proxy nonce really is the factory.
    if (chain.mode === "fresh") expect("factory proxy = the deployer's CREATE at the proxy nonce", createAddress(chain.profile.proxyNonce, DEPLOYER), FACTORY_PROXY);
    add(!eq(owner, DEPLOYER), "deployer owns nothing");
    return finish();

    /** The error name renounceOwnership() reverts with when the owner calls it ("" = it doesn't revert). */
    async function renounceRefusal(fm: Address, from: Address): Promise<string> {
        const data = encodeFunctionData({ abi: parseAbi(["function renounceOwnership()"]), functionName: "renounceOwnership" });
        try {
            await client.call({ account: from, to: fm, data });
            return "";
        } catch (e: any) {
            const raw = revertData(e);
            try {
                return raw ? decodeErrorResult({ abi: release.FeeManagerV2.abi, data: raw }).errorName : `reverted: ${String(e?.shortMessage ?? e)}`;
            } catch {
                return `reverted with ${raw}`;
            }
        }
    }

    /** The revert bytes somewhere in viem's error chain (RPCs nest them differently: a string, or `{ data }`). */
    function revertData(e: any): Hex | undefined {
        for (let x = e, depth = 0; x && depth < 8; x = x.cause, depth++) {
            for (const d of [x.data, x.data?.data, x.error?.data]) if (typeof d === "string" && d.startsWith("0x") && d.length >= 10) return d as Hex;
        }
        return undefined;
    }

    function finish() {
        const failed = lines.filter((l) => l.status === "FAIL").length;
        const waiting = lines.filter((l) => l.status === "pending").length;
        return { lines, failed, pending: waiting, allOk: failed === 0 && waiting === 0, state };
    }
}

export function formatChecks(chain: string, r: Awaited<ReturnType<typeof runChecks>>): string {
    const out = [`${chain}: ${r.failed} failed, ${r.pending} pending, ${r.lines.length - r.failed - r.pending} ok`];
    for (const l of r.lines) out.push(`  ${l.status.padEnd(7)} ${l.what}${l.detail ? `: ${l.detail}` : ""}`);
    return out.join("\n");
}
