// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {IPartnerCodes} from "../interfaces/IPartnerCodes.sol";

/**
 * @title PartnerCodes
 * @author Zenland
 * @notice The partner code registry of the Zenland partner program, deployed on Base only and read for deals on every
 *         chain. Anyone registers one short code; it is theirs for good. Full specification: docs/partners-spec.md.
 *
 * A code is 3 to 20 characters from a-z, 0-9 and "-", starts and ends with a letter or digit and never has "--".
 * Upper case is refused, not folded, so the code on-chain is exactly the code in links. A fixed list of words is
 * refused exactly, and three brand words are refused anywhere inside a code, dashes ignored (so "zen-land" is refused
 * like "zenland"). Both lists are constants: changing them means a new registry, and so a new address inside every
 * partner suffix.
 *
 * Invariants (each tested, test/solidity/PartnerCodes.t.sol):
 * - a code has at most one owner, and once set it never changes (no transfer, release, rename or expiry);
 * - an address owns at most one code, ever, and that never changes;
 * - a code has a payout address exactly when it has an owner, and only its owner moves it;
 * - every registered code has the format above and is not reserved;
 * - check returns what register would do with the code (except that it ignores who is asking), and never reverts.
 *
 * No owner, no admin, no upgrade, holds no ETH or tokens. No constructor arguments, so a CREATE2 deployment gives the
 * same address on Base and Base Sepolia, known before anyone deploys it.
 */
contract PartnerCodes is IPartnerCodes {
    // ─────────────────────────────── constants ───────────────────────────────

    uint256 public constant MIN_LENGTH = 3;
    uint256 public constant MAX_LENGTH = 20;

    // ─────────────────────────────── storage ───────────────────────────────

    struct Code {
        address owner; // address(0) = not registered
        uint64 registeredAt; // block time of register
        address payout; // receives this code's claims on every chain
    }

    mapping(bytes32 codeHash => Code) private _codes; // codeHash = keccak256(bytes(code))
    mapping(address owner => string) private _codeOf;

    // ─────────────────────────────── partners ───────────────────────────────

    /// @inheritdoc IPartnerCodes
    function register(string calldata code) external override {
        // The order of the checks is part of the spec: format, reserved, taken, then the caller.
        Status status = _status(bytes(code));
        if (status == Status.Invalid) revert PartnerCodes__InvalidCode(code);
        if (status == Status.Reserved) revert PartnerCodes__ReservedCode(code);
        if (status == Status.Taken) revert PartnerCodes__CodeTaken(code);
        if (bytes(_codeOf[msg.sender]).length != 0) revert PartnerCodes__AlreadyHasCode(msg.sender, _codeOf[msg.sender]);

        bytes32 codeHash = keccak256(bytes(code));
        _codes[codeHash] = Code({owner: msg.sender, registeredAt: uint64(block.timestamp), payout: msg.sender});
        _codeOf[msg.sender] = code;

        emit CodeRegistered(codeHash, msg.sender, code);
        emit PayoutSet(codeHash, msg.sender, code);
    }

    /// @inheritdoc IPartnerCodes
    function setPayout(string calldata code, address payout) external override {
        bytes32 codeHash = keccak256(bytes(code));
        Code storage c = _codes[codeHash];
        if (c.owner == address(0)) revert PartnerCodes__UnknownCode(code);
        if (msg.sender != c.owner) revert PartnerCodes__NotCodeOwner(msg.sender);
        if (payout == address(0)) revert PartnerCodes__ZeroAddress();

        c.payout = payout;
        emit PayoutSet(codeHash, payout, code);
    }

    // ─────────────────────────────── reads ───────────────────────────────

    /// @inheritdoc IPartnerCodes
    function check(string calldata code) external view override returns (Status) {
        return _status(bytes(code));
    }

    /// @inheritdoc IPartnerCodes
    function ownerOf(string calldata code) external view override returns (address) {
        return _codes[keccak256(bytes(code))].owner;
    }

    /// @inheritdoc IPartnerCodes
    function payoutOf(string calldata code) external view override returns (address) {
        return _codes[keccak256(bytes(code))].payout;
    }

    /// @inheritdoc IPartnerCodes
    function registeredAt(string calldata code) external view override returns (uint64) {
        return _codes[keccak256(bytes(code))].registeredAt;
    }

    /// @inheritdoc IPartnerCodes
    function codeOf(address owner) external view override returns (string memory) {
        return _codeOf[owner];
    }

    // ─────────────────────────────── rules ───────────────────────────────

    /// @dev Invalid before Reserved before Taken, so zen.land explains the format before saying "taken".
    function _status(bytes calldata code) private view returns (Status) {
        if (!_hasValidFormat(code)) return Status.Invalid;
        if (_isReserved(code)) return Status.Reserved;
        if (_codes[keccak256(code)].owner != address(0)) return Status.Taken;
        return Status.Free;
    }

    /// @dev 3–20 bytes of a-z, 0-9, "-"; no "-" first or last; no "--".
    function _hasValidFormat(bytes calldata code) private pure returns (bool) {
        uint256 n = code.length;
        if (n < MIN_LENGTH || n > MAX_LENGTH) return false;
        if (code[0] == "-" || code[n - 1] == "-") return false;
        for (uint256 i; i < n; ++i) {
            bytes1 b = code[i];
            if (b == "-") {
                if (code[i - 1] == "-") return false; // i > 0: code[0] is not "-"
            } else if (!((b >= "a" && b <= "z") || (b >= "0" && b <= "9"))) {
                return false;
            }
        }
        return true;
    }

    /// @dev Only called on codes with a valid format. The brand words are looked for with the dashes taken out.
    function _isReserved(bytes calldata code) private pure returns (bool) {
        if (_isReservedWord(keccak256(code))) return true;
        bytes memory letters = _withoutDashes(code);
        return _contains(letters, "zenland") || _contains(letters, "nyknyc") || _contains(letters, "daoland");
    }

    /// @dev Words refused exactly (36). Same list as docs/partners-spec.md, checked by test/typescript/partners.
    function _isReservedWord(bytes32 h) private pure returns (bool) {
        return h == keccak256("abuse") || h == keccak256("admin") || h == keccak256("administrator")
            || h == keccak256("airdrop") || h == keccak256("api") || h == keccak256("app") || h == keccak256("bonus")
            || h == keccak256("claim") || h == keccak256("dao") || h == keccak256("docs") || h == keccak256("escrow")
            || h == keccak256("free") || h == keccak256("help") || h == keccak256("info") || h == keccak256("legal")
            || h == keccak256("mod") || h == keccak256("moderator") || h == keccak256("null")
            || h == keccak256("official") || h == keccak256("owner") || h == keccak256("partner")
            || h == keccak256("partners") || h == keccak256("ref") || h == keccak256("refund") || h == keccak256("root")
            || h == keccak256("security") || h == keccak256("staff") || h == keccak256("support")
            || h == keccak256("system") || h == keccak256("team") || h == keccak256("test")
            || h == keccak256("undefined") || h == keccak256("verify") || h == keccak256("wallet")
            || h == keccak256("www") || h == keccak256("zen");
    }

    /// @dev `code` with every "-" removed.
    function _withoutDashes(bytes calldata code) private pure returns (bytes memory out) {
        uint256 dashes;
        for (uint256 i; i < code.length; ++i) {
            if (code[i] == "-") ++dashes;
        }
        out = new bytes(code.length - dashes);
        uint256 n;
        for (uint256 i; i < code.length; ++i) {
            if (code[i] != "-") out[n++] = code[i];
        }
    }

    /// @dev True if `word` appears anywhere in `text`.
    function _contains(bytes memory text, bytes memory word) private pure returns (bool) {
        uint256 w = word.length;
        if (text.length < w) return false;
        for (uint256 i; i + w <= text.length; ++i) {
            uint256 j;
            while (j < w && text[i + j] == word[j]) ++j;
            if (j == w) return true;
        }
        return false;
    }
}
