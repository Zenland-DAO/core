/**
 * @fileoverview The deployer's transactions for one chain, from what state.ts found (pure, no network).
 *
 * New chain ("fresh"; every mainnet chain since Z19), from the deployer's live nonce N:
 *   CreateX: Erc6492Deployer, escrow v2  →  Polygon: FxGovernanceReceiver(FxChild, timelock)  →  FeeManager or
 *   FeeManagerV2 (the profile's; Z21) (deployer, treasury = owner)  →  addWhitelistedToken per token  →
 *   transferOwnership(owner)  →  EscrowFactoryV2(sigDeployer)  →  Ethereum (`agentRegistry`): AgentRegistryV2(timelock,
 *   DAO token, that FeeManager)  →  empty self-transfers up to the profile's proxy nonce  →  at it: ERC1967Proxy(
 *   factoryImpl, initializeFresh(feeManager, owner, escrowV2, accept time)) = the profile's factory proxy, deployed and
 *   initialised in one transaction (no CPIMP window, spec §10).
 * Ethereum ("upgrade", superseded by Z19: the live factory is never upgraded; kept for the testnet stacks): CreateX
 *   Erc6492Deployer + escrow v2, EscrowFactoryV2(sigDeployer), AgentRegistryV2(timelock, DAO token, FeeManager); the
 *   upgrade (+ registerImplementation(2) on a v1 proxy) and the registry's launch values are DAO actions (`daoActions`, step 9's
 *   proposal, built by proposal.ts once the deployer's part is on chain).
 *
 * Refusals (throw, nothing planned): launch values missing (mainnet-launch.json); wrong chain id; CreateX code hash
 * differs; on a new chain the nonce passed the proxy nonce without the proxy (address lost: spec §10's CreateX fallback
 * is a spec change); not enough nonces left before it; a FeeManager already owned by the DAO with a token missing
 * (only the DAO can add it); "upgrade": the proxy's version 2 is another escrow than this build's (AU14-N1).
 */

import { encodeDeployData, encodeFunctionData, getAddress, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import {
    CREATEX,
    deploysRegistry,
    REGISTRY_SETTERS,
    REGISTRY_V2_DEFAULTS,
    REGISTRY_V2_LAUNCH,
    SALT_ID,
    V2_VERSION,
    type ChainConfig,
} from "./config.ts";
import { assertReleaseFor, createAddress as createAddressOf, createXSalt, type Release } from "./release.ts";
import { createXOk, resolvedOwner, type ChainState } from "./state.ts";

export const CREATEX_ABI = parseAbi(["function deployCreate2(bytes32 salt, bytes initCode) payable returns (address)"]);
const FEE_MANAGER_ABI = parseAbi([
    "function addWhitelistedToken(address token, uint256 minimum, uint256 feeBps, uint256 minFee, uint256 maxFee)",
    "function transferOwnership(address newOwner)",
]);

export type TxKind = "createx" | "create" | "call" | "filler" | "proxy";

export interface PlannedTx {
    nonce: number;
    kind: TxKind;
    label: string;
    /** undefined = contract creation. */
    to?: Address;
    data: Hex;
    /** Contract this transaction must leave code at. */
    creates?: Address;
}

/** A call the DAO makes (through its bridge on L2s): input for deploy/governance/build-proposal.ts in step 9. */
export interface DaoAction {
    chain: string;
    target: Address;
    signature: string;
    args: unknown[];
    why: string;
}

export interface Plan {
    chain: string;
    chainId: number;
    /** "testnet": testnet.ts's own stack (test key, no nonce-33 rule). */
    mode: ChainConfig["mode"] | "testnet";
    deployer: Address;
    /** "fresh": the deployer's nonce that is the factory proxy (execute.ts refuses anything else at or after it). */
    proxyNonce?: number;
    startNonce: number;
    txs: PlannedTx[];
    daoActions: DaoAction[];
    /** Where everything is (or will be) after the plan runs. */
    addresses: {
        sigDeployer: Address;
        escrowV2: Address;
        factoryImpl: Address;
        factoryProxy: Address;
        feeManager: Address;
        owner: Address;
        receiver?: Address;
        registryV2?: Address;
    };
    notes: string[];
}

export class PlanRefused extends Error {}

function createX(nonce: number, label: string, id: bigint, initCode: Hex, creates: Address, deployer: Address): PlannedTx {
    return {
        nonce,
        kind: "createx",
        label,
        to: CREATEX,
        data: encodeFunctionData({ abi: CREATEX_ABI, functionName: "deployCreate2", args: [createXSalt(id, deployer), initCode] }),
        creates,
    };
}

/** Deployer, proxy, timelock and Ethereum's kept contracts come from `chain.profile` (mainnet or the testnet launch). */
export function buildPlan(state: ChainState, chain: ChainConfig, release: Release): Plan {
    const { deployer: DEPLOYER, factoryProxy: FACTORY_PROXY, timelock: TIMELOCK, proxyNonce: FACTORY_PROXY_NONCE } = chain.profile;
    const ETHEREUM_EXISTING = chain.profile.ethereum!; // "upgrade" chains only
    if (chain.profile.missing?.length) {
        throw new PlanRefused(`${chain.name}: launch values not filled in yet: ${chain.profile.missing.join(", ")} (deploy/v2/mainnet-launch.json)`);
    }
    if (chain.mode === "upgrade" && !chain.profile.ethereum) throw new PlanRefused(`${chain.name}: an "upgrade" chain needs profile.ethereum`);
    assertReleaseFor(release, DEPLOYER);
    const feeManagerArtifact = release[chain.profile.feeManager];
    const createAddress = (nonce: number) => createAddressOf(nonce, DEPLOYER);
    if (state.chainId !== chain.chainId) throw new PlanRefused(`connected to chain ${state.chainId}, not ${chain.name} (${chain.chainId})`);
    if (!createXOk(state)) throw new PlanRefused(`CreateX code hash on ${chain.name} is ${state.createXCodeHash ?? "none"}, not the known one`);

    const txs: PlannedTx[] = [];
    const notes: string[] = [];
    let n = state.nonce;
    const next = () => n++;
    // Filled in as the plan grows; finish() reports them (also on the early return when the proxy exists).
    let receiver = state.receiver?.address;
    let owner = resolvedOwner(chain, state.receiver);
    let feeManager = chain.mode === "upgrade" ? ETHEREUM_EXISTING.feeManager : state.feeManager?.address;
    let factoryImpl = state.factoryImpl?.address;
    let registryV2 = state.registryV2?.address;

    if (state.unknown.length > 0) {
        notes.push(`deployer CREATE addresses with code that isn't ours (ignored): ${state.unknown.map((u) => `nonce ${u.nonce} ${u.address}`).join(", ")}`);
    }

    if (chain.mode === "fresh" && state.proxy.hasCode) {
        notes.push("factory proxy already deployed: nothing to send; run the check");
        return finish();
    }
    if (chain.mode === "fresh" && n > FACTORY_PROXY_NONCE) {
        throw new PlanRefused(
            `${chain.name}: deployer nonce is ${n} and there is no proxy at ${FACTORY_PROXY}: that address is lost on this chain (spec §10 fallback)`,
        );
    }
    if (chain.mode === "upgrade" && !state.proxy.hasCode) throw new PlanRefused(`${chain.name}: no factory proxy at ${FACTORY_PROXY}`);

    // 1. Same address everywhere (CreateX). The factory implementation needs Erc6492Deployer's address.
    if (!state.sigDeployer) {
        txs.push(createX(next(), "Erc6492Deployer (CreateX)", SALT_ID.Erc6492Deployer, release.Erc6492Deployer.bytecode, release.sigDeployer, DEPLOYER));
    }
    if (!state.escrowV2) {
        txs.push(createX(next(), "EscrowImplementationV2 = escrow version 2 (CreateX)", SALT_ID.EscrowImplementationV2, release.EscrowImplementationV2.bytecode, release.escrowV2, DEPLOYER));
    }

    // 2. Polygon: the receiver first, it is the FeeManager's treasury and the factory's owner (spec §15.1).
    if (chain.owner === "fx-receiver" && !receiver) {
        const nonce = next();
        receiver = createAddress(nonce);
        txs.push({
            nonce,
            kind: "create",
            label: "FxGovernanceReceiver(FxChild, timelock): owner of everything on Polygon",
            data: encodeDeployData({ abi: release.FxGovernanceReceiver.abi, bytecode: release.FxGovernanceReceiver.bytecode, args: [chain.fxChild!, TIMELOCK] }),
            creates: receiver,
        });
    }
    owner = resolvedOwner(chain, receiver ? { address: receiver } : undefined)!;

    // 3. FeeManager (new chains): deployer owns it while it whitelists the tokens, then hands it to the DAO.
    if (chain.mode === "fresh") {
        let fmOwner: Address = DEPLOYER;
        let have: string[] = [];
        if (state.feeManager) {
            feeManager = state.feeManager.address;
            fmOwner = state.feeManager.owner;
            have = state.feeManager.tokens.map((t) => t.toLowerCase());
        } else {
            const nonce = next();
            feeManager = createAddress(nonce);
            txs.push({
                nonce,
                kind: "create",
                label: `${chain.profile.feeManager}(deployer, treasury ${owner})`,
                data: encodeDeployData({ abi: feeManagerArtifact.abi, bytecode: feeManagerArtifact.bytecode, args: [DEPLOYER, owner] }),
                creates: feeManager,
            });
        }
        const missing = chain.tokens.filter((t) => !have.includes(t.address.toLowerCase()));
        if (fmOwner.toLowerCase() !== DEPLOYER.toLowerCase()) {
            if (missing.length > 0) {
                throw new PlanRefused(`${chain.name}: FeeManager ${feeManager} already belongs to ${fmOwner} but lacks ${missing.map((t) => t.symbol).join(", ")}: only the DAO can add them`);
            }
        } else {
            for (const t of missing) {
                txs.push({
                    nonce: next(),
                    kind: "call",
                    label: `FeeManager.addWhitelistedToken(${t.symbol}: min ${t.minimum}, ${t.feeBps} bps, fee ${t.minFee}–${t.maxFee})`,
                    to: feeManager,
                    data: encodeFunctionData({ abi: FEE_MANAGER_ABI, functionName: "addWhitelistedToken", args: [t.address, t.minimum, t.feeBps, t.minFee, t.maxFee] }),
                });
            }
            txs.push({
                nonce: next(),
                kind: "call",
                label: `FeeManager.transferOwnership(${owner})`,
                to: feeManager,
                data: encodeFunctionData({ abi: FEE_MANAGER_ABI, functionName: "transferOwnership", args: [owner] }),
            });
        }
    }

    // 4. Factory implementation (plain CREATE; its address doesn't need to match anywhere).
    if (!factoryImpl) {
        const nonce = next();
        factoryImpl = createAddress(nonce);
        txs.push({
            nonce,
            kind: "create",
            label: "EscrowFactoryV2 implementation (SIG_DEPLOYER = Erc6492Deployer)",
            data: encodeDeployData({ abi: release.EscrowFactoryV2.abi, bytecode: release.EscrowFactoryV2.bytecode, args: [release.sigDeployer] }),
            creates: factoryImpl,
        });
    }

    // 5. Ethereum: AgentRegistryV2, owned by the timelock from its constructor (spec §14), with this chain's FeeManager.
    if (deploysRegistry(chain) && !registryV2) {
        const nonce = next();
        registryV2 = createAddress(nonce);
        txs.push({
            nonce,
            kind: "create",
            label: "AgentRegistryV2(timelock, DAO token, FeeManager)",
            data: encodeDeployData({ abi: release.AgentRegistryV2.abi, bytecode: release.AgentRegistryV2.bytecode, args: [TIMELOCK, chain.profile.daoToken, feeManager!] }),
            creates: registryV2,
        });
    }

    // 6. New chains: burn nonces up to 32, then the proxy at exactly 33.
    if (chain.mode === "fresh") {
        if (n > FACTORY_PROXY_NONCE) {
            throw new PlanRefused(`${chain.name}: ${txs.length} transactions needed from nonce ${state.nonce}, but the proxy must be at nonce ${FACTORY_PROXY_NONCE}`);
        }
        while (n < FACTORY_PROXY_NONCE) {
            txs.push({ nonce: next(), kind: "filler", label: "empty transaction to itself (uses up a nonce)", to: DEPLOYER, data: "0x" });
        }
        const proxyNonce = next();
        if (proxyNonce !== FACTORY_PROXY_NONCE || createAddress(proxyNonce) !== getAddress(FACTORY_PROXY)) {
            throw new PlanRefused("internal: proxy nonce/address mismatch"); // can't happen; guards the constants
        }
        const init = encodeFunctionData({
            abi: release.EscrowFactoryV2.abi,
            functionName: "initializeFresh",
            args: [feeManager, owner, release.escrowV2, chain.sellerAcceptTime],
        });
        txs.push({
            nonce: proxyNonce,
            kind: "proxy",
            label: `ERC1967Proxy(factory implementation, initializeFresh(FeeManager, owner ${owner}, escrow v2, ${chain.sellerAcceptTime % 86400n === 0n ? `${chain.sellerAcceptTime / 86400n} days` : `${chain.sellerAcceptTime / 3600n} h`}))`,
            data: encodeDeployData({ abi: release.ERC1967Proxy.abi, bytecode: release.ERC1967Proxy.bytecode, args: [factoryImpl, init] }),
            creates: FACTORY_PROXY,
        });
    }

    return finish();

    function finish(): Plan {
        const daoActions: DaoAction[] = [];
        if (chain.mode === "upgrade") {
            // D23: the factory is fresh-only, so there is no migrateToV2; a proxy with v1 storage takes the code by a
            // plain upgrade (slots kept, spec §9) and, if it never had version 2, the DAO registers escrow v2 next.
            // Z19 (v2-plan): the live Ethereum factory is never upgraded; this path is kept for the testnet stacks.
            daoActions.push({
                chain: chain.name,
                target: FACTORY_PROXY,
                signature: "upgradeToAndCall(address,bytes)",
                args: [factoryImpl, "0x"],
                why: "factory → this build (spec §6.4, D23)",
            });
            // AU14-N1: decide by what version 2 is, not by `_initialized` (a v1 owner may have registered it already).
            const v2 = state.proxy.version2;
            if (v2 && v2 !== zeroAddress && getAddress(v2) !== getAddress(release.escrowV2)) {
                throw new PlanRefused(`${chain.name}: the factory's version 2 is ${v2}, not this build's escrow v2 ${release.escrowV2}: the DAO must decide`);
            }
            if (!v2 || v2 === zeroAddress) {
                daoActions.push({
                    chain: chain.name,
                    target: FACTORY_PROXY,
                    signature: "registerImplementation(uint256,address)",
                    args: [V2_VERSION, release.escrowV2],
                    why: "escrow v2 as version 2 (API checked by the factory)",
                });
            }
        }
        daoActions.push({
            chain: chain.name,
            target: FACTORY_PROXY,
            signature: "setImplementationSemver(uint256,string)",
            args: [V2_VERSION, "2.0.0"],
            why: "label for version 2 (Ethereum's version 1 is \"1.0.0\"); optional",
        });
        // Ethereum: the new registry starts with the v1 registry's live rules (config.ts REGISTRY_V2_LAUNCH).
        if (deploysRegistry(chain) && registryV2) {
            for (const [key, signature] of Object.entries(REGISTRY_SETTERS) as [keyof typeof REGISTRY_SETTERS, string][]) {
                if (REGISTRY_V2_LAUNCH[key] === REGISTRY_V2_DEFAULTS[key]) continue;
                daoActions.push({
                    chain: chain.name,
                    target: registryV2,
                    signature,
                    args: [REGISTRY_V2_LAUNCH[key]],
                    why: `new agent registry: ${key} ${REGISTRY_V2_DEFAULTS[key]} → ${REGISTRY_V2_LAUNCH[key]}, as on the v1 registry today`,
                });
            }
        }
        return {
            chain: chain.name,
            chainId: chain.chainId,
            mode: chain.mode,
            deployer: DEPLOYER,
            proxyNonce: chain.mode === "fresh" ? FACTORY_PROXY_NONCE : undefined,
            startNonce: state.nonce,
            txs,
            daoActions,
            addresses: {
                sigDeployer: release.sigDeployer,
                escrowV2: release.escrowV2,
                factoryImpl: factoryImpl ?? state.proxy.implementation!,
                factoryProxy: FACTORY_PROXY,
                feeManager: feeManager!,
                owner: owner!,
                receiver,
                registryV2,
            },
            notes,
        };
    }
}

/** One line per transaction, for people (print-plan.ts, dry-run.ts, STATUS). */
export function formatPlan(plan: Plan): string {
    const lines = [
        `${plan.chain} (chain ${plan.chainId}), deployer ${plan.deployer}, nonce now ${plan.startNonce}: ${plan.txs.length} transactions`,
    ];
    for (const tx of plan.txs) {
        const where = tx.creates ? ` → ${tx.creates}` : tx.to && tx.kind !== "filler" ? ` (to ${tx.to})` : "";
        lines.push(`  nonce ${String(tx.nonce).padStart(3)}  ${tx.label}${where}`);
    }
    if (plan.daoActions.length) {
        lines.push("  then the DAO (not the deployer):");
        for (const a of plan.daoActions) lines.push(`    ${a.target}.${a.signature}: ${a.why}`);
    }
    for (const n of plan.notes) lines.push(`  note: ${n}`);
    return lines.join("\n");
}

/** Fillers collapsed into one line, for short summaries. */
export function summarisePlan(plan: Plan): string[] {
    const out: string[] = [];
    const fillers = plan.txs.filter((t) => t.kind === "filler");
    for (const tx of plan.txs) {
        if (tx.kind === "filler") {
            if (tx === fillers[0]) out.push(`nonces ${fillers[0].nonce}–${fillers.at(-1)!.nonce}: ${fillers.length} empty transactions to itself`);
            continue;
        }
        out.push(`nonce ${tx.nonce}: ${tx.label}${tx.creates ? ` → ${tx.creates}` : ""}`);
    }
    return out;
}

/** JSON with bigints as decimal strings (the format deploy/governance/build-proposal.ts reads). */
export const toJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);
