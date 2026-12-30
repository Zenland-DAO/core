// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {PartnerPayouts} from "../../contracts/partners/PartnerPayouts.sol";
import {IPartnerPayouts} from "../../contracts/interfaces/IPartnerPayouts.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/// A token like Ethereum's USDT: transfer and transferFrom return nothing.
contract NoBoolToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

/// A token that calls back into PartnerPayouts during a transfer, to try a second claim of the same leaf.
contract ReentrantToken {
    mapping(address => uint256) public balanceOf;
    PartnerPayouts public target;
    bytes public replay; // the claim call to repeat
    bool public innerSucceeded;
    bool public innerTried;

    function arm(PartnerPayouts target_, bytes calldata replay_) external {
        target = target_;
        replay = replay_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (address(target) != address(0) && !innerTried) {
            innerTried = true;
            (innerSucceeded,) = address(target).call(replay);
        }
        return true;
    }
}

/**
 * @title PartnerPayoutsTest
 * @notice docs/partners-spec.md §6.1 rules 1–6 and the §6.2 leaf: only the owner sets newer roots, claims check the
 *         latest root, anyone claims and the account is paid, cumulative top-ups, double claims, wrong proofs (amount,
 *         account, token, chain, contract), underfunded claims revert with our error, owner-only withdraw, no renounce,
 *         a USDT-like token, a token that calls back, and the fuzzed "never more than funded" property.
 *
 * Trees here are built in Solidity (sorted-pair hashing, as MerkleProof verifies). The TypeScript test
 * test/typescript/partners/PartnerPayouts.test.ts checks that trees from OpenZeppelin's merkle-tree package, as the monthly
 * script makes them, verify too.
 */
contract PartnerPayoutsTest is Test {
    PartnerPayouts payouts;
    MockERC20 usdc;

    address dao = makeAddr("dao");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address stranger = makeAddr("stranger");

    struct Leaf {
        address account;
        address token;
        uint256 amount;
    }

    uint256 homeChain;

    function setUp() public {
        homeChain = block.chainid;
        payouts = new PartnerPayouts(dao);
        usdc = new MockERC20("USD Coin", "USDC", 6);
    }

    // ─────────────────────────────── rule 1: roots ───────────────────────────────

    function test_initialState() public view {
        assertEq(payouts.owner(), dao);
        assertEq(payouts.root(), bytes32(0));
        assertEq(payouts.currentCycle(), 0);
        assertEq(payouts.claimed(alice, address(usdc)), 0);
    }

    function test_constructor_refusesZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new PartnerPayouts(address(0));
    }

    function test_setRoot_onlyOwner() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        payouts.setRoot(202704, bytes32(uint256(1)), "uri");
    }

    function test_setRoot_storesAndEmitsTreeUri() public {
        vm.expectEmit(true, false, false, true, address(payouts));
        emit IPartnerPayouts.RootSet(202704, bytes32(uint256(7)), "https://example.org/tree-base.json");
        vm.prank(dao);
        payouts.setRoot(202704, bytes32(uint256(7)), "https://example.org/tree-base.json");
        assertEq(payouts.root(), bytes32(uint256(7)));
        assertEq(payouts.currentCycle(), 202704);
    }

    function test_setRoot_cycleMustBeNewer_skipsAllowed() public {
        vm.startPrank(dao);
        vm.expectRevert(abi.encodeWithSelector(IPartnerPayouts.PartnerPayouts__CycleNotNewer.selector, 0, 0));
        payouts.setRoot(0, bytes32(uint256(1)), "");

        payouts.setRoot(202704, bytes32(uint256(1)), "");
        vm.expectRevert(
            abi.encodeWithSelector(IPartnerPayouts.PartnerPayouts__CycleNotNewer.selector, 202704, 202704)
        );
        payouts.setRoot(202704, bytes32(uint256(2)), "");
        vm.expectRevert(
            abi.encodeWithSelector(IPartnerPayouts.PartnerPayouts__CycleNotNewer.selector, 202703, 202704)
        );
        payouts.setRoot(202703, bytes32(uint256(2)), "");

        // months may be skipped (a cycle with nothing new on this chain sets no root)
        payouts.setRoot(202707, bytes32(uint256(3)), "");
        vm.stopPrank();
        assertEq(payouts.currentCycle(), 202707);
        assertEq(payouts.root(), bytes32(uint256(3)));
    }

    function test_claim_beforeAnyRoot_invalidProof() public {
        usdc.mint(address(payouts), 100);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector);
        payouts.claim(alice, address(usdc), 100, new bytes32[](0));
    }

    // ─────────────────────────────── rule 2: claims ───────────────────────────────

    function test_claim_byAnyone_paysTheAccount() public {
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves);
        usdc.mint(address(payouts), 147e6);

        bytes32[] memory proof = _proof(leaves, 0);
        vm.expectEmit(true, true, true, true, address(payouts));
        emit IPartnerPayouts.Claimed(alice, address(usdc), 100e6, 100e6, 202704);
        vm.prank(stranger);
        payouts.claim(alice, address(usdc), 100e6, proof);

        assertEq(usdc.balanceOf(alice), 100e6);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(usdc.balanceOf(address(payouts)), 47e6);
        assertEq(payouts.claimed(alice, address(usdc)), 100e6);
    }

    function test_claim_twice_nothingToClaim() public {
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves);
        usdc.mint(address(payouts), 1000e6);

        payouts.claim(alice, address(usdc), 100e6, _proof(leaves, 0));
        vm.expectRevert(
            abi.encodeWithSelector(IPartnerPayouts.PartnerPayouts__NothingToClaim.selector, 100e6, 100e6)
        );
        payouts.claim(alice, address(usdc), 100e6, _proof(leaves, 0));
        assertEq(usdc.balanceOf(alice), 100e6);
    }

    function test_claim_cumulativeTopUp_paysOnlyTheDifference() public {
        Leaf[] memory first = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, first);
        usdc.mint(address(payouts), 147e6);
        payouts.claim(alice, address(usdc), 100e6, _proof(first, 0));

        // next month alice is owed 150 more: cumulative 250
        Leaf[] memory second = _leaves3(250e6, 40e6, 30e6);
        _setTree(202705, second);
        usdc.mint(address(payouts), 173e6); // tree total 320 − claimed 100 − balance 47
        vm.expectEmit(true, true, true, true, address(payouts));
        emit IPartnerPayouts.Claimed(alice, address(usdc), 150e6, 250e6, 202705);
        payouts.claim(alice, address(usdc), 250e6, _proof(second, 0));

        assertEq(usdc.balanceOf(alice), 250e6);
        assertEq(payouts.claimed(alice, address(usdc)), 250e6);
        // bob never claimed the first month: one claim takes everything
        payouts.claim(bob, address(usdc), 40e6, _proof(second, 1));
        payouts.claim(carol, address(usdc), 30e6, _proof(second, 2));
        assertEq(usdc.balanceOf(address(payouts)), 0);
    }

    function test_claim_lowerCumulativeThanClaimed_nothingToClaim() public {
        Leaf[] memory first = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, first);
        usdc.mint(address(payouts), 147e6);
        payouts.claim(alice, address(usdc), 100e6, _proof(first, 0));

        // a (wrong) later tree that owes alice less never takes anything back and never pays
        Leaf[] memory lower = _leaves3(60e6, 40e6, 7e6);
        _setTree(202705, lower);
        vm.expectRevert(abi.encodeWithSelector(IPartnerPayouts.PartnerPayouts__NothingToClaim.selector, 60e6, 100e6));
        payouts.claim(alice, address(usdc), 60e6, _proof(lower, 0));
        assertEq(payouts.claimed(alice, address(usdc)), 100e6);
    }

    function test_claim_zeroAmount_nothingToClaim() public {
        _setTree(202704, _leaves3(100e6, 40e6, 7e6));
        vm.expectRevert(abi.encodeWithSelector(IPartnerPayouts.PartnerPayouts__NothingToClaim.selector, 0, 0));
        payouts.claim(alice, address(usdc), 0, new bytes32[](0));
    }

    function test_claim_wrongProofs() public {
        MockERC20 usdt = new MockERC20("Tether", "USDT", 6);
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves);
        usdc.mint(address(payouts), 1000e6);
        usdt.mint(address(payouts), 1000e6);
        bytes32[] memory p = _proof(leaves, 0);

        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector); // more than owed
        payouts.claim(alice, address(usdc), 100e6 + 1, p);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector); // less than owed
        payouts.claim(alice, address(usdc), 100e6 - 1, p);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector); // someone else's account
        payouts.claim(stranger, address(usdc), 100e6, p);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector); // another token
        payouts.claim(alice, address(usdt), 100e6, p);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector); // bob's proof for alice
        payouts.claim(alice, address(usdc), 100e6, _proof(leaves, 1));
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector); // no proof
        payouts.claim(alice, address(usdc), 100e6, new bytes32[](0));

        bytes32[] memory tampered = _proof(leaves, 0);
        tampered[0] = bytes32(uint256(tampered[0]) ^ 1);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector);
        payouts.claim(alice, address(usdc), 100e6, tampered);

        assertEq(payouts.claimed(alice, address(usdc)), 0);
        payouts.claim(alice, address(usdc), 100e6, p); // the right one still works
    }

    function test_claim_proofForAnotherChain_invalid() public {
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves); // leaves hashed with this chain's id
        usdc.mint(address(payouts), 1000e6);
        bytes32[] memory p = _proof(leaves, 0);

        // (block.chainid is read once in setUp: via-IR may move a read of it past vm.chainId)
        vm.chainId(8453);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector);
        payouts.claim(alice, address(usdc), 100e6, p);
        vm.chainId(homeChain);
        payouts.claim(alice, address(usdc), 100e6, p);
    }

    function test_claim_proofForAnotherContract_invalid() public {
        // a second PartnerPayouts (e.g. a redeployment, claimed = 0 there) given the first one's root
        PartnerPayouts other = new PartnerPayouts(dao);
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves);
        bytes32 firstRoot = payouts.root();
        vm.prank(dao);
        other.setRoot(202704, firstRoot, "");
        usdc.mint(address(other), 1000e6);

        bytes32[] memory p = _proof(leaves, 0);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector);
        other.claim(alice, address(usdc), 100e6, p);
    }

    function test_claim_underfunded_revertsCleanly_thenWorks() public {
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves);
        usdc.mint(address(payouts), 60e6);

        vm.expectRevert(
            abi.encodeWithSelector(
                IPartnerPayouts.PartnerPayouts__InsufficientBalance.selector, address(usdc), 100e6, 60e6
            )
        );
        payouts.claim(alice, address(usdc), 100e6, _proof(leaves, 0));
        assertEq(payouts.claimed(alice, address(usdc)), 0);
        assertEq(usdc.balanceOf(address(payouts)), 60e6);

        // others are still paid from what is there; alice's claim works once the funding lands
        payouts.claim(bob, address(usdc), 40e6, _proof(leaves, 1));
        usdc.mint(address(payouts), 87e6);
        payouts.claim(alice, address(usdc), 100e6, _proof(leaves, 0));
        assertEq(usdc.balanceOf(alice), 100e6);
    }

    // ─────────────────────────────── rule 3: latest root only ───────────────────────────────

    function test_claim_oldProof_onlyIfAlsoInNewTree() public {
        Leaf[] memory first = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, first);
        usdc.mint(address(payouts), 1000e6);

        // the new tree owes alice more (her old leaf is gone) and bob the same (his leaf is unchanged)
        Leaf[] memory second = _leaves3(250e6, 40e6, 7e6);
        _setTree(202705, second);

        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector);
        payouts.claim(alice, address(usdc), 100e6, _proof(first, 0));
        // bob's old proof: his leaf is in the new tree, but the siblings changed, so the old path doesn't reach the
        // new root; he claims with the new tree's proof
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__InvalidProof.selector);
        payouts.claim(bob, address(usdc), 40e6, _proof(first, 1));
        payouts.claim(bob, address(usdc), 40e6, _proof(second, 1));
        payouts.claim(alice, address(usdc), 250e6, _proof(second, 0));
    }

    function test_claim_oldProof_worksWhenTreeUnchanged() public {
        // a later cycle with nothing new on this chain may still set a root; the same leaves give the same root, so
        // proofs from the earlier tree file keep working
        Leaf[] memory leaves = _leaves3(100e6, 40e6, 7e6);
        _setTree(202704, leaves);
        bytes32[] memory carolsOldProof = _proof(leaves, 2);
        _setTree(202705, leaves);
        usdc.mint(address(payouts), 1000e6);

        payouts.claim(carol, address(usdc), 7e6, carolsOldProof);
        assertEq(usdc.balanceOf(carol), 7e6);
    }

    // ─────────────────────────────── rule 5: owner ───────────────────────────────

    function test_withdraw_onlyOwner() public {
        usdc.mint(address(payouts), 100e6);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        payouts.withdraw(address(usdc), stranger, 100e6);
    }

    function test_withdraw_paysAndEmits() public {
        usdc.mint(address(payouts), 100e6);
        vm.expectEmit(true, true, false, true, address(payouts));
        emit IPartnerPayouts.Withdrawn(address(usdc), carol, 30e6);
        vm.prank(dao);
        payouts.withdraw(address(usdc), carol, 30e6);
        assertEq(usdc.balanceOf(carol), 30e6);
        assertEq(usdc.balanceOf(address(payouts)), 70e6);
    }

    function test_withdraw_refusesZeroAddressAndTooMuch() public {
        usdc.mint(address(payouts), 100e6);
        vm.startPrank(dao);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__ZeroAddress.selector);
        payouts.withdraw(address(usdc), address(0), 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                IPartnerPayouts.PartnerPayouts__InsufficientBalance.selector, address(usdc), 101e6, 100e6
            )
        );
        payouts.withdraw(address(usdc), dao, 101e6);
        vm.stopPrank();
    }

    function test_renounceOwnership_alwaysReverts() public {
        vm.prank(dao);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__RenounceDisabled.selector);
        payouts.renounceOwnership();
        vm.prank(stranger);
        vm.expectRevert(IPartnerPayouts.PartnerPayouts__RenounceDisabled.selector);
        payouts.renounceOwnership();
        assertEq(payouts.owner(), dao);
    }

    function test_transferOwnership_refusesZero_andMoves() public {
        vm.startPrank(dao);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        payouts.transferOwnership(address(0));

        address newDao = makeAddr("newDao");
        payouts.transferOwnership(newDao);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, dao));
        payouts.setRoot(202704, bytes32(uint256(1)), "");
        vm.stopPrank();

        vm.prank(newDao);
        payouts.setRoot(202704, bytes32(uint256(1)), "");
    }

    function test_refusesEth() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool ok,) = address(payouts).call{value: 1 ether}("");
        assertFalse(ok);
        vm.prank(stranger);
        (ok,) = address(payouts).call{value: 1 ether}(hex"12345678");
        assertFalse(ok);
        assertEq(address(payouts).balance, 0);
    }

    // ─────────────────────────────── rule 6: tokens ───────────────────────────────

    function test_noBoolToken_claimAndWithdraw() public {
        NoBoolToken usdt = new NoBoolToken();
        Leaf[] memory leaves = new Leaf[](2);
        leaves[0] = Leaf(alice, address(usdt), 25e6);
        leaves[1] = Leaf(bob, address(usdt), 5e6);
        _setTree(202704, leaves);
        usdt.mint(address(payouts), 40e6);

        payouts.claim(alice, address(usdt), 25e6, _proof(leaves, 0));
        assertEq(usdt.balanceOf(alice), 25e6);
        vm.prank(dao);
        payouts.withdraw(address(usdt), dao, 15e6);
        assertEq(usdt.balanceOf(dao), 15e6);
        assertEq(usdt.balanceOf(address(payouts)), 0);
    }

    function test_reentrantToken_cannotClaimTwice() public {
        ReentrantToken evil = new ReentrantToken();
        Leaf[] memory leaves = new Leaf[](2);
        leaves[0] = Leaf(alice, address(evil), 25e6);
        leaves[1] = Leaf(bob, address(evil), 5e6);
        _setTree(202704, leaves);
        evil.mint(address(payouts), 100e6);

        bytes32[] memory p = _proof(leaves, 0);
        bytes memory call = abi.encodeCall(PartnerPayouts.claim, (alice, address(evil), 25e6, p));
        evil.arm(payouts, call);
        payouts.claim(alice, address(evil), 25e6, p);

        assertTrue(evil.innerTried());
        assertFalse(evil.innerSucceeded());
        assertEq(evil.balanceOf(alice), 25e6);
        assertEq(evil.balanceOf(address(payouts)), 75e6);
    }

    // ─────────────────────────────── rule 4: never more than funded ───────────────────────────────

    address[4] fuzzAccounts;
    address[2] fuzzTokens;
    uint256[8] treeAmounts; // index = account * 2 + token
    mapping(address token => uint256) received;
    mapping(address token => uint256) paidOut; // claims and withdrawals
    mapping(address token => uint256) withdrawn;

    /**
     * Random sequences of setRoot (any amounts, even lower than before), funding, claims (sometimes with a wrong
     * amount) and withdrawals. After every step, per token: paid out ≤ received and balance = received − paid out;
     * per account: what it holds = claimed (only claims pay it), and claimed never decreased.
     */
    function testFuzz_neverMoreThanFunded(uint256[20] memory steps) public {
        fuzzAccounts = [alice, bob, carol, stranger];
        NoBoolToken usdt = new NoBoolToken();
        fuzzTokens = [address(usdc), address(usdt)];
        address sink = makeAddr("sink");
        uint256 cycle = 202700;

        for (uint256 s; s < steps.length; ++s) {
            uint256 r = steps[s];
            uint256 op = r % 4;
            r /= 4;
            uint256 a = r % 4;
            uint256 t = (r >> 4) % 2;
            address token = fuzzTokens[t];
            uint256[8] memory before = _claimedNow();

            if (op == 0) {
                // a new root with random amounts, sometimes lower than what was claimed
                for (uint256 i; i < 8; ++i) treeAmounts[i] = uint256(keccak256(abi.encode(r, i))) % 1000e6;
                _setTree(++cycle, _fuzzLeaves());
            } else if (op == 1) {
                uint256 amount = (r >> 8) % 2000e6;
                _mint(token, address(payouts), amount);
                received[token] += amount;
            } else if (op == 2) {
                uint256 owed = treeAmounts[a * 2 + t];
                bool wrong = (r >> 8) % 5 == 0;
                uint256 asked = wrong ? owed + 1 : owed;
                uint256 balBefore = _balance(token, address(payouts));
                uint256 already = payouts.claimed(fuzzAccounts[a], token);
                try payouts.claim(fuzzAccounts[a], token, asked, _proof(_fuzzLeaves(), a * 2 + t)) {
                    assertFalse(wrong, "a wrong amount was paid");
                    assertGt(asked, already, "paid with nothing owed");
                    uint256 paid = balBefore - _balance(token, address(payouts));
                    assertEq(paid, asked - already, "paid other than the difference");
                    paidOut[token] += paid;
                } catch {}
            } else {
                uint256 amount = (r >> 8) % 1500e6;
                vm.prank(dao);
                try payouts.withdraw(token, sink, amount) {
                    paidOut[token] += amount;
                    withdrawn[token] += amount;
                } catch {}
            }

            for (uint256 j; j < 2; ++j) {
                address tk = fuzzTokens[j];
                assertLe(paidOut[tk], received[tk], "paid out more than received");
                assertEq(_balance(tk, address(payouts)), received[tk] - paidOut[tk], "balance drifted");
                uint256 claimedSum;
                for (uint256 i; i < 4; ++i) {
                    uint256 c = payouts.claimed(fuzzAccounts[i], tk);
                    assertEq(_balance(tk, fuzzAccounts[i]), c, "account holds other than claimed");
                    assertGe(c, before[i * 2 + j], "claimed decreased");
                    claimedSum += c;
                }
                assertEq(claimedSum + withdrawn[tk], paidOut[tk]);
            }
        }
    }

    function _fuzzLeaves() internal view returns (Leaf[] memory leaves) {
        leaves = new Leaf[](8);
        for (uint256 i; i < 8; ++i) leaves[i] = Leaf(fuzzAccounts[i / 2], fuzzTokens[i % 2], treeAmounts[i]);
    }

    function _claimedNow() internal view returns (uint256[8] memory c) {
        for (uint256 i; i < 8; ++i) c[i] = payouts.claimed(fuzzAccounts[i / 2], fuzzTokens[i % 2]);
    }

    function _mint(address token, address to, uint256 amount) internal {
        if (token == address(usdc)) usdc.mint(to, amount);
        else NoBoolToken(token).mint(to, amount);
    }

    function _balance(address token, address who) internal view returns (uint256) {
        return token == address(usdc) ? usdc.balanceOf(who) : NoBoolToken(token).balanceOf(who);
    }

    // ─────────────────────────────── Merkle helpers ───────────────────────────────

    function _leaves3(uint256 a, uint256 b, uint256 c) internal view returns (Leaf[] memory leaves) {
        leaves = new Leaf[](3);
        leaves[0] = Leaf(alice, address(usdc), a);
        leaves[1] = Leaf(bob, address(usdc), b);
        leaves[2] = Leaf(carol, address(usdc), c);
    }

    /// The §6.2 leaf for this test's PartnerPayouts on this chain.
    function _leafHash(Leaf memory l) internal view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(payouts), l.account, l.token, l.amount))));
    }

    function _setTree(uint256 cycle, Leaf[] memory leaves) internal {
        vm.prank(dao);
        payouts.setRoot(cycle, _root(leaves), "");
    }

    /// Level 0 padded to a power of two with filler hashes that are no one's leaf.
    function _level0(Leaf[] memory leaves) internal view returns (bytes32[] memory level) {
        uint256 n = 1;
        while (n < leaves.length) n *= 2;
        if (n < 2) n = 2;
        level = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            level[i] = i < leaves.length ? _leafHash(leaves[i]) : keccak256(abi.encode("filler", i));
        }
    }

    function _root(Leaf[] memory leaves) internal view returns (bytes32) {
        bytes32[] memory level = _level0(leaves);
        while (level.length > 1) level = _up(level);
        return level[0];
    }

    function _proof(Leaf[] memory leaves, uint256 index) internal view returns (bytes32[] memory proof) {
        bytes32[] memory level = _level0(leaves);
        uint256 depth;
        for (uint256 n = level.length; n > 1; n /= 2) ++depth;
        proof = new bytes32[](depth);
        for (uint256 d; d < depth; ++d) {
            proof[d] = level[index ^ 1];
            level = _up(level);
            index /= 2;
        }
    }

    function _up(bytes32[] memory level) internal pure returns (bytes32[] memory next) {
        next = new bytes32[](level.length / 2);
        for (uint256 i; i < next.length; ++i) {
            (bytes32 x, bytes32 y) = (level[2 * i], level[2 * i + 1]);
            next[i] = x < y ? keccak256(abi.encode(x, y)) : keccak256(abi.encode(y, x));
        }
    }
}
