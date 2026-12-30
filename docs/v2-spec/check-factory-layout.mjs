// Read-only check of the deployed EscrowFactory proxy's storage, for the v2 upgrade (docs/v2-spec.md §9).
// Reads raw slots and compares them with the v1 getters, so the slot order in EscrowFactory.sol is proven against
// what is live. Also reads the OpenZeppelin 5 namespaced slots (ERC-7201) and the deployer's nonce on new chains (W10).
// Usage: node docs/v2-spec/check-factory-layout.mjs
// No keys, no writes: only eth_getStorageAt / eth_call / eth_getTransactionCount on public RPCs.

const viemPath = process.env.VIEM ?? "viem";
const { createPublicClient, http, parseAbi, keccak256, encodeAbiParameters, getAddress, hexToBigInt } =
  await import(viemPath);

const FACTORIES = [
  { chain: "Ethereum", rpc: "https://ethereum-rpc.publicnode.com", factory: "0xba2c6322fd59e2703a28d82db572950297600129" },
  { chain: "Sepolia", rpc: "https://ethereum-sepolia-rpc.publicnode.com", factory: "0x9f5b706288ce48ae26a161664cd6b15b9c9ebc5e" },
];
const DEPLOYER = "0x2deed2ebe9c1f177a541744c45c500f872d3ad8a";
const NEW_CHAINS = [
  { chain: "Arbitrum", rpc: "https://arbitrum-one-rpc.publicnode.com" },
  { chain: "Base", rpc: "https://base-rpc.publicnode.com" },
  { chain: "Polygon", rpc: "https://polygon-bor-rpc.publicnode.com" },
  { chain: "BNB", rpc: "https://bsc-rpc.publicnode.com" },
];

// OpenZeppelin 5.x fixed slots.
const SLOT = {
  eip1967Impl: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  initializable: "0xf0c57e16840df040f15088dc2f81fe391c3923bec73e23a9662efc9c229c6a00",
  ownable: "0x9016d09d72d40fdae2fd8ceac6b6234c7706214fd39c1cd1e609a0528c199300",
  reentrancy: "0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00",
};

// v1 layout as written in contracts/core/EscrowFactory.sol (slot → name, getter to compare with, kind).
const LAYOUT = [
  [0, "escrowImplementations (mapping)", null, "mapping"],
  [1, "latestVersion", "latestVersion", "uint"],
  [2, "defaultVersion", "defaultVersion", "uint"],
  [3, "agentRegistry", "agentRegistry", "address"],
  [4, "feeManager", "feeManager", "address"],
  [5, "isEscrow (mapping)", null, "mapping"],
  [6, "agentResponseTime", "agentResponseTime", "uint"],
  [7, "sellerAcceptTime", "sellerAcceptTime", "uint"],
  [8, "_implementationSemver (mapping)", null, "mapping"],
];
const FREE_SLOTS = [9, 10, 11, 12, 13, 14, 15, 16];

const abi = parseAbi([
  "function latestVersion() view returns (uint256)",
  "function defaultVersion() view returns (uint256)",
  "function agentRegistry() view returns (address)",
  "function feeManager() view returns (address)",
  "function agentResponseTime() view returns (uint256)",
  "function sellerAcceptTime() view returns (uint256)",
  "function escrowImplementations(uint256) view returns (address)",
  "function owner() view returns (address)",
  "function implementationSemver(uint256) view returns (string)",
  "function proxiableUUID() view returns (bytes32)",
  "function UPGRADE_INTERFACE_VERSION() view returns (string)",
]);

const word = (hex) => BigInt(hex ?? "0x0");
const asAddress = (w) => getAddress("0x" + w.toString(16).padStart(64, "0").slice(24));
const mappingSlot = (key, slot) =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [BigInt(key), BigInt(slot)]));

const out = [];
const log = (s = "") => out.push(s);
let failures = 0;
const check = (ok, text) => {
  if (!ok) failures++;
  log(`| ${ok ? "ok" : "**MISMATCH**"} | ${text} |`);
};

for (const f of FACTORIES) {
  const client = createPublicClient({ transport: http(f.rpc) });
  const block = await client.getBlockNumber();
  const read = (slot) => client.getStorageAt({ address: f.factory, slot: typeof slot === "number" ? `0x${slot.toString(16)}` : slot });
  const call = (functionName, args = []) => client.readContract({ address: f.factory, abi, functionName, args });

  log(`## ${f.chain} factory \`${f.factory}\` (block ${block})`);
  log();
  log("| Result | Check |");
  log("|---|---|");

  const impl = asAddress(word(await read(SLOT.eip1967Impl)));
  const implCode = await client.getCode({ address: impl });
  check(implCode && implCode.length > 2, `EIP-1967 implementation = \`${impl}\`, code ${(implCode.length - 2) / 2} B`);
  const uuid = await client.readContract({ address: impl, abi, functionName: "proxiableUUID" });
  check(uuid === SLOT.eip1967Impl, `implementation \`proxiableUUID()\` = EIP-1967 slot (UUPS)`);
  const uiv = await call("UPGRADE_INTERFACE_VERSION");
  check(uiv === "5.0.0", `\`UPGRADE_INTERFACE_VERSION\` = "${uiv}" (OpenZeppelin 5: only \`upgradeToAndCall\`)`);

  const init = word(await read(SLOT.initializable));
  const initVersion = init & 0xffffffffffffffffn;
  const initializing = (init >> 64n) & 0xffn;
  check(initVersion === 1n && initializing === 0n, `Initializable (ERC-7201): \`_initialized\` = ${initVersion}, \`_initializing\` = ${initializing} → v2 uses \`reinitializer(2)\``);
  const owner = asAddress(word(await read(SLOT.ownable)));
  check(owner === (await call("owner")), `Ownable (ERC-7201) slot = \`owner()\` = \`${owner}\``);
  const guard = word(await read(SLOT.reentrancy));
  check(guard === 1n, `ReentrancyGuard (ERC-7201) \`_status\` = ${guard} (NOT_ENTERED)`);

  for (const [slot, name, getter, kind] of LAYOUT) {
    const raw = word(await read(slot));
    if (kind === "mapping") {
      check(raw === 0n, `slot ${slot} \`${name}\`: base slot empty, as a mapping's must be`);
      continue;
    }
    const got = await call(getter);
    const rawValue = kind === "address" ? asAddress(raw) : raw;
    const same = kind === "address" ? rawValue === got : rawValue === got;
    check(same, `slot ${slot} \`${name}\` = ${kind === "address" ? `\`${rawValue}\`` : rawValue} (getter: ${got})`);
  }

  const latest = await call("latestVersion");
  for (let v = 1n; v <= latest; v++) {
    const viaSlot = asAddress(word(await read(mappingSlot(v, 0))));
    const viaGetter = await call("escrowImplementations", [v]);
    const semver = await call("implementationSemver", [v]);
    check(viaSlot === viaGetter, `\`escrowImplementations[${v}]\` at keccak(${v}, 0) = \`${viaSlot}\` (semver "${semver}")`);
  }
  for (const slot of FREE_SLOTS) {
    const raw = word(await read(slot));
    check(raw === 0n, `slot ${slot} is empty (free for v2 variables)`);
  }
  log();
}

log(`## Deployer \`${DEPLOYER}\` nonce on new chains (W10: factory address reproducible only while nonce ≤ 33)`);
log();
log("| Chain | Nonce | Block |");
log("|---|---|---|");
for (const c of NEW_CHAINS) {
  const client = createPublicClient({ transport: http(c.rpc) });
  const [nonce, block] = await Promise.all([client.getTransactionCount({ address: DEPLOYER }), client.getBlockNumber()]);
  if (nonce > 33) failures++;
  log(`| ${c.chain} | ${nonce}${nonce > 33 ? " **(address lost)**" : ""} | ${block} |`);
}
log();
log(failures === 0 ? "All checks passed." : `**${failures} check(s) failed.**`);

console.log(`# EscrowFactory storage layout, read on-chain ${new Date().toISOString().slice(0, 10)}\n`);
console.log("Generated by `docs/v2-spec/check-factory-layout.mjs` (read-only). Re-run before the upgrade proposal.\n");
console.log(out.join("\n"));
process.exitCode = failures === 0 ? 0 : 1;
