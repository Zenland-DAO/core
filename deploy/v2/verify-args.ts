#!/usr/bin/env node
/**
 * @fileoverview Etherscan verification commands for what send.ts deployed. Read-only: fetches each
 * creating transaction from the chain and decodes its constructor arguments; sends nothing.
 *
 *   npx hardhat build --build-profile production
 *   node deploy/v2/verify-args.ts <ethereum|arbitrum|base|polygon>
 *
 * Reads the chain's <chain>-v2.json under deploy/deployments/ (written by send.ts), writes one arguments module per contract to
 * deploy/v2/out/verify/ and prints the `npx hardhat verify` line for each (networks `<chain>Verify` in
 * hardhat.config.ts: read-only, no key; ETHERSCAN_API_KEY = one Etherscan v2 key for all 4 chains).
 *
 * Rules: arguments come from the transaction that created the contract, never from config, so the explorer sees
 * exactly what was deployed. A transaction whose code isn't one of this build's artifacts is reported, not guessed.
 * Verify with Hardhat's production build only: Foundry builds embed absolute paths, so their bytes differ.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, decodeAbiParameters, decodeFunctionData, http, size, sliceHex, type AbiParameter, type Address, type Hex } from "viem";
import { CREATEX, chainByName } from "./config.ts";
import { CREATEX_ABI } from "./plan.ts";
import { ARTIFACT_PATHS, loadRelease, type ContractName, type Release } from "./release.ts";

const CORE = fileURLToPath(new URL("../../", import.meta.url));

export interface VerifyTarget {
    contract: ContractName;
    /** `<source path>:<name>`, what `hardhat verify --contract` takes. */
    fqName: string;
    args: readonly unknown[];
}

/** The contract and constructor arguments a deploy transaction (plain CREATE or CreateX `deployCreate2`) carries. */
export function constructorArgsFromTx(release: Release, tx: { to?: Address | null; input: Hex }): VerifyTarget {
    let initCode = tx.input;
    if (tx.to && tx.to.toLowerCase() === CREATEX.toLowerCase()) {
        const call = decodeFunctionData({ abi: CREATEX_ABI, data: tx.input });
        initCode = (call.args as readonly [Hex, Hex])[1];
    } else if (tx.to) {
        throw new Error(`transaction to ${tx.to} creates no contract`);
    }
    // Longest bytecode first: no artifact's bytecode is a prefix of another's, but be strict anyway.
    const names = (Object.keys(ARTIFACT_PATHS) as ContractName[]).sort((a, b) => size(release[b].bytecode) - size(release[a].bytecode));
    for (const name of names) {
        const code = release[name].bytecode.toLowerCase();
        if (!initCode.toLowerCase().startsWith(code)) continue;
        const ctor = release[name].abi.find((x) => x.type === "constructor") as { inputs: readonly AbiParameter[] } | undefined;
        const rest = size(initCode) > size(release[name].bytecode) ? sliceHex(initCode, size(release[name].bytecode)) : "0x";
        const args = ctor && ctor.inputs.length ? decodeAbiParameters(ctor.inputs, rest) : [];
        const source = ARTIFACT_PATHS[name].split("/").slice(0, -1).join("/");
        return { contract: name, fqName: `${source}:${name}`, args };
    }
    throw new Error("the creation code is none of this build's contracts (not the production build?)");
}

/** The arguments module `--constructor-args-path` loads (bigints as literals). */
export function argsModule(args: readonly unknown[]): string {
    const json = JSON.stringify(args, (_k, v) => (typeof v === "bigint" ? `${v.toString()}n` : v), 2).replace(/"(\d+)n"/g, "$1n");
    return `export default ${json};\n`;
}

async function main() {
    const name = process.argv[2];
    if (!name) throw new Error("usage: verify-args.ts <ethereum|arbitrum|base|polygon>");
    const chain = chainByName(name);
    const dir = chain.profile.deploymentsDir ? `${chain.profile.deploymentsDir}/` : "";
    const file = `${CORE}deploy/deployments/${dir}${chain.name}-v2.json`;
    if (!existsSync(file)) throw new Error(`no ${file}: send.ts writes it when it deploys`);
    const record = JSON.parse(readFileSync(file, "utf8"));
    const release = loadRelease({ deployer: chain.profile.deployer });
    const client = createPublicClient({ transport: http(chain.rpc) });
    const outDir = `${CORE}deploy/v2/out/verify/`;
    mkdirSync(outDir, { recursive: true });

    for (const t of record.txs as { kind: string; label: string; hash: Hex }[]) {
        if (t.kind === "filler" || t.kind === "call") continue;
        const tx = await client.getTransaction({ hash: t.hash });
        const receipt = await client.getTransactionReceipt({ hash: t.hash });
        let target: VerifyTarget;
        try {
            target = constructorArgsFromTx(release, tx);
        } catch (e) {
            console.log(`# ${t.label} (${t.hash}): ${(e as Error).message}`);
            continue;
        }
        // CreateX: the contract's address is in the plan (deployments file), not the receipt.
        const address: Address | undefined =
            receipt.contractAddress ??
            (target.contract === "Erc6492Deployer" ? record.sigDeployer : target.contract === "EscrowImplementationV2" ? record.escrowV2 : undefined);
        const argsFile = `${outDir}${chain.name}-${target.contract}.args.mjs`;
        writeFileSync(argsFile, argsModule(target.args));
        // The launch test's chains are the testnets under another profile: sepoliaLaunchTest → sepoliaVerify.
        const network = `${chain.name.replace(/LaunchTest$/, "")}Verify`;
        console.log(
            `npx hardhat verify --build-profile production --network ${network} --contract ${target.fqName} --constructor-args-path deploy/v2/out/verify/${chain.name}-${target.contract}.args.mjs ${address}`,
        );
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
