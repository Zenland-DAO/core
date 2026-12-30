// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title EscrowErrorsV2
 * @author Zenland
 * @notice Errors new in v2. v1 errors (EscrowErrors) are reused where the meaning is the same.
 */
library EscrowErrorsV2 {
    // Factory: offers
    error Factory__OfferExpired(uint256 validUntil, uint256 currentTime);
    error Factory__OfferNotForYou(address buyer);
    error Factory__OfferNotAuthorised();
    error Factory__OfferRevoked();
    error Factory__OfferNotOpenMarket();
    error Factory__TitleTooLong(uint256 length);

    // Factory: terms and admin
    error Factory__NotApi2(uint256 version);
    error Factory__VersionAlreadyRegistered(uint256 version);
    error Factory__FeeBpsTooHigh(uint256 bps);
    error Factory__FeeWithoutAgent();
    error Factory__AgentResponseTimeOutOfRange(uint256 value);
    error Factory__UnknownRole(bytes32 role);
    error Factory__AlreadyInitialised();
    error Factory__OwnerIsZeroAddress();
    error Factory__NotApi1(uint256 version); // the v1 createEscrow path only makes v1 escrows
    error Factory__SigDeployerHasNoCode();

    // Escrow v2
    error Escrow__NotApplied(address seller);
    error Escrow__AgentDeadlinePassed(uint256 currentTime, uint256 deadline);
    error Escrow__NoteTooLong(uint256 length);
    error Escrow__BalanceTooLow(uint256 balance, uint256 needed);
    error Escrow__CannotApply();
    error Escrow__BadInitParams();
}
