// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title IPartnerCodes
 * @author Zenland
 * @notice The partner code registry of the Zenland partner program, on Base only. A partner registers a short code;
 *         zen.land appends it after the buyer's paying call when the buyer came through the partner's link, and the
 *         monthly count reads it from the transaction. Full specification: docs/partners-spec.md.
 * @dev The monthly count reads every PayoutSet event of a code (its payout history), so changing an event means
 *      changing the SDK and the monthly script too.
 */
interface IPartnerCodes {
    /// @notice What register would do with a code right now. Invalid wins over Reserved, Reserved over Taken.
    enum Status {
        Free,
        Taken,
        Reserved,
        Invalid
    }

    event CodeRegistered(bytes32 indexed codeHash, address indexed owner, string code);
    /// @notice Emitted by register (the first payout address = the owner) and by every setPayout.
    event PayoutSet(bytes32 indexed codeHash, address indexed payout, string code);

    error PartnerCodes__InvalidCode(string code);
    error PartnerCodes__ReservedCode(string code);
    error PartnerCodes__CodeTaken(string code);
    /// @param code The code this address already owns.
    error PartnerCodes__AlreadyHasCode(address owner, string code);
    error PartnerCodes__NotCodeOwner(address caller);
    error PartnerCodes__UnknownCode(string code);
    error PartnerCodes__ZeroAddress();

    /// @notice Registers `code` for the caller, who becomes its owner and first payout address, for good.
    function register(string calldata code) external;

    /// @notice Moves the code's payout address. Only the code's owner; `payout` must not be zero.
    function setPayout(string calldata code, address payout) external;

    /// @notice zen.land's live "free / taken" check. Never reverts.
    function check(string calldata code) external view returns (Status);

    /// @return The code's owner, or address(0) if it is not registered.
    function ownerOf(string calldata code) external view returns (address);

    /// @return The code's payout address, or address(0) if it is not registered.
    function payoutOf(string calldata code) external view returns (address);

    /// @return The block time of the code's registration, or 0 if it is not registered.
    function registeredAt(string calldata code) external view returns (uint64);

    /// @return The code `owner` registered, or "" if it has none.
    function codeOf(address owner) external view returns (string memory);
}
