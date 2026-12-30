// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";

import {PartnerCodes} from "../../contracts/partners/PartnerCodes.sol";
import {IPartnerCodes} from "../../contracts/interfaces/IPartnerCodes.sol";

/**
 * @title PartnerCodesTest
 * @notice docs/partners-spec.md §1–§2: the code format with passing and failing examples, the reserved words (exact and
 *         inside a code, dashes ignored), first come first served, one code per address for good, only the owner moves the payout,
 *         events, `check` agreeing with `register`, and the §2 invariants under random sequences of calls.
 *
 * `_refStatus` is a second, independent implementation of the rules (an allow-list string and a word list instead of
 * byte ranges and hash comparisons). The fuzz tests check the contract against it.
 */
contract PartnerCodesTest is Test {
    PartnerCodes codes;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address stranger = makeAddr("stranger");

    string[36] RESERVED = [
        "abuse", "admin", "administrator", "airdrop", "api", "app", "bonus", "claim", "dao", "docs", "escrow", "free",
        "help", "info", "legal", "mod", "moderator", "null", "official", "owner", "partner", "partners", "ref",
        "refund", "root", "security", "staff", "support", "system", "team", "test", "undefined", "verify", "wallet",
        "www", "zen"
    ];
    string[3] BRANDS = ["zenland", "nyknyc", "daoland"];

    function setUp() public {
        vm.warp(1_800_000_000);
        codes = new PartnerCodes();
    }

    // ─────────────────────────────── register ───────────────────────────────

    function test_register_storesOwnerPayoutTimeAndCode() public {
        vm.prank(alice);
        codes.register("alice");

        assertEq(codes.ownerOf("alice"), alice);
        assertEq(codes.payoutOf("alice"), alice);
        assertEq(codes.registeredAt("alice"), 1_800_000_000);
        assertEq(codes.codeOf(alice), "alice");
        assertEq(uint8(codes.check("alice")), uint8(IPartnerCodes.Status.Taken));
    }

    function test_register_emitsCodeRegisteredThenPayoutSet() public {
        bytes32 h = keccak256("alice");
        vm.expectEmit(true, true, false, true, address(codes));
        emit IPartnerCodes.CodeRegistered(h, alice, "alice");
        vm.expectEmit(true, true, false, true, address(codes));
        emit IPartnerCodes.PayoutSet(h, alice, "alice");
        vm.prank(alice);
        codes.register("alice");
    }

    function test_unregistered_readsAreZero() public view {
        assertEq(codes.ownerOf("nobody"), address(0));
        assertEq(codes.payoutOf("nobody"), address(0));
        assertEq(codes.registeredAt("nobody"), 0);
        assertEq(codes.codeOf(alice), "");
        assertEq(uint8(codes.check("nobody")), uint8(IPartnerCodes.Status.Free));
    }

    function test_register_acceptsValidFormats() public {
        string[10] memory ok = [
            "abc", "a-b", "123", "0-0", "a1b2c3", "abcdefghijklmnopqrst", "x-y-z", "web3-deals", "9lives", "zenx"
        ];
        for (uint256 i; i < ok.length; ++i) {
            address who = address(uint160(0x1000 + i));
            assertEq(uint8(codes.check(ok[i])), uint8(IPartnerCodes.Status.Free), ok[i]);
            vm.prank(who);
            codes.register(ok[i]);
            assertEq(codes.ownerOf(ok[i]), who, ok[i]);
        }
    }

    function test_register_refusesBadFormats() public {
        string[18] memory bad = [
            "", "a", "ab", "abcdefghijklmnopqrstu", "ABC", "Alice", "aliCe", "-ab", "ab-", "a--b", "---", "a_b", "a b",
            "a.b", "caf\xc3\xa9", "a\x00b", "abc/", " abc"
        ];
        for (uint256 i; i < bad.length; ++i) {
            assertEq(uint8(codes.check(bad[i])), uint8(IPartnerCodes.Status.Invalid), bad[i]);
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__InvalidCode.selector, bad[i]));
            codes.register(bad[i]);
        }
    }

    function test_register_refusesEveryReservedWord() public {
        for (uint256 i; i < RESERVED.length; ++i) {
            assertEq(uint8(codes.check(RESERVED[i])), uint8(IPartnerCodes.Status.Reserved), RESERVED[i]);
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__ReservedCode.selector, RESERVED[i]));
            codes.register(RESERVED[i]);
        }
    }

    function test_reservedWords_areExactOnly() public {
        // Reserved words are refused only as the whole code; brand words anywhere.
        string[8] memory free = ["admins", "my-admin", "zen1and", "zenx", "teams", "apis", "refs", "free-deals"];
        for (uint256 i; i < free.length; ++i) {
            assertEq(uint8(codes.check(free[i])), uint8(IPartnerCodes.Status.Free), free[i]);
        }
        vm.prank(alice);
        codes.register("my-admin");
    }

    function test_register_refusesBrandWordsAnywhere() public {
        string[9] memory bad = [
            "zenland", "zenland-team", "getnyknyc", "nyknyc", "daoland", "mydaoland1", "a-zenland-b", "xnyknycx",
            "zenland1"
        ];
        for (uint256 i; i < bad.length; ++i) {
            assertEq(uint8(codes.check(bad[i])), uint8(IPartnerCodes.Status.Reserved), bad[i]);
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__ReservedCode.selector, bad[i]));
            codes.register(bad[i]);
        }
        // Dashes don't hide a brand word; a brand word cut by another character does not count.
        string[7] memory dashed =
            ["zen-land", "zen-land-team", "nyk-nyc", "get-nyk-nyc", "dao-land", "z-e-n-l-a-n-d", "n-yknyc"];
        for (uint256 i; i < dashed.length; ++i) {
            assertEq(uint8(codes.check(dashed[i])), uint8(IPartnerCodes.Status.Reserved), dashed[i]);
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__ReservedCode.selector, dashed[i]));
            codes.register(dashed[i]);
        }
        assertEq(uint8(codes.check("zen1and")), uint8(IPartnerCodes.Status.Free));
        assertEq(uint8(codes.check("zen-lands-x")), uint8(IPartnerCodes.Status.Reserved));
        assertEq(uint8(codes.check("zen-la-x")), uint8(IPartnerCodes.Status.Free));
        // The exact words stay exact: a dash makes a different code.
        assertEq(uint8(codes.check("ad-min")), uint8(IPartnerCodes.Status.Free));
    }

    function test_register_firstComeFirstServed() public {
        vm.prank(alice);
        codes.register("deals");
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__CodeTaken.selector, "deals"));
        codes.register("deals");
        assertEq(codes.ownerOf("deals"), alice);
        assertEq(codes.codeOf(bob), "");
    }

    function test_register_oneCodePerAddressForGood() public {
        vm.prank(alice);
        codes.register("alice");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__AlreadyHasCode.selector, alice, "alice"));
        codes.register("alice2");

        // Moving the payout away doesn't free the owner to register again.
        vm.prank(alice);
        codes.setPayout("alice", bob);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__AlreadyHasCode.selector, alice, "alice"));
        codes.register("alice3");
        assertEq(uint8(codes.check("alice2")), uint8(IPartnerCodes.Status.Free));
    }

    function test_register_checkOrder_formatReservedTakenThenCaller() public {
        vm.prank(alice);
        codes.register("alice");
        vm.prank(bob);
        codes.register("bob");

        // alice already has a code, but every other reason is reported first.
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__InvalidCode.selector, "ADMIN"));
        codes.register("ADMIN");
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__ReservedCode.selector, "admin"));
        codes.register("admin");
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__CodeTaken.selector, "bob"));
        codes.register("bob");
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__AlreadyHasCode.selector, alice, "alice"));
        codes.register("carol");
        vm.stopPrank();
    }

    function test_register_worksForContracts() public {
        // A NYKNYC wallet (or any contract) registers like an EOA.
        Caller wallet = new Caller();
        wallet.register(codes, "wallet-shop");
        assertEq(codes.ownerOf("wallet-shop"), address(wallet));
        assertEq(codes.payoutOf("wallet-shop"), address(wallet));
    }

    // ─────────────────────────────── setPayout ───────────────────────────────

    function test_setPayout_byOwner() public {
        vm.prank(alice);
        codes.register("alice");

        vm.expectEmit(true, true, false, true, address(codes));
        emit IPartnerCodes.PayoutSet(keccak256("alice"), bob, "alice");
        vm.prank(alice);
        codes.setPayout("alice", bob);

        assertEq(codes.payoutOf("alice"), bob);
        assertEq(codes.ownerOf("alice"), alice);
        assertEq(codes.codeOf(alice), "alice");
        assertEq(codes.codeOf(bob), "");
        assertEq(codes.registeredAt("alice"), 1_800_000_000);

        // Back again; the same address twice is allowed and logged.
        vm.prank(alice);
        codes.setPayout("alice", alice);
        vm.prank(alice);
        codes.setPayout("alice", alice);
        assertEq(codes.payoutOf("alice"), alice);
    }

    function test_setPayout_onlyOwner_notThePayoutAddress() public {
        vm.prank(alice);
        codes.register("alice");
        vm.prank(alice);
        codes.setPayout("alice", bob);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__NotCodeOwner.selector, bob));
        codes.setPayout("alice", bob);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__NotCodeOwner.selector, stranger));
        codes.setPayout("alice", stranger);

        assertEq(codes.payoutOf("alice"), bob);
    }

    function test_setPayout_ownerOfAnotherCodeCannotMoveThis() public {
        vm.prank(alice);
        codes.register("alice");
        vm.prank(bob);
        codes.register("bob");
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__NotCodeOwner.selector, bob));
        codes.setPayout("alice", bob);
    }

    function test_setPayout_unknownCode() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__UnknownCode.selector, "ghost"));
        codes.setPayout("ghost", alice);
        // A reserved or malformed code is simply unknown here.
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__UnknownCode.selector, "ADMIN"));
        codes.setPayout("ADMIN", alice);
    }

    function test_setPayout_zeroAddress() public {
        vm.prank(alice);
        codes.register("alice");
        vm.prank(alice);
        vm.expectRevert(IPartnerCodes.PartnerCodes__ZeroAddress.selector);
        codes.setPayout("alice", address(0));
        assertEq(codes.payoutOf("alice"), alice);
    }

    function test_codesAreCaseExact() public {
        vm.prank(alice);
        codes.register("alice");
        // "Alice" is not another spelling of "alice": it is malformed, and no read finds alice through it.
        assertEq(codes.ownerOf("Alice"), address(0));
        assertEq(uint8(codes.check("Alice")), uint8(IPartnerCodes.Status.Invalid));
    }

    function test_holdsNoEth() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(codes).call{value: 1}("");
        assertFalse(ok);
        vm.prank(alice);
        (ok,) = address(codes).call{value: 1}(abi.encodeCall(PartnerCodes.register, ("alice")));
        assertFalse(ok);
    }

    // ─────────────────────────────── fuzz: the rules ───────────────────────────────

    /// check never reverts and equals the reference, whatever the bytes.
    function testFuzz_check_matchesReference_anyBytes(bytes memory raw) public view {
        assertEq(uint8(codes.check(string(raw))), uint8(_refStatus(raw)));
    }

    /// Codes drawn from a near-valid alphabet, so all four answers come up often.
    function testFuzz_register_matchesReference(uint256 seed, uint8 len, uint8 brand) public {
        bytes memory code = _draw(seed, len, brand);
        _registerAgainstReference(code, stranger);
    }

    /// Reserved words with one character changed, added or removed.
    function testFuzz_reservedNeighbours(uint8 which, uint8 pos, uint8 ch, uint8 op) public {
        bytes memory w = bytes(RESERVED[which % RESERVED.length]);
        bytes memory alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-";
        bytes1 c = alphabet[ch % alphabet.length];
        uint256 p = pos % (w.length + 1);
        bytes memory code;
        if (op % 3 == 0) code = bytes.concat(_slice(w, 0, p), bytes1(c), _slice(w, p, w.length)); // insert
        else if (op % 3 == 1 && p < w.length) code = bytes.concat(_slice(w, 0, p), _slice(w, p + 1, w.length)); // drop
        else {
            code = bytes.concat(w);
            code[p % w.length] = c; // replace
        }
        _registerAgainstReference(code, stranger);
    }

    /// A brand word with one or two dashes put inside it is still refused, wherever it sits in the code.
    function testFuzz_brandWordsWithDashes(uint8 which, uint8 p1, uint8 p2, uint8 pre, uint8 post) public {
        bytes memory w = bytes(BRANDS[which % BRANDS.length]);
        uint256 a = 1 + (p1 % (w.length - 1)); // a dash after character a (never first or last)
        uint256 b = 1 + (p2 % (w.length - 1));
        if (b < a) (a, b) = (b, a);
        bytes memory code = bytes.concat(_slice(w, 0, a), "-", _slice(w, a, w.length));
        if (b != a) code = bytes.concat(_slice(code, 0, b + 1), "-", _slice(code, b + 1, code.length));
        if (pre % 3 == 1) code = bytes.concat("my-", code);
        if (post % 3 == 1) code = bytes.concat(code, "9");
        assertEq(uint8(_refStatus(code)), uint8(IPartnerCodes.Status.Reserved), string(code));
        _registerAgainstReference(code, stranger);
    }

    /// check = register, also for a code that is already taken and for a caller that already has one.
    function testFuzz_checkEqualsRegister_afterRegistrations(uint256 seed, uint8 len) public {
        vm.prank(alice);
        codes.register("alice");
        bytes memory code = _draw(seed, len, 0);
        IPartnerCodes.Status before = codes.check(string(code));
        assertEq(uint8(before), uint8(_refStatus(code)));

        vm.prank(alice); // alice already has a code: refused, with the code's own reason first if it has one
        if (before == IPartnerCodes.Status.Free) {
            vm.expectRevert(abi.encodeWithSelector(IPartnerCodes.PartnerCodes__AlreadyHasCode.selector, alice, "alice"));
        } else {
            vm.expectRevert(_errorFor(before, code));
        }
        codes.register(string(code));
    }

    // ─────────────────────────────── fuzz: the invariants ───────────────────────────────

    struct Seen {
        bool registered;
        address owner;
        address payout;
        uint64 at;
    }

    address[5] actors;
    bytes[] known; // codes registered so far
    mapping(bytes32 => Seen) seen;
    mapping(address => bytes) codeOfSeen;

    /**
     * Random sequences of register and setPayout from five actors (each call may fail). After every step: an owner
     * never changes, an address's code never changes, payout != 0 exactly when owner != 0, the payout is the last one
     * the owner set, and every registered code passes the reference rules.
     */
    function testFuzz_invariants_randomSequences(uint256[24] memory steps) public {
        for (uint256 i; i < actors.length; ++i) actors[i] = address(uint160(0xA000 + i));

        for (uint256 s; s < steps.length; ++s) {
            uint256 r = steps[s];
            address who = actors[r % actors.length];
            r /= actors.length;
            vm.warp(block.timestamp + 1);

            if (r % 2 == 0 || known.length == 0) {
                // register: half the time a code that already exists
                bytes memory code;
                if (r % 4 == 2 && known.length != 0) code = known[(r >> 8) % known.length];
                else if ((r >> 30) % 2 == 0) code = _valid(r >> 32);
                else code = _draw(r >> 16, uint8(r >> 8), uint8(r >> 12));
                IPartnerCodes.Status expected = _refStatus(code);
                vm.prank(who);
                try codes.register(string(code)) {
                    bytes32 h = keccak256(code);
                    assertFalse(seen[h].registered, "a code was registered twice");
                    assertEq(codeOfSeen[who].length, 0, "an address registered twice");
                    assertEq(uint8(expected), uint8(IPartnerCodes.Status.Free), "registered against the rules");
                    seen[h] = Seen(true, who, who, uint64(block.timestamp));
                    codeOfSeen[who] = code;
                    known.push(code);
                } catch {}
            } else {
                // setPayout on a known code, by anyone, to anyone (sometimes zero)
                bytes memory code = known[(r >> 8) % known.length];
                address to = (r >> 20) % 7 == 0 ? address(0) : actors[(r >> 24) % actors.length];
                vm.prank(who);
                try codes.setPayout(string(code), to) {
                    Seen storage k = seen[keccak256(code)];
                    assertEq(who, k.owner, "someone else moved the payout");
                    assertTrue(to != address(0), "payout set to zero");
                    k.payout = to;
                } catch {}
            }
            _checkInvariants();
        }
    }

    function _checkInvariants() internal view {
        for (uint256 i; i < known.length; ++i) {
            string memory c = string(known[i]);
            Seen storage k = seen[keccak256(known[i])];
            assertEq(codes.ownerOf(c), k.owner);
            assertEq(codes.payoutOf(c), k.payout);
            assertTrue(codes.payoutOf(c) != address(0));
            assertEq(codes.registeredAt(c), k.at);
            assertEq(uint8(codes.check(c)), uint8(IPartnerCodes.Status.Taken));
        }
        for (uint256 i; i < actors.length; ++i) {
            assertEq(bytes(codes.codeOf(actors[i])), codeOfSeen[actors[i]]);
        }
    }

    // ─────────────────────────────── helpers ───────────────────────────────

    /// Registers `code` as a fresh `who` and checks the outcome against the reference.
    function _registerAgainstReference(bytes memory code, address who) internal {
        IPartnerCodes.Status expected = _refStatus(code);
        assertEq(uint8(codes.check(string(code))), uint8(expected));
        vm.prank(who);
        if (expected == IPartnerCodes.Status.Free) {
            codes.register(string(code));
            assertEq(codes.ownerOf(string(code)), who);
        } else {
            vm.expectRevert(_errorFor(expected, code));
            codes.register(string(code));
        }
    }

    function _errorFor(IPartnerCodes.Status s, bytes memory code) internal pure returns (bytes memory) {
        if (s == IPartnerCodes.Status.Invalid) {
            return abi.encodeWithSelector(IPartnerCodes.PartnerCodes__InvalidCode.selector, string(code));
        }
        if (s == IPartnerCodes.Status.Reserved) {
            return abi.encodeWithSelector(IPartnerCodes.PartnerCodes__ReservedCode.selector, string(code));
        }
        return abi.encodeWithSelector(IPartnerCodes.PartnerCodes__CodeTaken.selector, string(code));
    }

    /// 0–23 characters from an alphabet weighted to valid ones, sometimes with a brand word spliced in.
    function _draw(uint256 seed, uint8 len, uint8 brand) internal view returns (bytes memory code) {
        bytes memory alphabet = "aaenlzdky019--A_.";
        uint256 n = len % 24;
        code = new bytes(n);
        for (uint256 i; i < n; ++i) {
            code[i] = alphabet[uint256(keccak256(abi.encode(seed, i))) % alphabet.length];
        }
        if (brand % 4 == 1) {
            bytes memory b = bytes(BRANDS[(brand >> 2) % BRANDS.length]);
            uint256 at = n == 0 ? 0 : seed % (n + 1);
            code = bytes.concat(_slice(code, 0, at), b, _slice(code, at, n));
        } else if (brand % 4 == 2) {
            code = bytes(RESERVED[seed % RESERVED.length]);
        }
    }

    /// "p" and three letters: always valid, never reserved, and often the same code twice.
    function _valid(uint256 seed) internal pure returns (bytes memory) {
        return abi.encodePacked(
            "p", bytes1(uint8(97 + seed % 6)), bytes1(uint8(97 + (seed >> 8) % 6)), bytes1(uint8(97 + (seed >> 16) % 6))
        );
    }

    function _slice(bytes memory b, uint256 from, uint256 to) internal pure returns (bytes memory out) {
        out = new bytes(to - from);
        for (uint256 i; i < out.length; ++i) out[i] = b[from + i];
    }

    // ─────────────────────────────── reference rules ───────────────────────────────

    function _refStatus(bytes memory code) internal view returns (IPartnerCodes.Status) {
        if (!_refFormat(code)) return IPartnerCodes.Status.Invalid;
        for (uint256 i; i < RESERVED.length; ++i) {
            if (_equal(code, bytes(RESERVED[i]))) return IPartnerCodes.Status.Reserved;
        }
        bytes memory letters = _refWithoutDashes(code);
        for (uint256 i; i < BRANDS.length; ++i) {
            if (_refContains(letters, bytes(BRANDS[i]))) return IPartnerCodes.Status.Reserved;
        }
        if (codes.ownerOf(string(code)) != address(0)) return IPartnerCodes.Status.Taken;
        return IPartnerCodes.Status.Free;
    }

    function _refFormat(bytes memory code) internal pure returns (bool) {
        if (code.length < 3 || code.length > 20) return false;
        bytes memory allowed = "abcdefghijklmnopqrstuvwxyz0123456789-";
        for (uint256 i; i < code.length; ++i) {
            bool found;
            for (uint256 j; j < allowed.length; ++j) {
                if (code[i] == allowed[j]) found = true;
            }
            if (!found) return false;
        }
        if (code[0] == "-" || code[code.length - 1] == "-") return false;
        return !_refContains(code, "--");
    }

    /// Rebuilds the code from its non-dash characters by string concatenation.
    function _refWithoutDashes(bytes memory code) internal pure returns (bytes memory out) {
        for (uint256 i; i < code.length; ++i) {
            if (code[i] != "-") out = bytes.concat(out, code[i]);
        }
    }

    function _refContains(bytes memory hay, bytes memory needle) internal pure returns (bool) {
        if (needle.length > hay.length) return false;
        for (uint256 i; i <= hay.length - needle.length; ++i) {
            uint256 j;
            while (j < needle.length && hay[i + j] == needle[j]) ++j;
            if (j == needle.length) return true;
        }
        return false;
    }

    function _equal(bytes memory a, bytes memory b) internal pure returns (bool) {
        if (a.length != b.length) return false;
        for (uint256 i; i < a.length; ++i) {
            if (a[i] != b[i]) return false;
        }
        return true;
    }
}

/// A contract that registers, standing in for a smart wallet.
contract Caller {
    function register(PartnerCodes codes, string calldata code) external {
        codes.register(code);
    }
}
