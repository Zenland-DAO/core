// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {EscrowFactoryV2} from "../../contracts/core/EscrowFactoryV2.sol";
import {FeeManager} from "../../contracts/core/FeeManager.sol";
import {EscrowImplementationV2} from "../../contracts/escrow/EscrowImplementationV2.sol";
import {Erc6492Deployer} from "../../contracts/utils/Erc6492Deployer.sol";
import {EscrowTypesV2} from "../../contracts/libraries/EscrowTypesV2.sol";
import {EscrowTypes} from "../../contracts/libraries/EscrowTypes.sol";
import {EscrowEventsV2} from "../../contracts/libraries/EscrowEventsV2.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/**
 * @title TermsTextV2Test
 * @notice D21 (docs/v2-spec.md §3.6, §4.1; owner's W25): a market listing emits the terms text its termsHash commits
 *         to, so a market buyer (offers) or seller (open orders) can read what was agreed without a database (Z2).
 *         - publishOffer emits OfferTermsText(offerHash, text) right after OfferPublished, only for a non-empty text;
 *         - createOrder emits OrderTermsText(escrow, buyer, salt, agentAssignmentFeeBps, text) right after
 *           EscrowCreatedV2 for every open-market order, empty text too, and for a private order only when its text
 *           isn't empty (the buyer's locked text, whose key travels only in the buyer's link: spec D24); salt and fee
 *           bps are what the terms document needs beyond EscrowCreatedV2;
 *         - at most MAX_TERMS_TEXT_LENGTH = 10,000 UTF-8 bytes (bytes, not characters);
 *         - never stored, and not checked against termsHash on-chain (readers rebuild the D16 document and drop a
 *           text that doesn't match, so a stranger's republish with another text changes nothing).
 */
contract TermsTextV2Test is Test {
    /// OpenZeppelin ReentrancyGuardUpgradeable's ERC-7201 slot: the only slot publishOffer may write.
    bytes32 constant REENTRANCY_SLOT = 0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00;

    MockERC20 usdc;
    FeeManager feeManager;
    EscrowFactoryV2 factory;

    address dao = makeAddr("dao");
    address treasury = makeAddr("treasury");
    uint256 sellerKey = 0xA11CE;
    address seller;
    address buyer = makeAddr("buyer");
    address stranger = makeAddr("stranger");

    uint256 constant AMOUNT = 1_000e6;
    uint256 constant TOTAL = AMOUNT + 10e6; // + 1 % protocol fee, no agent fees
    uint256 constant MAX = 10_000;

    function setUp() public {
        seller = vm.addr(sellerKey);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        feeManager = new FeeManager(dao, treasury);
        vm.prank(dao);
        feeManager.addWhitelistedToken(address(usdc), 1e6, 100, 0.5e6, 50e6);
        Erc6492Deployer sigDeployer = new Erc6492Deployer();
        EscrowImplementationV2 escrowV2 = new EscrowImplementationV2();
        EscrowFactoryV2 impl = new EscrowFactoryV2(address(sigDeployer));
        bytes memory init =
            abi.encodeCall(EscrowFactoryV2.initializeFresh, (address(feeManager), dao, address(escrowV2), 7 days));
        factory = EscrowFactoryV2(address(new ERC1967Proxy(address(impl), init)));
    }

    function _offer() internal view returns (EscrowTypesV2.Offer memory o) {
        o.seller = seller;
        o.token = address(usdc);
        o.amount = AMOUNT;
        o.buyerProtectionTime = 3 days;
        o.termsHash = keccak256("terms document");
        o.title = "Logo and brand kit";
        o.salt = keccak256("offer");
        o.validUntil = block.timestamp + 7 days;
        o.version = 2;
        o.openMarket = true;
    }

    function _order(bool openMarket) internal view returns (EscrowTypesV2.OrderParams memory p) {
        p.salt = keccak256("order");
        p.token = address(usdc);
        p.amount = AMOUNT;
        p.buyerProtectionTime = 3 days;
        p.termsHash = keccak256("order terms document");
        p.title = "Translate 20 pages";
        p.version = 2;
        p.openMarket = openMarket;
    }

    function _sign(EscrowTypesV2.Offer memory o) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sellerKey, factory.hashOffer(o));
        return abi.encodePacked(r, s, v);
    }

    function _fundBuyer() internal {
        usdc.mint(buyer, TOTAL);
        vm.prank(buyer);
        usdc.approve(address(factory), TOTAL);
    }

    /// `n` bytes of text: ASCII "a" or, with `cyrillic`, n/2 two-byte "д".
    function _text(uint256 n, bool cyrillic) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; i++) {
            b[i] = cyrillic ? (i % 2 == 0 ? bytes1(0xd0) : bytes1(0xb4)) : bytes1("a");
        }
        return string(b);
    }

    // ───────────── offers ─────────────

    function test_publishOffer_emitsTextAfterOfferPublished() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _sign(o);
        bytes32 h = factory.hashOffer(o);
        string memory text = "## Deliverables\nLogo in SVG and PNG, 3 rounds of changes.";

        vm.recordLogs();
        vm.prank(stranger); // anyone may publish a signed offer, text included
        factory.publishOffer(o, sig, text);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertEq(logs.length, 2);
        assertEq(logs[0].topics[0], EscrowEventsV2.OfferPublished.selector);
        assertEq(logs[1].topics[0], EscrowFactoryV2.OfferTermsText.selector);
        assertEq(logs[1].topics[1], h);
        assertEq(abi.decode(logs[1].data, (string)), text);
    }

    function test_publishOffer_emptyTextEmitsNoTextEvent() public {
        EscrowTypesV2.Offer memory o = _offer();
        vm.recordLogs();
        factory.publishOffer(o, _sign(o), "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], EscrowEventsV2.OfferPublished.selector);
    }

    function test_publishOffer_textCappedInBytes() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _sign(o);
        factory.publishOffer(o, sig, _text(MAX, false));
        factory.publishOffer(o, sig, _text(MAX, true)); // 5,000 Cyrillic letters = 10,000 bytes

        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__TermsTextTooLong.selector, MAX + 1));
        factory.publishOffer(o, sig, _text(MAX + 1, false));
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__TermsTextTooLong.selector, MAX + 2));
        factory.publishOffer(o, sig, _text(MAX + 2, true)); // 5,001 Cyrillic letters
        assertEq(factory.MAX_TERMS_TEXT_LENGTH(), MAX);
    }

    /// The text is emitted, never stored: publishing a signed offer writes nothing but the reentrancy lock.
    function test_publishOffer_textNeverStored() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _sign(o);
        vm.record();
        factory.publishOffer(o, sig, _text(MAX, false));
        (, bytes32[] memory writes) = vm.accesses(address(factory));
        for (uint256 i; i < writes.length; i++) {
            assertEq(writes[i], REENTRANCY_SLOT, "publishOffer wrote a storage slot");
        }
    }

    /// Not checked against termsHash on-chain: a stranger can republish with another text. Readers keep only a text
    /// that rebuilds termsHash (D16), and the buyer still pays exactly the signed offer.
    function test_publishOffer_wrongTextChangesNothingOnChain() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _sign(o);
        factory.publishOffer(o, sig, "the real text");
        vm.prank(stranger);
        factory.publishOffer(o, sig, "a different text");

        _fundBuyer();
        vm.prank(buyer);
        address escrow = factory.acceptOffer(o, sig);
        assertEq(EscrowImplementationV2(escrow).termsHash(), o.termsHash);
        assertEq(usdc.balanceOf(escrow), AMOUNT);
    }

    /// Gas is sponsored for everyone (W23); the cap keeps the worst listing bounded.
    function test_publishOffer_fullTextGas() public {
        EscrowTypesV2.Offer memory o = _offer();
        bytes memory sig = _sign(o);
        string memory text = _text(MAX, false);
        uint256 g = gasleft();
        factory.publishOffer(o, sig, text);
        uint256 used = g - gasleft();
        emit log_named_uint("publishOffer gas with 10,000-byte text (execution only)", used);
        assertLt(used, 250_000);
    }

    // ───────────── orders ─────────────

    function test_createOrder_openMarketEmitsTextAfterEscrowCreated() public {
        EscrowTypesV2.OrderParams memory p = _order(true);
        string memory text = unicode"Перевод 20 страниц, срок 5 дней.";
        _fundBuyer();
        vm.recordLogs();
        vm.prank(buyer);
        address escrow = factory.createOrder(p, text);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        Vm.Log memory last = logs[logs.length - 1];
        assertEq(last.topics[0], EscrowFactoryV2.OrderTermsText.selector);
        assertEq(last.topics[1], bytes32(uint256(uint160(escrow))));
        assertEq(last.topics[2], bytes32(uint256(uint160(buyer))));
        // what the terms document needs and EscrowCreatedV2 lacks: the user salt and the assignment fee in bps
        (bytes32 salt, uint256 feeBps, string memory gotText) = abi.decode(last.data, (bytes32, uint256, string));
        assertEq(gotText, text);
        assertEq(salt, p.salt);
        assertEq(feeBps, p.agentAssignmentFeeBps);
        assertEq(logs[logs.length - 2].topics[0], EscrowEventsV2.EscrowCreatedV2.selector);
    }

    /// Every open-market order emits it, empty text too: the salt and fee bps it carries make "" checkable as well.
    function test_createOrder_openMarketAlwaysEmits_privateNever() public {
        _fundBuyer();
        vm.recordLogs();
        vm.prank(buyer);
        factory.createOrder(_order(true), "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory last = logs[logs.length - 1];
        assertEq(last.topics[0], EscrowFactoryV2.OrderTermsText.selector);
        (,, string memory text) = abi.decode(last.data, (bytes32, uint256, string));
        assertEq(bytes(text).length, 0);

        _fundBuyer();
        EscrowTypesV2.OrderParams memory p = _order(false);
        p.salt = keccak256("private");
        vm.recordLogs();
        vm.prank(buyer);
        factory.createOrder(p, "");
        logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            assertTrue(logs[i].topics[0] != EscrowFactoryV2.OrderTermsText.selector);
        }
    }

    /// A private order may carry its (locked) text: emitted right after EscrowCreatedV2 like a listing's, sent by the
    /// buyer with their own payment. Money and state are exactly as without a text.
    function test_createOrder_privateOrderEmitsText() public {
        string memory locked = "zl1.q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQ";
        _fundBuyer();
        vm.recordLogs();
        vm.prank(buyer);
        address escrow = factory.createOrder(_order(false), locked);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        Vm.Log memory last = logs[logs.length - 1];
        assertEq(last.topics[0], EscrowFactoryV2.OrderTermsText.selector);
        assertEq(last.topics[1], bytes32(uint256(uint160(escrow))));
        assertEq(last.topics[2], bytes32(uint256(uint160(buyer))));
        (bytes32 salt, uint256 feeBps, string memory gotText) = abi.decode(last.data, (bytes32, uint256, string));
        assertEq(gotText, locked);
        assertEq(salt, _order(false).salt);
        assertEq(feeBps, 0);
        assertEq(logs[logs.length - 2].topics[0], EscrowEventsV2.EscrowCreatedV2.selector);

        assertEq(uint8(EscrowImplementationV2(escrow).state()), uint8(EscrowTypesV2.EscrowState.OPEN));
        assertEq(usdc.balanceOf(escrow), TOTAL);
        assertEq(usdc.balanceOf(buyer), 0);
        assertEq(EscrowImplementationV2(escrow).termsHash(), _order(false).termsHash);
    }

    /// A named seller's private order with a text: PENDING as before, the text emitted once.
    function test_createOrder_namedSellerPrivateOrderEmitsTextOnce() public {
        EscrowTypesV2.OrderParams memory p = _order(false);
        p.seller = seller;
        _fundBuyer();
        vm.recordLogs();
        vm.prank(buyer);
        address escrow = factory.createOrder(p, "zl1.locked");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 texts;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == EscrowFactoryV2.OrderTermsText.selector) texts++;
        }
        assertEq(texts, 1);
        assertEq(uint8(EscrowImplementationV2(escrow).state()), uint8(EscrowTypesV2.EscrowState.PENDING));
        assertEq(usdc.balanceOf(escrow), TOTAL);
    }

    /// The 10,000-byte cap is the same for a private order's text.
    function test_createOrder_privateTextCappedInBytes() public {
        _fundBuyer();
        vm.startPrank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__TermsTextTooLong.selector, MAX + 1));
        factory.createOrder(_order(false), _text(MAX + 1, false));
        factory.createOrder(_order(false), _text(MAX, true));
        vm.stopPrank();
    }

    function test_createOrder_textCappedInBytes() public {
        _fundBuyer();
        vm.startPrank(buyer);
        vm.expectRevert(abi.encodeWithSelector(EscrowFactoryV2.Factory__TermsTextTooLong.selector, MAX + 1));
        factory.createOrder(_order(true), _text(MAX + 1, false));
        factory.createOrder(_order(true), _text(MAX, true));
        vm.stopPrank();
    }

    function test_createOrderWithPermit_carriesText() public {
        _fundBuyer(); // allowance set, so the (empty) permit is skipped as in v1
        EscrowTypes.PermitParams memory permit;
        vm.recordLogs();
        vm.prank(buyer);
        address escrow = factory.createOrderWithPermit(_order(true), "listed text", permit);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        Vm.Log memory last = logs[logs.length - 1];
        assertEq(last.topics[0], EscrowFactoryV2.OrderTermsText.selector);
        assertEq(last.topics[1], bytes32(uint256(uint160(escrow))));

        _fundBuyer();
        EscrowTypesV2.OrderParams memory p = _order(false);
        p.salt = keccak256("private");
        vm.recordLogs();
        vm.prank(buyer);
        escrow = factory.createOrderWithPermit(p, "zl1.private", permit);
        logs = vm.getRecordedLogs();
        last = logs[logs.length - 1];
        assertEq(last.topics[0], EscrowFactoryV2.OrderTermsText.selector);
        assertEq(last.topics[1], bytes32(uint256(uint160(escrow))));
        (,, string memory text) = abi.decode(last.data, (bytes32, uint256, string));
        assertEq(text, "zl1.private");
    }
}
