// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title EscrowTypesV2
 * @author Zenland
 * @notice Types for escrow v2, offers and orders.
 * @dev Kept apart from EscrowTypes so the v1 sources stay byte-identical to the deployed v1 contracts.
 *      Changing a field order or type here changes the frozen selectors (docs/v2-spec/selectors.json).
 */
library EscrowTypesV2 {
    /// @notice v1's numbers, plus OPEN (an order without a seller). Terminal: RELEASED, AGENT_RESOLVED, REFUNDED, SPLIT.
    enum EscrowState {
        PENDING,        // 0 - order with a named seller, waiting for accept()
        ACTIVE,         // 1 - seller committed
        FULFILLED,      // 2 - seller confirmed delivery
        RELEASED,       // 3 - paid to the seller (terminal)
        DISPUTED,       // 4 - buyer opened a dispute
        AGENT_INVITED,  // 5 - agent may resolve until agentInvitedAt + agentResponseTimeSnapshot
        AGENT_RESOLVED, // 6 - agent decided (terminal)
        REFUNDED,       // 7 - back to the buyer (terminal)
        SPLIT,          // 8 - mutual split (terminal)
        OPEN            // 9 - order without a seller: sellers apply, the buyer assigns one or cancels
    }

    /// @notice Seller's on-chain stance on one offer hash. REVOKED is final.
    enum OfferStatus {
        NONE,
        APPROVED,
        REVOKED
    }

    /// @notice A deal the seller proposes. EIP-712 type: see EscrowFactoryV2.OFFER_TYPEHASH.
    struct Offer {
        address seller;
        address buyer;                 // 0 = whoever has the link, or anyone on the open market
        address token;
        uint256 amount;                // what the seller receives on release
        address agent;                 // 0 = no agent ("locked" escrow)
        uint256 agentAssignmentFeeBps; // paid by the buyer to the agent at accept; <= 1000; 0 if agent = 0
        uint256 agentDisputeFeeBps;    // taken from amount by agentResolve; <= 1000; 0 if agent = 0
        uint256 buyerProtectionTime;   // >= 1 day
        bytes32 termsHash;             // keccak256 of the terms document
        string title;                  // <= 120 bytes; signed, emitted, never stored
        bytes32 salt;                  // userSalt, random per offer
        uint256 validUntil;            // unix seconds; accept reverts after it
        uint256 version;               // escrow implementation version; must be API 2
        bool openMarket;               // false = private link; only the seller may publish it
    }

    /// @notice A deal the buyer funds first.
    struct OrderParams {
        bytes32 salt;                  // userSalt
        address seller;                // 0 = open order (sellers apply); set = named seller (PENDING)
        address token;
        uint256 amount;
        address agent;
        uint256 agentAssignmentFeeBps; // <= 1000; 0 if agent = 0
        uint256 agentDisputeFeeBps;    // <= 1000; 0 if agent = 0
        uint256 buyerProtectionTime;
        bytes32 termsHash;
        string title;                  // <= 120 bytes; emitted, never stored
        uint256 version;               // must be API 2
        address expectedEscrow;        // 0 = skip the check
        bool openMarket;               // emitted only; no on-chain effect
    }

    /// @notice What the factory hands a fresh escrow v2 clone. The factory is msg.sender of initialize.
    struct EscrowInitParams {
        bytes32 role;                  // ROLE_OFFER (starts ACTIVE) or ROLE_ORDER (PENDING / OPEN)
        address buyer;
        address seller;                // 0 only for an open order
        address agent;
        address token;
        uint256 amount;
        uint256 buyerProtectionTime;
        bytes32 termsHash;
        uint256 agentDisputeFeeBps;
        uint256 agentResponseTime;     // snapshot from the factory
        uint256 sellerAcceptTime;      // snapshot from the factory; used only when starting PENDING
        address treasury;              // where held protocol fees go (orders)
        uint256 heldProtocolFee;       // 0 for offers (paid at accept)
        uint256 heldAssignmentFee;     // 0 for offers (paid at accept)
    }

    /// @notice Everything EscrowCreatedV2 reports, as one struct to keep the stack shallow.
    struct EscrowCreatedV2Terms {
        bytes32 role;
        bytes32 finalSalt;
        uint256 version;
        uint8 initialState;
        address agent;
        address token;
        uint256 amount;
        uint256 protocolFee;
        uint256 agentAssignmentFee;
        uint256 agentDisputeFeeBps;
        uint256 buyerProtectionTime;
        bytes32 termsHash;
        uint256 sellerAcceptDeadline;
        bool openMarket;
        string title;
    }

    /// @notice Return value of EscrowFactoryV2.quoteOffer.
    struct OfferQuote {
        address escrow;
        bytes32 offerHash;
        uint256 protocolFee;
        uint256 assignmentFee;
        uint256 total;                 // amount + protocolFee + assignmentFee: what the buyer approves
        OfferStatus status;
        bool authorised;               // false for a 6492 signature of an undeployed wallet (a view can't deploy)
    }

    /// @notice Return value of EscrowFactoryV2.quoteOrder.
    struct OrderQuote {
        address escrow;
        bytes32 finalSalt;
        uint256 protocolFee;
        uint256 assignmentFee;
        uint256 total;
    }
}
