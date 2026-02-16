// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title EscrowErrors
 * @author Zenland
 * @notice Custom error definitions for the Zenland V2 Escrow System
 * @dev Custom errors provide gas-efficient reverts with descriptive messages.
 *      Using custom errors instead of require strings saves deployment and runtime gas.
 * 
 * ═══════════════════════════════════════════════════════════════════════════════════════
 *                                    ERROR NAMING
 * ═══════════════════════════════════════════════════════════════════════════════════════
 * 
 * Errors follow the pattern: Contract__ErrorDescription
 * - Factory__  : Errors from EscrowFactory
 * - Escrow__   : Errors from EscrowImplementation
 * - Agent__    : Errors from AgentRegistry
 * - Fee__      : Errors from FeeManager
 */
library EscrowErrors {
    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  FACTORY ERRORS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Thrown when attempting to use an unregistered implementation version
    /// @param version The version that was requested
    error Factory__VersionNotRegistered(uint256 version);

    /// @notice Thrown when predicted address doesn't match expected address
    /// @param predicted The address computed by the factory
    /// @param expected The address provided by the caller
    error Factory__AddressMismatch(address predicted, address expected);

    /// @notice Thrown when token is not whitelisted
    /// @param token The token address that failed validation
    error Factory__TokenNotWhitelisted(address token);

    /// @notice Thrown when escrow amount is below token minimum
    /// @param amount The amount provided
    /// @param minimum The minimum required amount
    error Factory__AmountBelowMinimum(uint256 amount, uint256 minimum);

    /// @notice Thrown when buyer protection time is too short
    /// @param provided The protection time provided
    /// @param minimum The minimum required protection time
    error Factory__ProtectionTimeTooShort(uint256 provided, uint256 minimum);

    /// @notice Thrown when agent validation fails
    /// @param agent The agent address that failed validation
    error Factory__AgentInvalid(address agent);

    /// @notice Thrown when agent is the same as buyer
    error Factory__AgentIsBuyer();

    /// @notice Thrown when agent is the same as seller
    error Factory__AgentIsSeller();

    /// @notice Thrown when token decimals exceed WAD precision (18)
    /// @param token The token address
    /// @param decimals The token's decimal count
    error Factory__TokenDecimalsExceedWad(address token, uint8 decimals);

    /// @notice Thrown when seller address is zero
    error Factory__SellerIsZeroAddress();

    /// @notice Thrown when seller equals buyer
    error Factory__SellerIsBuyer();

    /// @notice Thrown when attempting to register version 0
    error Factory__VersionZeroReserved();

    /// @notice Thrown when implementation address is zero
    error Factory__ImplementationIsZeroAddress();

    /// @notice Thrown when agent registry address is zero
    error Factory__AgentRegistryIsZeroAddress();

    /// @notice Thrown when fee manager address is zero
    error Factory__FeeManagerIsZeroAddress();

    /// @notice Thrown when permit call fails and no allowance exists
    error Factory__PermitFailed();

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  ESCROW ERRORS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Thrown when caller is not the buyer
    error Escrow__NotBuyer();

    /// @notice Thrown when caller is not the seller
    error Escrow__NotSeller();

    /// @notice Thrown when caller is not the agent
    error Escrow__NotAgent();

    /// @notice Thrown when caller is not buyer or seller
    error Escrow__NotParty();

    /// @notice Thrown when function is called in wrong state
    /// @param current The current state
    /// @param required The required state(s) description
    error Escrow__InvalidState(uint8 current, string required);

    /// @notice Thrown when escrow is already in a terminal state
    error Escrow__AlreadyFinalized();

    /// @notice Thrown when buyer protection period hasn't expired
    /// @param currentTime Current block timestamp
    /// @param expiresAt When protection expires
    error Escrow__ProtectionPeriodActive(uint256 currentTime, uint256 expiresAt);

    /// @notice Thrown when agent response time hasn't expired
    /// @param currentTime Current block timestamp
    /// @param expiresAt When agent timeout occurs
    error Escrow__AgentTimeoutNotReached(uint256 currentTime, uint256 expiresAt);

    /// @notice Thrown when there's no agent assigned to the escrow
    error Escrow__NoAgentAssigned();

    /// @notice Thrown when agent is no longer valid for this contract
    error Escrow__AgentUnavailable();

    /// @notice Thrown when split percentages don't sum to 100%
    /// @param buyerBps Buyer's basis points
    /// @param sellerBps Seller's basis points
    error Escrow__InvalidSplitPercentages(uint256 buyerBps, uint256 sellerBps);

    /// @notice Thrown when no split proposal exists
    error Escrow__NoSplitProposal();

    /// @notice Thrown when proposer tries to approve their own proposal
    error Escrow__CannotApproveOwnProposal();

    /// @notice Thrown when expected split values don't match proposal
    /// @param expectedBuyerBps Expected buyer percentage
    /// @param actualBuyerBps Actual buyer percentage in proposal
    error Escrow__SplitProposalChanged(uint256 expectedBuyerBps, uint256 actualBuyerBps);

    /// @notice Thrown when escrow has zero balance (already distributed)
    error Escrow__NoFundsToDistribute();

    /// @notice Thrown when agent fee is invalid (>= 100%)
    /// @param feeBps The invalid fee basis points
    error Escrow__InvalidAgentFee(uint256 feeBps);

    /// @notice Thrown when seller acceptance window hasn't expired yet
    /// @param currentTime Current block timestamp
    /// @param expiresAt When acceptance window expires
    error Escrow__AcceptanceWindowActive(uint256 currentTime, uint256 expiresAt);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                               AGENT REGISTRY ERRORS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Thrown when caller is not a registered escrow contract
    error Agent__NotEscrow();

    /// @notice Thrown when agent is already registered
    error Agent__AlreadyRegistered();

    /// @notice Thrown when agent is not registered
    error Agent__NotRegistered();

    /// @notice Thrown when stablecoin stake is below minimum
    /// @param provided The stake amount provided
    /// @param minimum The minimum required stake
    error Agent__StablecoinStakeTooLow(uint256 provided, uint256 minimum);

    /// @notice Thrown when DAO token stake is below minimum
    /// @param provided The stake amount provided
    /// @param minimum The minimum required stake
    error Agent__DaoTokenStakeTooLow(uint256 provided, uint256 minimum);

    /// @notice Thrown when fee exceeds maximum allowed
    /// @param provided The fee provided
    /// @param maxFee The maximum allowed fee
    error Agent__FeeExceedsMax(uint256 provided, uint256 maxFee);

    /// @notice Thrown when description exceeds maximum length
    /// @param length The length provided
    /// @param maxLength The maximum allowed length
    error Agent__DescriptionTooLong(uint256 length, uint256 maxLength);

    /// @notice Thrown when contact exceeds maximum length
    /// @param length The length provided
    /// @param maxLength The maximum allowed length
    error Agent__ContactTooLong(uint256 length, uint256 maxLength);

    /// @notice Thrown when token decimals exceed WAD precision
    /// @param token The token address
    /// @param decimals The decimal count
    error Agent__TokenDecimalsExceedWad(address token, uint8 decimals);

    /// @notice Thrown when stablecoin is not accepted for staking
    /// @param token The token address
    error Agent__StablecoinNotAccepted(address token);

    /// @notice Thrown when agent has active cases and cannot unstake
    /// @param activeCases Number of active cases
    error Agent__HasActiveCases(uint256 activeCases);

    /// @notice Thrown when agent must be unavailable before unstaking
    error Agent__MustBeUnavailable();

    /// @notice Thrown when engagement cooldown hasn't passed
    /// @param lastEngagement Last engagement timestamp
    /// @param requiredCooldown Required cooldown period
    error Agent__EngagementCooldownActive(uint256 lastEngagement, uint256 requiredCooldown);

    /// @notice Thrown when slash amount exceeds stake
    /// @param requested Amount to slash
    /// @param available Available stake
    error Agent__SlashExceedsStake(uint256 requested, uint256 available);

    /// @notice Thrown when DAO token address is zero
    error Agent__DaoTokenIsZeroAddress();

    /// @notice Thrown when factory address is zero
    error Agent__FactoryIsZeroAddress();

    /// @notice Thrown when fee manager address is zero
    error Agent__FeeManagerIsZeroAddress();

    /// @notice Thrown when permit call fails and no allowance exists
    error Agent__PermitFailed();

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                FEE MANAGER ERRORS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Thrown when token is not whitelisted
    /// @param token The token address
    error Fee__TokenNotWhitelisted(address token);

    /// @notice Thrown when token is already whitelisted
    /// @param token The token address
    error Fee__TokenAlreadyWhitelisted(address token);

    /// @notice Thrown when token address is zero
    error Fee__TokenIsZeroAddress();

    /// @notice Thrown when treasury address is zero
    error Fee__TreasuryIsZeroAddress();

    /// @notice Thrown when minimum amount is zero
    error Fee__MinimumIsZero();

    /// @notice Thrown when minFee > maxFee
    /// @param minFee The minimum fee
    /// @param maxFee The maximum fee
    error Fee__MinFeeExceedsMaxFee(uint256 minFee, uint256 maxFee);

    /// @notice Thrown when fee BPS exceeds 100%
    /// @param feeBps The fee basis points
    error Fee__FeeBpsExceedsMax(uint256 feeBps);

    // ═══════════════════════════════════════════════════════════════════════════════════
    //                                  GENERAL ERRORS
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// @notice Thrown when address is zero but shouldn't be
    error ZeroAddress();

    /// @notice Thrown when amount is zero but shouldn't be
    error ZeroAmount();

    /// @notice Thrown when an array is empty but shouldn't be
    error EmptyArray();

    /// @notice Thrown when caller is not authorized
    error Unauthorized();
}
