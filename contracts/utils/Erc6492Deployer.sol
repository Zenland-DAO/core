// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title Erc6492Deployer
 * @author Zenland
 * @notice Makes the "deploy my wallet first" call that an ERC-6492 signature asks for.
 * @dev Invariant: EscrowFactoryV2 never calls an address taken from user input itself, because buyers' token
 *      allowances point at the factory. A 6492 signature names an arbitrary (target, data); made from the factory,
 *      `token.transferFrom(victim, attacker, x)` would drain any open allowance. This helper holds no allowance, no
 *      balance and no role, so its calls can do nothing on anyone's behalf. Stateless and without constructor
 *      arguments: CREATE2 puts it at the same address on every chain, and the factory stores that as an immutable.
 */
contract Erc6492Deployer {
    /// @notice Calls `target` with `data` and ignores the result (the signature check that follows decides).
    function deploy(address target, bytes calldata data) external {
        (bool ok, ) = target.call(data);
        ok;
    }
}
