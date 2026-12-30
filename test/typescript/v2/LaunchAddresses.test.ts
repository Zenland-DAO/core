/**
 * @fileoverview Escrow v2 and the ERC-6492 helper are made through CreateX on their exact bytes, metadata included, so
 * any edit to a file in their build (even a comment) moves their mainnet address. A factory-only change (spec D22,
 * D24) must leave both where NYKNYC's policy and the launch runbook expect them.
 *
 * Checked on the production build only (`npx hardhat build --build-profile production`, as deploy/v2/README.md says
 * before every deploy); the default test build has other bytes, so the test is skipped there.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getAddress } from "viem";
import { loadRelease } from "../../../deploy/v2/release.ts";
import { MAINNET } from "../../../deploy/v2/config.ts";

/** Written 2026-12-26 (v2-plan C1) after the plain-words comments; change only with a new escrow build. */
const LAUNCH_ESCROW_V2 = "0xC7FaD69aD3902d987144aE32922C5d78708D07a9";
const LAUNCH_SIG_DEPLOYER = "0x888866b5877353898EBdbb1b29F2260Fa2D3101f";

const release = loadRelease({ requireProduction: false, deployer: MAINNET.deployer });

describe("mainnet launch addresses of the CreateX contracts", () => {
    it("escrow v2 and the ERC-6492 helper keep their addresses", { skip: release.profile !== "production" }, () => {
        assert.equal(getAddress(release.escrowV2), LAUNCH_ESCROW_V2);
        assert.equal(getAddress(release.sigDeployer), LAUNCH_SIG_DEPLOYER);
    });
});
