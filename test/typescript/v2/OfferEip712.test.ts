/**
 * @fileoverview The Offer as a wallet signs it (viem signTypedData) is the Offer the factory checks.
 *
 * The Solidity tests sign the factory's own digest, which can't catch an encoding mistake shared by the contract and
 * the test. Here viem builds the EIP-712 digest from the spec's type (docs/v2-spec.md §3.1) independently, a wallet
 * client signs it, and acceptOffer must take that signature. The SDK (step 3) uses the same types.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { encodeFunctionData, hashTypedData, keccak256, parseUnits, toHex, zeroAddress } from "viem";
import { OFFER_TYPES } from "./offerTypes.js";

describe("v2 offer EIP-712 (spec §3.1)", function () {
    it("viem's typed-data hash = hashOffer, and a wallet's signTypedData is accepted", async function () {
        const { viem, networkHelpers } = await hre.network.connect();
        const [dao, seller, buyer, agent, treasury] = await viem.getWalletClients();
        const publicClient = await viem.getPublicClient();

        const usdc = await viem.deployContract("MockERC20", ["USD Coin", "USDC", 6]);
        const feeManager = await viem.deployContract("FeeManager", [dao.account.address, treasury.account.address]);
        await feeManager.write.addWhitelistedToken([usdc.address, parseUnits("1", 6), 100n, parseUnits("0.5", 6), parseUnits("50", 6)]);
        const sigDeployer = await viem.deployContract("Erc6492Deployer");
        const escrowV2 = await viem.deployContract("EscrowImplementationV2");
        const impl = await viem.deployContract("EscrowFactoryV2", [sigDeployer.address]);
        const init = encodeFunctionData({
            abi: impl.abi,
            functionName: "initializeFresh",
            args: [feeManager.address, dao.account.address, escrowV2.address, 7n * 86400n],
        });
        const proxy = await viem.deployContract("ERC1967Proxy", [impl.address, init]);
        const factory = await viem.getContractAt("EscrowFactoryV2", proxy.address);

        const now = BigInt(await networkHelpers.time.latest());
        const offer = {
            seller: seller.account.address,
            buyer: zeroAddress,
            token: usdc.address,
            amount: parseUnits("250", 6),
            agent: agent.account.address,
            agentAssignmentFeeBps: 100n,
            agentDisputeFeeBps: 300n,
            buyerProtectionTime: 3n * 86400n,
            termsHash: keccak256(toHex("terms pdf bytes")),
            title: "Logo and brand kit — 3 concepts, 2 revisions ✓",
            salt: keccak256(toHex("random salt")),
            validUntil: now + 86400n,
            version: 2n,
            openMarket: true,
        };
        const chainId = await publicClient.getChainId();
        const domain = { name: "Zenland", version: "2", chainId, verifyingContract: factory.address } as const;

        const viemHash = hashTypedData({ domain, types: OFFER_TYPES, primaryType: "Offer", message: offer });
        assert.equal(await factory.read.hashOffer([offer]), viemHash);

        const [, name, version, domainChainId, verifyingContract] = await factory.read.eip712Domain();
        assert.deepEqual([name, version, Number(domainChainId), verifyingContract.toLowerCase()], ["Zenland", "2", chainId, factory.address.toLowerCase()]);

        const signature = await seller.signTypedData({ domain, types: OFFER_TYPES, primaryType: "Offer", message: offer });

        const quote = await factory.read.quoteOffer([offer, signature]);
        assert.equal(quote.authorised, true);
        await usdc.write.mint([buyer.account.address, quote.total]);
        await usdc.write.approve([factory.address, quote.total], { account: buyer.account });
        await factory.write.acceptOffer([offer, signature], { account: buyer.account });

        const escrow = await viem.getContractAt("EscrowImplementationV2", quote.escrow);
        assert.equal(await escrow.read.state(), 1); // ACTIVE
        assert.equal(await usdc.read.balanceOf([escrow.address]), offer.amount);
        assert.equal(await usdc.read.balanceOf([buyer.account.address]), 0n);
    });
});
