// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

import {IEscrowV2} from "../interfaces/IEscrowV2.sol";
import {IFeeManager} from "../interfaces/IFeeManager.sol";
import {EscrowTypes} from "../libraries/EscrowTypes.sol";
import {EscrowTypesV2} from "../libraries/EscrowTypesV2.sol";
import {EscrowErrors} from "../libraries/EscrowErrors.sol";
import {EscrowErrorsV2} from "../libraries/EscrowErrorsV2.sol";
import {EscrowEvents} from "../libraries/EscrowEvents.sol";
import {EscrowEventsV2} from "../libraries/EscrowEventsV2.sol";
import {Erc6492Deployer} from "../utils/Erc6492Deployer.sol";

/**
 * @title EscrowFactoryV2
 * @author Zenland
 * @notice Creates and funds Zenland v2 escrows: seller offers (signed off-chain or approved on-chain) and buyer
 *         orders (to a named seller, or open to any seller). Every chain gets its own proxy, set up by
 *         initializeFresh; nothing is migrated from the v1 factory. Full specification: docs/v2-spec.md.
 *
 * Rules a future edit must keep (each has a test in test/solidity/EscrowFactoryV2.t.sol or test/typescript/v2):
 * - Storage: slots 0–8 keep the v1 factory's positions and types (2 and 3 are unused placeholders), so a proxy made
 *   with the v1 layout can still be upgraded to this code; nothing is added after them. New state lives only in
 *   the ERC-7201 struct at FACTORY_V2_STORAGE_SLOT. Never inherit a contract that declares plain state variables
 *   (OpenZeppelin's non-upgradeable EIP712 does). Parent order stays as in v1.
 * - Selectors: every external function selector is frozen in docs/v2-spec/selectors.json; wallets and integrations
 *   rely on them.
 * - No calls to user-supplied addresses: this contract never `call`s an address taken from user input except the
 *   token (transferFrom) and the clones it just made, because buyers' token allowances point at it. The wallet
 *   deploy an ERC-6492 signature asks for goes through SIG_DEPLOYER, which holds nothing.
 * - Exact payment: a pay call pulls from msg.sender exactly amount + protocol fee + assignment fee, nothing else.
 * - One offer, one escrow: the address comes from (seller, salt), so a second accept reverts in CREATE2.
 * - A version number, once registered, names the same implementation forever. Only escrows that report
 *   escrowApiVersion() == 2 can be registered.
 */
contract EscrowFactoryV2 is Initializable, UUPSUpgradeable, OwnableUpgradeable, ReentrancyGuardUpgradeable {
    using SafeERC20 for IERC20;
    using Clones for address;

    // ─────────────────────────────── constants (no storage) ───────────────────────────────

    uint256 public constant MIN_BUYER_PROTECTION_TIME = 1 days;
    /// @notice Longest buyer protection time. In an order the buyer sets it, and the seller can't claim before it
    ///         ends, so it is bounded.
    uint256 internal constant MAX_BUYER_PROTECTION_TIME = 365 days;
    uint256 public constant DEFAULT_AGENT_RESPONSE_TIME = 7 days;
    uint256 public constant MIN_AGENT_RESPONSE_TIME = 1 days;
    uint256 public constant MAX_AGENT_RESPONSE_TIME = 30 days;
    uint256 public constant MAX_AGENT_FEE_BPS = 1000;
    uint256 public constant MAX_TITLE_LENGTH = 120;
    /// @notice Longest offer signature accepted. OfferPublished carries the signature into every reader's event sync,
    ///         so it is bounded; a passkey smart-wallet signature wrapped in ERC-6492 is 1.6–2.4 KB.
    uint256 public constant MAX_SIGNATURE_LENGTH = 8192;
    /// @notice Bounds on the time a named order's seller has to accept. 0 would mean "never", so a silent seller
    ///         would freeze the buyer's money for good. Internal, like MAX_BUYER_PROTECTION_TIME, to keep the
    ///         contract small.
    uint256 internal constant MIN_SELLER_ACCEPT_TIME = 1 hours;
    uint256 internal constant MAX_SELLER_ACCEPT_TIME = 30 days;
    /// @notice Longest terms text a listing may emit, in UTF-8 bytes (≈ 10,000 Latin or 5,000 Cyrillic characters).
    ///         Listings are often gas-sponsored and every reader's event sync downloads the text, so it is bounded.
    uint256 public constant MAX_TERMS_TEXT_LENGTH = 10_000;

    // Errors and events only the factory uses, declared here so they stay out of escrow v2's build.
    error Factory__SigDeployerIsParty();
    error Factory__SignatureTooLong(uint256 length);
    error Factory__SellerAcceptTimeOutOfRange(uint256 acceptTime);
    error Factory__ProtectionTimeTooLong(uint256 protectionTime, uint256 max);
    error Factory__RenounceDisabled();
    error Factory__TermsTextTooLong(uint256 length);
    error Factory__PrivateOfferNotFromSeller(); // only the seller may publish a private offer

    /// @notice The terms text of a published offer, only when not empty (OfferPublished already carries every
    ///         other field, so an empty text is checkable without it). Not checked on-chain: the offer's termsHash commits to
    ///         it, so a reader keeps only a text that rebuilds that termsHash. Anyone may publish, so expect wrong copies.
    event OfferTermsText(bytes32 indexed offerHash, string termsText);
    /// @notice Every open-market order's terms text (empty too), and a private order's when not empty, right after its
    ///         EscrowCreatedV2. Same rule as above. EscrowCreatedV2 has every other field of the terms document; salt
    ///         and fee bps are only here, so without this event not even an empty text could be checked. A private
    ///         order's text is normally locked (encrypted, the key only in the buyer's link): the contract can't tell.
    event OrderTermsText(
        address indexed escrow, address indexed buyer, bytes32 salt, uint256 agentAssignmentFeeBps, string termsText
    );
    /// @notice Escrow v2 is registered under this version number on every chain.
    uint256 public constant V2_VERSION = 2;

    bytes32 public constant ROLE_OFFER = keccak256("zenland.v2.offer");
    bytes32 public constant ROLE_ORDER = keccak256("zenland.v2.order");

    bytes32 public constant OFFER_TYPEHASH = keccak256(
        "Offer(address seller,address buyer,address token,uint256 amount,address agent,uint256 agentAssignmentFeeBps,"
        "uint256 agentDisputeFeeBps,uint256 buyerProtectionTime,bytes32 termsHash,string title,bytes32 salt,"
        "uint256 validUntil,uint256 version,bool openMarket)"
    );
    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Zenland");
    bytes32 private constant VERSION_HASH = keccak256("2");

    /// @dev ERC-6492 magic suffix: the last 32 bytes of a "wallet not deployed yet" signature.
    bytes32 private constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;

    /// @dev keccak256(abi.encode(uint256(keccak256("zenland.storage.EscrowFactoryV2")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 public constant FACTORY_V2_STORAGE_SLOT =
        0x881fe7a388264216ef202e24b4866c0cc8f70c5866298c39402cf3135ee12400;

    /// @notice The stateless helper that makes ERC-6492 wallet-deploy calls, so this contract never calls a
    ///         user-supplied address itself. Same CREATE2 address on every chain; an
    ///         immutable of this implementation (the implementation's own address may differ per chain).
    address public immutable SIG_DEPLOYER;

    // ─────────────────────────────── slots 0–8: v1's positions, never reorder ───────────────────────────────

    mapping(uint256 => address) public escrowImplementations; // slot 0
    uint256 public latestVersion;                              // slot 1
    /// @dev Slots 2 and 3 were the v1 factory's defaultVersion and agentRegistry (its createEscrow path, not in v2).
    ///      Never read or written; they only hold the positions so a proxy made with the v1 layout stays upgradeable.
    uint256 private __unusedSlot2;                             // slot 2
    address private __unusedSlot3;                             // slot 3
    address public feeManager;                                 // slot 4
    mapping(address => bool) public isEscrow;                  // slot 5 (every escrow made by this factory)
    uint256 public agentResponseTime;                          // slot 6
    uint256 public sellerAcceptTime;                           // slot 7
    mapping(uint256 => string) private _implementationSemver;  // slot 8

    // ─────────────────────────────── v2 storage: ERC-7201 namespace ───────────────────────────────

    /// @custom:storage-location erc7201:zenland.storage.EscrowFactoryV2
    struct FactoryV2Storage {
        mapping(address seller => mapping(bytes32 offerHash => EscrowTypesV2.OfferStatus)) offerStatus;
    }

    function _v2() private pure returns (FactoryV2Storage storage $) {
        assembly {
            $.slot := FACTORY_V2_STORAGE_SLOT
        }
    }

    /// @custom:oz-upgrades-unsafe-allow constructor state-variable-immutable
    constructor(address sigDeployer) {
        if (sigDeployer.code.length == 0) revert EscrowErrorsV2.Factory__SigDeployerHasNoCode();
        SIG_DEPLOYER = sigDeployer;
        _disableInitializers();
    }

    // ─────────────────────────────── initialiser ───────────────────────────────

    /// @notice Every chain: new ERC1967Proxy(impl, initializeFresh(...)) in one transaction.
    ///         reinitializer(2) and the owner check: it runs once, and never on a proxy that already has an owner.
    function initializeFresh(address feeManager_, address owner_, address escrowV2, uint256 sellerAcceptTime_)
        external
        reinitializer(2)
    {
        if (owner() != address(0)) revert EscrowErrorsV2.Factory__AlreadyInitialised();
        if (feeManager_ == address(0)) revert EscrowErrors.Factory__FeeManagerIsZeroAddress();
        if (owner_ == address(0)) revert EscrowErrorsV2.Factory__OwnerIsZeroAddress();
        __Ownable_init(owner_);
        __UUPSUpgradeable_init();
        __ReentrancyGuard_init();
        feeManager = feeManager_;
        agentResponseTime = DEFAULT_AGENT_RESPONSE_TIME;
        _checkSellerAcceptTime(sellerAcceptTime_);
        sellerAcceptTime = sellerAcceptTime_;
        _registerImplementation(V2_VERSION, escrowV2);
    }

    // ─────────────────────────────── addresses ───────────────────────────────

    /// @notice finalSalt for v2: keccak256(abi.encode(role, userSalt, creator)) (96-byte preimage; v1's is 52 bytes).
    function finalSaltFor(bytes32 role, bytes32 userSalt, address creator) public pure returns (bytes32) {
        if (role != ROLE_OFFER && role != ROLE_ORDER) revert EscrowErrorsV2.Factory__UnknownRole(role);
        return keccak256(abi.encode(role, userSalt, creator));
    }

    /// @notice The escrow address for (role, salt, creator, version), the same on every chain with the same version.
    function predictEscrow(bytes32 role, bytes32 userSalt, address creator, uint256 version)
        public
        view
        returns (address)
    {
        address impl = escrowImplementations[version];
        if (impl == address(0)) revert EscrowErrors.Factory__VersionNotRegistered(version);
        return impl.predictDeterministicAddress(finalSaltFor(role, userSalt, creator), address(this));
    }

    // ─────────────────────────────── offers: EIP-712 ───────────────────────────────

    /// @notice ERC-5267. Computed by hand: inheriting OpenZeppelin's EIP712 would add storage.
    function eip712Domain()
        external
        view
        returns (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        )
    {
        return (hex"0f", "Zenland", "2", block.chainid, address(this), bytes32(0), new uint256[](0));
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice The full EIP-712 digest. It pins chain and factory, so an approval or signature is valid nowhere else.
    function hashOffer(EscrowTypesV2.Offer calldata o) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                OFFER_TYPEHASH,
                o.seller,
                o.buyer,
                o.token,
                o.amount,
                o.agent,
                o.agentAssignmentFeeBps,
                o.agentDisputeFeeBps,
                o.buyerProtectionTime,
                o.termsHash,
                keccak256(bytes(o.title)),
                o.salt,
                o.validUntil,
                o.version,
                o.openMarket
            )
        );
        return MessageHashUtils.toTypedDataHash(domainSeparator(), structHash);
    }

    function offerStatus(address seller, bytes32 offerHash) external view returns (EscrowTypesV2.OfferStatus) {
        return _v2().offerStatus[seller][offerHash];
    }

    // ─────────────────────────────── offers: authorisation ───────────────────────────────

    /// @notice The seller approves one exact offer on-chain (for wallets that don't sign). Revoked stays revoked.
    function approveOffer(bytes32 offerHash) external {
        _approve(msg.sender, offerHash);
    }

    /// @notice The seller kills an offer, signed or approved. Final.
    function revokeOffer(bytes32 offerHash) external {
        _v2().offerStatus[msg.sender][offerHash] = EscrowTypesV2.OfferStatus.REVOKED;
        emit EscrowEventsV2.OfferRevoked(msg.sender, offerHash);
    }

    /// @notice Save a signed (or approved) offer as an event; anyone may publish a listing, and the gas may be
    ///         sponsored. An empty signature from the seller approves and publishes in one call. `termsText` is the
    ///         text the offer's termsHash commits to, emitted so a buyer can read and check it; never stored.
    /// @dev    A private offer (`openMarket == false`) may be published too, so its link can be short
    ///         (zen.land/d/<escrow>). `openMarket` is only a flag for readers: the market lists `true` alone, and a
    ///         published private offer is public data that anyone with its escrow address finds.
    ///         Invariant: only the seller makes a private offer public. Whoever else holds its link (the buyer, a
    ///         forwarded chat) must not put it and its terms text on-chain for every log reader.
    ///         `Factory__OfferNotOpenMarket` (EscrowErrorsV2) is no longer raised; it stays declared so existing
    ///         ABIs keep decoding it.
    function publishOffer(EscrowTypesV2.Offer calldata o, bytes calldata signature, string calldata termsText)
        external
        nonReentrant
    {
        if (block.timestamp > o.validUntil) revert EscrowErrorsV2.Factory__OfferExpired(o.validUntil, block.timestamp);
        _checkTerms(o.token, o.amount, o.agent, o.agentAssignmentFeeBps, o.agentDisputeFeeBps, o.buyerProtectionTime, o.title);
        _checkTermsText(termsText);
        _requireApi(o.version, escrowImplementations[o.version], 2);

        // A listing nobody could take is refused; the buyer is unknown here, so only seller vs agent.
        if (o.seller == address(0)) revert EscrowErrors.Factory__SellerIsZeroAddress();
        _checkParties(o.buyer, o.seller, o.agent);
        if (!o.openMarket && msg.sender != o.seller) revert Factory__PrivateOfferNotFromSeller();

        bytes32 offerHash = hashOffer(o);
        if (signature.length == 0 && msg.sender == o.seller) _approve(msg.sender, offerHash);
        _requireAuthorised(o.seller, offerHash, signature);

        emit EscrowEventsV2.OfferPublished(offerHash, o.seller, o.token, o, signature);
        if (bytes(termsText).length > 0) emit OfferTermsText(offerHash, termsText);
    }

    // ─────────────────────────────── offers: accept ───────────────────────────────

    /// @notice Buyer pays: deploys the escrow at the offer's address, funds it, and it starts ACTIVE.
    function acceptOffer(EscrowTypesV2.Offer calldata o, bytes calldata signature)
        external
        nonReentrant
        returns (address escrow)
    {
        return _acceptOffer(o, signature);
    }

    /// @notice For EOA buyers: tries the token's permit, else needs an allowance.
    function acceptOfferWithPermit(
        EscrowTypesV2.Offer calldata o,
        bytes calldata signature,
        EscrowTypes.PermitParams calldata permit
    ) external nonReentrant returns (address escrow) {
        (uint256 protocolFee, uint256 assignmentFee) = _fees(o.token, o.amount, o.agentAssignmentFeeBps);
        _tryPermit(o.token, o.amount + protocolFee + assignmentFee, permit);
        return _acceptOffer(o, signature);
    }

    /// @notice Everything the Pay screen needs. `authorised` is false for an undeployed 6492 wallet (a view can't
    ///         deploy it); acceptOffer will deploy and check it.
    function quoteOffer(EscrowTypesV2.Offer calldata o, bytes calldata signature)
        external
        view
        returns (EscrowTypesV2.OfferQuote memory q)
    {
        q.escrow = predictEscrow(ROLE_OFFER, o.salt, o.seller, o.version);
        q.offerHash = hashOffer(o);
        (q.protocolFee, q.assignmentFee) = _fees(o.token, o.amount, o.agentAssignmentFeeBps);
        q.total = o.amount + q.protocolFee + q.assignmentFee;
        q.status = _v2().offerStatus[o.seller][q.offerHash];
        q.authorised = q.status == EscrowTypesV2.OfferStatus.APPROVED
            || (q.status == EscrowTypesV2.OfferStatus.NONE && _signatureValid(o.seller, q.offerHash, signature));
    }

    function _acceptOffer(EscrowTypesV2.Offer calldata o, bytes calldata signature) private returns (address escrow) {
        address buyer = msg.sender;
        if (block.timestamp > o.validUntil) revert EscrowErrorsV2.Factory__OfferExpired(o.validUntil, block.timestamp);
        if (o.buyer != address(0) && o.buyer != buyer) revert EscrowErrorsV2.Factory__OfferNotForYou(o.buyer);
        _checkParties(buyer, o.seller, o.agent);
        if (o.seller == address(0)) revert EscrowErrors.Factory__SellerIsZeroAddress();
        _checkTerms(o.token, o.amount, o.agent, o.agentAssignmentFeeBps, o.agentDisputeFeeBps, o.buyerProtectionTime, o.title);
        address impl = escrowImplementations[o.version];
        _requireApi(o.version, impl, 2);

        bytes32 offerHash = hashOffer(o);
        _requireAuthorised(o.seller, offerHash, signature);

        bytes32 finalSalt = finalSaltFor(ROLE_OFFER, o.salt, o.seller);
        escrow = impl.cloneDeterministic(finalSalt); // reverts if this offer was accepted before
        isEscrow[escrow] = true;

        (uint256 protocolFee, uint256 assignmentFee) = _fees(o.token, o.amount, o.agentAssignmentFeeBps);
        address treasury = IFeeManager(feeManager).treasury();
        if (protocolFee > 0) {
            IERC20(o.token).safeTransferFrom(buyer, treasury, protocolFee);
            emit EscrowEvents.ProtocolFeePaid(buyer, o.token, protocolFee);
        }
        if (assignmentFee > 0) {
            IERC20(o.token).safeTransferFrom(buyer, o.agent, assignmentFee);
            emit EscrowEvents.AgentAssignmentFeePaid(buyer, o.agent, o.token, assignmentFee);
        }
        IERC20(o.token).safeTransferFrom(buyer, escrow, o.amount);

        IEscrowV2(escrow).initialize(_offerInitParams(o, treasury));
        emit EscrowEventsV2.OfferAccepted(offerHash, escrow, buyer);
        _emitOfferCreated(escrow, o, finalSalt, protocolFee, assignmentFee);
    }

    /// @dev Split out of _acceptOffer only to keep the stack shallow.
    function _offerInitParams(EscrowTypesV2.Offer calldata o, address treasury)
        private
        view
        returns (EscrowTypesV2.EscrowInitParams memory)
    {
        return EscrowTypesV2.EscrowInitParams({
            role: ROLE_OFFER,
            buyer: msg.sender,
            seller: o.seller,
            agent: o.agent,
            token: o.token,
            amount: o.amount,
            buyerProtectionTime: o.buyerProtectionTime,
            termsHash: o.termsHash,
            agentDisputeFeeBps: o.agentDisputeFeeBps,
            agentResponseTime: agentResponseTime,
            sellerAcceptTime: 0,
            treasury: treasury,
            heldProtocolFee: 0,
            heldAssignmentFee: 0
        });
    }

    function _emitOfferCreated(
        address escrow,
        EscrowTypesV2.Offer calldata o,
        bytes32 finalSalt,
        uint256 protocolFee,
        uint256 assignmentFee
    ) private {
        emit EscrowEventsV2.EscrowCreatedV2(
            escrow,
            msg.sender,
            o.seller,
            EscrowTypesV2.EscrowCreatedV2Terms({
                role: ROLE_OFFER,
                finalSalt: finalSalt,
                version: o.version,
                initialState: uint8(EscrowTypesV2.EscrowState.ACTIVE),
                agent: o.agent,
                token: o.token,
                amount: o.amount,
                protocolFee: protocolFee,
                agentAssignmentFee: assignmentFee,
                agentDisputeFeeBps: o.agentDisputeFeeBps,
                buyerProtectionTime: o.buyerProtectionTime,
                termsHash: o.termsHash,
                sellerAcceptDeadline: 0,
                openMarket: o.openMarket,
                title: o.title
            })
        );
    }

    // ─────────────────────────────── orders ───────────────────────────────

    /// @notice Buyer funds an order: named seller → PENDING (seller accepts), no seller → OPEN (sellers apply).
    ///         Fees stay in the escrow until the seller commits. `termsText`: empty, or a text emitted for readers and
    ///         never checked here: the plain text termsHash commits to for an open-market order, the locked text for
    ///         a private one (only the buyer can send it: it comes with the buyer's own payment).
    function createOrder(EscrowTypesV2.OrderParams calldata p, string calldata termsText)
        external
        nonReentrant
        returns (address escrow)
    {
        return _createOrder(p, termsText);
    }

    function createOrderWithPermit(
        EscrowTypesV2.OrderParams calldata p,
        string calldata termsText,
        EscrowTypes.PermitParams calldata permit
    ) external nonReentrant returns (address escrow) {
        (uint256 protocolFee, uint256 assignmentFee) = _fees(p.token, p.amount, p.agentAssignmentFeeBps);
        _tryPermit(p.token, p.amount + protocolFee + assignmentFee, permit);
        return _createOrder(p, termsText);
    }

    function quoteOrder(EscrowTypesV2.OrderParams calldata p, address buyer)
        external
        view
        returns (EscrowTypesV2.OrderQuote memory q)
    {
        q.escrow = predictEscrow(ROLE_ORDER, p.salt, buyer, p.version);
        q.finalSalt = finalSaltFor(ROLE_ORDER, p.salt, buyer);
        (q.protocolFee, q.assignmentFee) = _fees(p.token, p.amount, p.agentAssignmentFeeBps);
        q.total = p.amount + q.protocolFee + q.assignmentFee;
    }

    function _createOrder(EscrowTypesV2.OrderParams calldata p, string calldata termsText)
        private
        returns (address escrow)
    {
        address buyer = msg.sender;
        _checkParties(buyer, p.seller, p.agent);
        _checkTerms(p.token, p.amount, p.agent, p.agentAssignmentFeeBps, p.agentDisputeFeeBps, p.buyerProtectionTime, p.title);
        _checkTermsText(termsText);
        address impl = escrowImplementations[p.version];
        _requireApi(p.version, impl, 2);

        bytes32 finalSalt = finalSaltFor(ROLE_ORDER, p.salt, buyer);
        escrow = impl.cloneDeterministic(finalSalt);
        if (p.expectedEscrow != address(0) && escrow != p.expectedEscrow) {
            revert EscrowErrors.Factory__AddressMismatch(escrow, p.expectedEscrow);
        }
        isEscrow[escrow] = true;

        (uint256 protocolFee, uint256 assignmentFee) = _fees(p.token, p.amount, p.agentAssignmentFeeBps);
        IERC20(p.token).safeTransferFrom(buyer, escrow, p.amount + protocolFee + assignmentFee);

        uint256 acceptTime = p.seller == address(0) ? 0 : sellerAcceptTime;
        IEscrowV2(escrow).initialize(_orderInitParams(p, protocolFee, assignmentFee, acceptTime));
        _emitOrderCreated(escrow, p, finalSalt, protocolFee, assignmentFee, acceptTime);
        if (p.openMarket || bytes(termsText).length > 0) {
            emit OrderTermsText(escrow, msg.sender, p.salt, p.agentAssignmentFeeBps, termsText);
        }
    }

    /// @dev Split out of _createOrder only to keep the stack shallow.
    function _orderInitParams(
        EscrowTypesV2.OrderParams calldata p,
        uint256 protocolFee,
        uint256 assignmentFee,
        uint256 acceptTime
    ) private view returns (EscrowTypesV2.EscrowInitParams memory) {
        return EscrowTypesV2.EscrowInitParams({
            role: ROLE_ORDER,
            buyer: msg.sender,
            seller: p.seller,
            agent: p.agent,
            token: p.token,
            amount: p.amount,
            buyerProtectionTime: p.buyerProtectionTime,
            termsHash: p.termsHash,
            agentDisputeFeeBps: p.agentDisputeFeeBps,
            agentResponseTime: agentResponseTime,
            sellerAcceptTime: acceptTime,
            treasury: IFeeManager(feeManager).treasury(),
            heldProtocolFee: protocolFee,
            heldAssignmentFee: assignmentFee
        });
    }

    function _emitOrderCreated(
        address escrow,
        EscrowTypesV2.OrderParams calldata p,
        bytes32 finalSalt,
        uint256 protocolFee,
        uint256 assignmentFee,
        uint256 acceptTime
    ) private {
        EscrowTypesV2.EscrowState initial =
            p.seller == address(0) ? EscrowTypesV2.EscrowState.OPEN : EscrowTypesV2.EscrowState.PENDING;
        emit EscrowEventsV2.EscrowCreatedV2(
            escrow,
            msg.sender,
            p.seller,
            EscrowTypesV2.EscrowCreatedV2Terms({
                role: ROLE_ORDER,
                finalSalt: finalSalt,
                version: p.version,
                initialState: uint8(initial),
                agent: p.agent,
                token: p.token,
                amount: p.amount,
                protocolFee: protocolFee,
                agentAssignmentFee: assignmentFee,
                agentDisputeFeeBps: p.agentDisputeFeeBps,
                buyerProtectionTime: p.buyerProtectionTime,
                termsHash: p.termsHash,
                sellerAcceptDeadline: acceptTime == 0 ? 0 : block.timestamp + acceptTime,
                openMarket: p.openMarket,
                title: p.title
            })
        );
    }

    // ─────────────────────────────── admin (DAO timelock) ───────────────────────────────

    /// @notice Refuses to overwrite a registered version (offers sign a version number). Only escrows that report
    ///         escrowApiVersion() == 2, the only kind offers and orders can make.
    function registerImplementation(uint256 version, address implementation) external onlyOwner {
        _registerImplementation(version, implementation);
    }

    function setFeeManager(address feeManager_) external onlyOwner {
        if (feeManager_ == address(0)) revert EscrowErrors.Factory__FeeManagerIsZeroAddress();
        feeManager = feeManager_;
    }

    /// @notice Bounded to [1 day, 30 days]: the agent's power ends at this deadline.
    function setAgentResponseTime(uint256 responseTime) external onlyOwner {
        if (responseTime < MIN_AGENT_RESPONSE_TIME || responseTime > MAX_AGENT_RESPONSE_TIME) {
            revert EscrowErrorsV2.Factory__AgentResponseTimeOutOfRange(responseTime);
        }
        emit EscrowEvents.AgentResponseTimeUpdated(agentResponseTime, responseTime);
        agentResponseTime = responseTime;
    }

    /// @notice Bounded to [1 hour, 30 days]: escrows keep the value they were made with, so a bad one can't be
    ///         undone for them later.
    function setSellerAcceptTime(uint256 acceptTime) external onlyOwner {
        _checkSellerAcceptTime(acceptTime);
        emit EscrowEvents.SellerAcceptTimeUpdated(sellerAcceptTime, acceptTime);
        sellerAcceptTime = acceptTime;
    }

    function implementationSemver(uint256 version) external view returns (string memory) {
        return _implementationSemver[version];
    }

    function setImplementationSemver(uint256 version, string calldata semver) external onlyOwner {
        if (escrowImplementations[version] == address(0)) revert EscrowErrors.Factory__VersionNotRegistered(version);
        _implementationSemver[version] = semver;
        emit EscrowEvents.ImplementationSemverSet(version, semver);
    }

    function _authorizeUpgrade(address) internal override onlyOwner {}

    /// @dev On Arbitrum, Base and Polygon the owner is the timelock's alias / Fx receiver; without an owner that
    ///      chain's factory could never be upgraded or configured again. Ownership still moves by transferOwnership
    ///      (the proposal builder refuses the wrong owner address per chain).
    function renounceOwnership() public pure override {
        revert Factory__RenounceDisabled();
    }

    // ─────────────────────────────── internal ───────────────────────────────

    function _registerImplementation(uint256 version, address implementation) private {
        if (version == 0) revert EscrowErrors.Factory__VersionZeroReserved();
        if (implementation == address(0)) revert EscrowErrors.Factory__ImplementationIsZeroAddress();
        if (escrowImplementations[version] != address(0)) {
            revert EscrowErrorsV2.Factory__VersionAlreadyRegistered(version);
        }
        _requireApi(version, implementation, 2);
        escrowImplementations[version] = implementation;
        if (version > latestVersion) latestVersion = version;
        emit EscrowEvents.ImplementationRegistered(version, implementation);
    }

    /// @dev API of an implementation: escrowApiVersion() if it answers, else 1 (v1 has no such function).
    function _apiVersion(address impl) private view returns (uint256) {
        try IEscrowV2(impl).escrowApiVersion() returns (uint256 v) {
            return v;
        } catch {
            return 1;
        }
    }

    function _requireApi(uint256 version, address impl, uint256 api) private view {
        if (impl == address(0)) revert EscrowErrors.Factory__VersionNotRegistered(version);
        if (_apiVersion(impl) != api) revert EscrowErrorsV2.Factory__NotApi2(version);
    }

    function _checkSellerAcceptTime(uint256 acceptTime) private pure {
        if (acceptTime < MIN_SELLER_ACCEPT_TIME || acceptTime > MAX_SELLER_ACCEPT_TIME) {
            revert Factory__SellerAcceptTimeOutOfRange(acceptTime);
        }
    }

    /// @dev Distinct parties. `seller` may be 0 (open order); the caller is the buyer (0 when publishing).
    ///      SIG_DEPLOYER is never a party: anyone can make any call from it, so naming it hands that
    ///      party's power to everyone.
    function _checkParties(address buyer, address seller, address agent) private view {
        if (buyer == SIG_DEPLOYER || seller == SIG_DEPLOYER || agent == SIG_DEPLOYER) {
            revert Factory__SigDeployerIsParty();
        }
        if (seller == buyer) revert EscrowErrors.Factory__SellerIsBuyer();
        if (agent != address(0)) {
            if (agent == buyer) revert EscrowErrors.Factory__AgentIsBuyer();
            if (agent == seller) revert EscrowErrors.Factory__AgentIsSeller();
        }
    }

    /// @dev Terms shared by offers and orders. The agent may be any address: there is no registry check.
    function _checkTerms(
        address token,
        uint256 amount,
        address agent,
        uint256 assignmentFeeBps,
        uint256 disputeFeeBps,
        uint256 buyerProtectionTime,
        string calldata title
    ) private view {
        if (!IFeeManager(feeManager).validateToken(token)) revert EscrowErrors.Factory__TokenNotWhitelisted(token);
        uint256 minimum = IFeeManager(feeManager).getTokenMinimum(token);
        if (amount < minimum) revert EscrowErrors.Factory__AmountBelowMinimum(amount, minimum);
        if (buyerProtectionTime < MIN_BUYER_PROTECTION_TIME) {
            revert EscrowErrors.Factory__ProtectionTimeTooShort(buyerProtectionTime, MIN_BUYER_PROTECTION_TIME);
        }
        if (buyerProtectionTime > MAX_BUYER_PROTECTION_TIME) {
            revert Factory__ProtectionTimeTooLong(buyerProtectionTime, MAX_BUYER_PROTECTION_TIME);
        }
        if (assignmentFeeBps > MAX_AGENT_FEE_BPS) revert EscrowErrorsV2.Factory__FeeBpsTooHigh(assignmentFeeBps);
        if (disputeFeeBps > MAX_AGENT_FEE_BPS) revert EscrowErrorsV2.Factory__FeeBpsTooHigh(disputeFeeBps);
        if (agent == address(0) && (assignmentFeeBps != 0 || disputeFeeBps != 0)) {
            revert EscrowErrorsV2.Factory__FeeWithoutAgent();
        }
        if (bytes(title).length > MAX_TITLE_LENGTH) revert EscrowErrorsV2.Factory__TitleTooLong(bytes(title).length);
    }

    /// @dev The text isn't checked against termsHash here (readers do that), only bounded.
    function _checkTermsText(string calldata termsText) private pure {
        if (bytes(termsText).length > MAX_TERMS_TEXT_LENGTH) revert Factory__TermsTextTooLong(bytes(termsText).length);
    }

    function _fees(address token, uint256 amount, uint256 assignmentFeeBps)
        private
        view
        returns (uint256 protocolFee, uint256 assignmentFee)
    {
        protocolFee = IFeeManager(feeManager).calculateFee(token, amount);
        assignmentFee = (amount * assignmentFeeBps) / 10_000;
    }

    function _tryPermit(address token, uint256 total, EscrowTypes.PermitParams calldata permit) private {
        try IERC20Permit(token).permit(msg.sender, address(this), total, permit.deadline, permit.v, permit.r, permit.s) {}
        catch {
            if (IERC20(token).allowance(msg.sender, address(this)) < total) revert EscrowErrors.Factory__PermitFailed();
        }
    }

    function _approve(address seller, bytes32 offerHash) private {
        FactoryV2Storage storage $ = _v2();
        if ($.offerStatus[seller][offerHash] == EscrowTypesV2.OfferStatus.REVOKED) {
            revert EscrowErrorsV2.Factory__OfferRevoked();
        }
        $.offerStatus[seller][offerHash] = EscrowTypesV2.OfferStatus.APPROVED;
        emit EscrowEventsV2.OfferApproved(seller, offerHash);
    }

    /// @dev Authorised: revoked → no; approved → yes; else the signature (EOA, ERC-1271, or ERC-6492 after deploying).
    function _requireAuthorised(address seller, bytes32 offerHash, bytes calldata signature) private {
        // Before the status check: publishOffer emits the signature even for an approved offer.
        if (signature.length > MAX_SIGNATURE_LENGTH) revert Factory__SignatureTooLong(signature.length);
        EscrowTypesV2.OfferStatus status = _v2().offerStatus[seller][offerHash];
        if (status == EscrowTypesV2.OfferStatus.REVOKED) revert EscrowErrorsV2.Factory__OfferRevoked();
        if (status == EscrowTypesV2.OfferStatus.APPROVED) return;
        if (_is6492(signature) && seller.code.length == 0) {
            (address create2Factory, bytes memory factoryCalldata, ) =
                abi.decode(signature[:signature.length - 32], (address, bytes, bytes));
            // Through the helper: this contract never calls a user-supplied address itself.
            Erc6492Deployer(SIG_DEPLOYER).deploy(create2Factory, factoryCalldata);
        }
        if (!_signatureValid(seller, offerHash, signature)) revert EscrowErrorsV2.Factory__OfferNotAuthorised();
    }

    /// @dev Pure signature check, no deploy. A 6492 signature is checked as ERC-1271 on its inner signature, so it is
    ///      false while the wallet has no code. Otherwise the seller's own key counts first, then ERC-1271: an EIP-7702
    ///      account has code, but its key still controls it, whatever its delegate's ERC-1271 says.
    function _signatureValid(address seller, bytes32 offerHash, bytes calldata signature) private view returns (bool) {
        if (signature.length == 0 || signature.length > MAX_SIGNATURE_LENGTH) return false;
        if (_is6492(signature)) {
            (, , bytes memory inner) = abi.decode(signature[:signature.length - 32], (address, bytes, bytes));
            return SignatureChecker.isValidERC1271SignatureNow(seller, offerHash, inner);
        }
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(offerHash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == seller) return true;
        return seller.code.length > 0 && SignatureChecker.isValidERC1271SignatureNow(seller, offerHash, signature);
    }

    function _is6492(bytes calldata signature) private pure returns (bool) {
        return signature.length >= 32 && bytes32(signature[signature.length - 32:]) == ERC6492_MAGIC;
    }
}
