// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EscrowTypesV2} from "./EscrowTypesV2.sol";

/**
 * @title EscrowEventsV2
 * @author Zenland
 * @notice Events new in v2. The SDK's RPC mode rebuilds every v2 deal from these plus the
 *         v1 escrow events (EscrowEvents), so changing one means changing sdk/src/rpc and bumping STATE_VERSION.
 */
library EscrowEventsV2 {
    // Factory
    /// @notice Every immutable term of a v2 escrow, so the SDK needs no multicall. seller = 0 for an open order.
    ///         For orders protocolFee / agentAssignmentFee are the amounts held in the escrow until the seller commits.
    event EscrowCreatedV2(
        address indexed escrow,
        address indexed buyer,
        address indexed seller,
        EscrowTypesV2.EscrowCreatedV2Terms terms
    );
    event OfferApproved(address indexed seller, bytes32 indexed offerHash);
    event OfferRevoked(address indexed seller, bytes32 indexed offerHash);
    event OfferPublished(
        bytes32 indexed offerHash,
        address indexed seller,
        address indexed token,
        EscrowTypesV2.Offer offer,
        bytes signature
    );
    event OfferAccepted(bytes32 indexed offerHash, address indexed escrow, address indexed buyer);

    // Escrow v2
    event SellerApplied(address indexed seller, string note);
    event ApplicationWithdrawn(address indexed seller);
    event SellerAssigned(address indexed seller);
    event OrderCancelled(address indexed buyer, uint256 refunded);
    event FeesPaid(address indexed treasury, uint256 protocolFee, address indexed agent, uint256 assignmentFee);
    event SellerClaimed(address indexed seller, uint256 amount);
}
