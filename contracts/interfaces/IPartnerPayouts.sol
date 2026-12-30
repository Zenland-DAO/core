// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title IPartnerPayouts
 * @author Zenland
 * @notice The payout contract of the Zenland partner program, one per chain. Once a month the DAO funds it from that
 *         chain's fee treasury and sets a Merkle root of what each partner is owed in total so far; partners claim.
 *         Full specification: docs/partners-spec.md.
 * @dev zen.land finds a cycle's tree file from the URL in RootSet, and the monthly script reads Claimed events and
 *      claimed(), so changing an event means changing the SDK and the monthly script too.
 */
interface IPartnerPayouts {
    /// @param treeUri Where the tree file (OpenZeppelin StandardMerkleTree dump) of this root is published.
    event RootSet(uint256 indexed cycle, bytes32 root, string treeUri);
    /// @param amount What this claim paid; cumulativeAmount is the account's total claimed for the token after it.
    event Claimed(
        address indexed account,
        address indexed token,
        uint256 amount,
        uint256 cumulativeAmount,
        uint256 indexed cycle
    );
    event Withdrawn(address indexed token, address indexed to, uint256 amount);

    error PartnerPayouts__CycleNotNewer(uint256 cycle, uint256 currentCycle);
    error PartnerPayouts__InvalidProof();
    error PartnerPayouts__NothingToClaim(uint256 cumulativeAmount, uint256 alreadyClaimed);
    error PartnerPayouts__InsufficientBalance(address token, uint256 needed, uint256 balance);
    error PartnerPayouts__ZeroAddress();
    error PartnerPayouts__RenounceDisabled();

    /// @notice Sets the root of a new cycle (owner only). `cycle` must be greater than the current one, e.g. 202704.
    function setRoot(uint256 cycle, bytes32 newRoot, string calldata treeUri) external;

    /// @notice Pays `account` what it is owed in `token` beyond what it has already claimed. Anyone may call; the
    ///         tokens always go to `account`.
    /// @param cumulativeAmount The account's total for the token in the latest tree (not the amount of this claim).
    function claim(address account, address token, uint256 cumulativeAmount, bytes32[] calldata proof) external;

    /// @notice Moves tokens out (owner only): to end the program or move it to a new contract.
    function withdraw(address token, address to, uint256 amount) external;

    /// @notice The latest root; every claim is checked against it.
    function root() external view returns (bytes32);

    /// @notice The latest root's cycle number (YYYYMM), 0 before the first root.
    function currentCycle() external view returns (uint256);

    /// @notice What `account` has claimed in `token` in total, ever. Never decreases.
    function claimed(address account, address token) external view returns (uint256);
}
