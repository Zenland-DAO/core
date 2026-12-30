// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

import {IPartnerPayouts} from "../interfaces/IPartnerPayouts.sol";

/**
 * @title PartnerPayouts
 * @author Zenland
 * @notice Pays the Zenland partner program on one chain. Each month the DAO sends this contract the chain's partner
 *         share from its fee treasury and sets a Merkle root: for every partner address and token, the total it has
 *         been owed since the program began. A claim pays that total minus what the address already claimed, so one
 *         claim always takes everything owed so far. Full specification: docs/partners-spec.md.
 *
 * Owner: the Zenland DAO on this chain, as for the escrow factory (the timelock on Ethereum, its alias on Arbitrum and
 * Base, the Fx receiver on Polygon).
 *
 * A leaf is keccak256(keccak256(abi.encode(chain id, this contract, account, token, cumulative amount))), the leaf of
 * OpenZeppelin's StandardMerkleTree with types (uint256, address, address, address, uint256). The chain id and this
 * contract's address are inside, so a proof made for one chain or one contract never pays on another.
 *
 * Rules (each tested, test/solidity/PartnerPayouts.t.sol):
 * - only the owner sets a root, and each new root has a greater cycle number; claims check the latest root only;
 * - anyone may claim for an account, and the tokens always go to that account, never to the caller;
 * - claimed[account][token] only grows, and is written before the tokens move;
 * - a claim never pays more than this contract holds of that token (it reverts with our own error first), so in
 *   total no token pays out more than it received;
 * - only the owner withdraws; ownership can move but can't be given up.
 *
 * Tokens are the chain's USDC and USDT, plain ERC-20 (Ethereum's USDT returns no bool, hence SafeERC20). No ETH, no
 * upgrade, no other entry point.
 */
contract PartnerPayouts is IPartnerPayouts, Ownable {
    using SafeERC20 for IERC20;

    // ─────────────────────────────── storage ───────────────────────────────

    bytes32 public override root;
    uint256 public override currentCycle;
    mapping(address account => mapping(address token => uint256)) public override claimed;

    constructor(address owner_) Ownable(owner_) {}

    // ─────────────────────────────── DAO ───────────────────────────────

    /// @inheritdoc IPartnerPayouts
    function setRoot(uint256 cycle, bytes32 newRoot, string calldata treeUri) external override onlyOwner {
        // Cycle numbers may skip months, but never go back: an old tree can't replace a newer one.
        if (cycle <= currentCycle) revert PartnerPayouts__CycleNotNewer(cycle, currentCycle);
        root = newRoot;
        currentCycle = cycle;
        emit RootSet(cycle, newRoot, treeUri);
    }

    /// @inheritdoc IPartnerPayouts
    function withdraw(address token, address to, uint256 amount) external override onlyOwner {
        if (to == address(0)) revert PartnerPayouts__ZeroAddress();
        uint256 balance = IERC20(token).balanceOf(address(this));
        if (amount > balance) revert PartnerPayouts__InsufficientBalance(token, amount, balance);
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    /// @notice Always reverts: without an owner no root could be set again and the money here could never move.
    function renounceOwnership() public pure override {
        revert PartnerPayouts__RenounceDisabled();
    }

    // ─────────────────────────────── partners ───────────────────────────────

    /// @inheritdoc IPartnerPayouts
    function claim(address account, address token, uint256 cumulativeAmount, bytes32[] calldata proof)
        external
        override
    {
        uint256 already = claimed[account][token];
        if (cumulativeAmount <= already) revert PartnerPayouts__NothingToClaim(cumulativeAmount, already);

        bytes32 leaf =
            keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), account, token, cumulativeAmount))));
        if (!MerkleProof.verifyCalldata(proof, root, leaf)) revert PartnerPayouts__InvalidProof();

        uint256 amount = cumulativeAmount - already;
        uint256 balance = IERC20(token).balanceOf(address(this));
        if (amount > balance) revert PartnerPayouts__InsufficientBalance(token, amount, balance);

        // Written before the transfer, so a token that calls back can't be claimed twice.
        claimed[account][token] = cumulativeAmount;
        IERC20(token).safeTransfer(account, amount);
        emit Claimed(account, token, amount, cumulativeAmount, currentCycle);
    }
}
