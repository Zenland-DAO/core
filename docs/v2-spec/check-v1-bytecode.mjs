#!/usr/bin/env node
// v2 spec §9 check 2: does this repo's v1 source, built with the `production` profile, reproduce the code deployed on
// Ethereum? If yes, the storage layout compared in test/typescript/v2/StorageLayout.test.ts is the deployed one.
//
// Read-only (eth_getCode on a public RPC). Run from core/:
//   npx hardhat build --build-profile production && node docs/v2-spec/check-v1-bytecode.mjs
// Then rebuild for tests (`npx hardhat build`): the production build overwrites artifacts/.
//
// Compared modulo (a) the CBOR metadata at the end (source paths/comments hash) and (b) immutable values
// (UUPSUpgradeable's __self = the implementation's own address).
import { readFileSync } from "node:fs";

const RPC = process.env.ETHEREUM_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
const TARGETS = [
  { name: "EscrowFactory (implementation behind the factory proxy)", artifact: "artifacts/contracts/core/EscrowFactory.sol/EscrowFactory.json", address: "0x5f2e840875B10315e4b09Fc40a48b37e1b960eC7" },
  { name: "EscrowImplementation (escrow version 1)", artifact: "artifacts/contracts/escrow/EscrowImplementation.sol/EscrowImplementation.json", address: "0xCD982ee65c573Aa45A4A41C57b3f60b68bE3d9AA" },
];

async function getCode(address) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
  });
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result.slice(2);
}

/** Remove the CBOR metadata: its length is the last 2 bytes. */
function stripMetadata(hex) {
  const len = parseInt(hex.slice(-4), 16);
  return hex.slice(0, hex.length - (len + 2) * 2);
}

function maskImmutables(hex, refs) {
  let out = hex;
  for (const ranges of Object.values(refs ?? {})) {
    for (const { start, length } of ranges) {
      out = out.slice(0, start * 2) + "00".repeat(length) + out.slice((start + length) * 2);
    }
  }
  return out;
}

let failed = false;
for (const t of TARGETS) {
  const a = JSON.parse(readFileSync(t.artifact, "utf8"));
  const local = a.deployedBytecode.slice(2);
  const chain = await getCode(t.address);
  const sameLength = local.length === chain.length;
  const l = stripMetadata(maskImmutables(local, a.immutableReferences));
  const c = stripMetadata(maskImmutables(chain, a.immutableReferences));
  const ok = sameLength && l === c;
  const exact = local === chain;
  console.log(`${ok ? "ok  " : "FAIL"} ${t.name} ${t.address}: ${chain.length / 2} B on-chain, ${local.length / 2} B local` +
    (ok ? (exact ? ", identical" : ", identical except metadata/immutables") : ""));
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
