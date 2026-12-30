// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title MockGovernorState
 * @notice Test-only: answers `state(proposalId)` and `timelock()` and emits `ProposalCreated` like an OpenZeppelin
 *         Governor with a timelock, for the partner cycle script's `reject` (deploy/partners/cycle.ts). A proposal it
 *         was never told about reverts, as OpenZeppelin's GovernorNonexistentProposal does.
 */
contract MockGovernorState {
    address public immutable timelock;
    mapping(uint256 proposalId => uint8) private _state; // ProposalState + 1; 0 = not proposed

    error GovernorNonexistentProposal(uint256 proposalId);

    event ProposalCreated(
        uint256 proposalId,
        address proposer,
        address[] targets,
        uint256[] values,
        string[] signatures,
        bytes[] calldatas,
        uint256 voteStart,
        uint256 voteEnd,
        string description
    );

    constructor(address timelock_) {
        timelock = timelock_;
    }

    function propose(
        uint256 proposalId,
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata calldatas,
        string calldata description
    ) external {
        _state[proposalId] = 1; // Pending
        emit ProposalCreated(
            proposalId, msg.sender, targets, values, new string[](targets.length), calldatas, block.number, block.number, description
        );
    }

    function setState(uint256 proposalId, uint8 state_) external {
        _state[proposalId] = state_ + 1;
    }

    function state(uint256 proposalId) external view returns (uint8) {
        uint8 s = _state[proposalId];
        if (s == 0) revert GovernorNonexistentProposal(proposalId);
        return s - 1;
    }
}
