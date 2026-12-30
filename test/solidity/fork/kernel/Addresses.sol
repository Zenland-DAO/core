// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Copied from NYKNYC v2's contract tests (test/fork/lib), with Passkey.sol, WalletEncoding.sol and Interfaces.sol:
// the bytes a NYKNYC v2 wallet produces. If NYKNYC changes its wallet layout, copy them again.

/// Deployed contracts the fork tests use. Same address on every launch chain and testnet (NYKNYC's on-chain check,
/// their spec §1). KernelSellerFork.t.sol re-checks the ones it needs on the fork.
library Addresses {
    /// ERC-4337 EntryPoint v0.7.
    address internal constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    /// Kernel v3.3 implementation (`accountId()` = "kernel.advanced.v0.3.3").
    address internal constant KERNEL_IMPLEMENTATION = 0xd6CEDDe84be40893d153Be9d467CD6aD37875b28;
    /// KernelFactory v3.3: `createAccount(initData, salt)`, `getAddress(initData, salt)`.
    address internal constant KERNEL_FACTORY = 0x2577507b78c2008Ff367261CB6285d44ba5eF2E9;
    /// FactoryStaker (ZeroDev's staked meta factory): the `initCode` factory, calls KernelFactory.
    address internal constant FACTORY_STAKER = 0xd703aaE79538628d27099B8c4f621bE4CCd142d5;
    /// WeightedValidator r1-k1 0.0.2: the root validator of every v1 and v2 wallet (spec §1.2).
    address internal constant WEIGHTED_VALIDATOR = 0x144F02c15a8CB2E01D35bf2af8e9eFD96401e44b;
    /// ZeroDev ECDSA validator: used only as the attacker's validator in the A3 test.
    address internal constant ECDSA_VALIDATOR = 0x845ADb2C711129d4f3966735eD98a9F09fC4cE57;
    /// Daimo's P-256 verifier, WeightedValidator's fallback when `usePrecompiled` is false.
    address internal constant DAIMO_P256_VERIFIER = 0xc2b78104907F722DABAc4C69f826a522B2754De4;
    /// RIP-7212 / EIP-7951 P-256 precompile, live on all 4 launch chains and their testnets (V4 check).
    address internal constant P256_PRECOMPILE = 0x0000000000000000000000000000000000000100;
}
