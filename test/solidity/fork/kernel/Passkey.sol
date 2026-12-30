// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// A test passkey: a P-256 key that produces WebAuthn assertions the way a browser does for
/// `app.nyknyc.app` (spec §1.2, N16), in the format WeightedValidator's `_checkR1Sig` decodes:
/// `abi.encode(authenticatorData, clientDataJSON, responseTypeLocation, r, s, usePrecompiled)`.
library Passkey {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// P-256 group order. WeightedValidator refuses s > N/2 (malleability), so `sign` normalises s.
    uint256 internal constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;

    /// Authenticator flags: UP (user present) = 0x01, UV (user verified) = 0x04. WeightedValidator requires both.
    bytes1 internal constant FLAGS_UP_UV = 0x05;
    bytes1 internal constant FLAGS_UP_ONLY = 0x01;

    /// WeightedValidator's CHALLENGE_LOCATION is 23: clientDataJSON must start with exactly this.
    string internal constant CLIENT_DATA_PREFIX = '{"type":"webauthn.get","challenge":"';
    uint256 internal constant RESPONSE_TYPE_LOCATION = 1;

    struct Key {
        uint256 privateKey;
        uint256 x;
        uint256 y;
        bytes32 authenticatorIdHash;
    }

    struct Options {
        bytes1 flags;
        bool usePrecompiled;
        bool highS; // produce the malleable twin (n - s): must be refused
    }

    function make(string memory label) internal pure returns (Key memory key) {
        key.privateKey = uint256(keccak256(bytes(label))) % (P256_N - 1) + 1;
        (key.x, key.y) = vm.publicKeyP256(key.privateKey);
        key.authenticatorIdHash = keccak256(abi.encodePacked("credential:", label));
    }

    /// Guardian entry for WeightedValidator: type 0x02 (r1) ‖ weight (3 B) ‖ x ‖ y ‖ authenticatorIdHash = 100 B.
    function guardian(Key memory key, uint24 weight) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes1(0x02), weight, key.x, key.y, key.authenticatorIdHash);
    }

    /// Defaults: Face ID (UP + UV), RIP-7212/EIP-7951 precompile, low s.
    function sign(Key memory key, bytes32 challenge) internal pure returns (bytes memory) {
        return sign(key, challenge, Options({flags: FLAGS_UP_UV, usePrecompiled: true, highS: false}));
    }

    function sign(Key memory key, bytes32 challenge, Options memory opts) internal pure returns (bytes memory) {
        // rpIdHash ‖ flags ‖ signCount. The chain never checks the rpIdHash (spec §1.2); the API does at registration.
        bytes memory authenticatorData = abi.encodePacked(sha256("app.nyknyc.app"), opts.flags, uint32(1));
        string memory clientDataJSON = string.concat(
            CLIENT_DATA_PREFIX,
            base64Url(abi.encodePacked(challenge)),
            '","origin":"https://app.nyknyc.app","crossOrigin":false}'
        );
        bytes32 digest = sha256(abi.encodePacked(authenticatorData, sha256(bytes(clientDataJSON))));
        (bytes32 r, bytes32 sRaw) = vm.signP256(key.privateKey, digest);
        uint256 s = uint256(sRaw);
        bool isHigh = s > P256_N / 2;
        if (isHigh != opts.highS) s = P256_N - s;
        return abi.encode(authenticatorData, clientDataJSON, RESPONSE_TYPE_LOCATION, uint256(r), s, opts.usePrecompiled);
    }

    /// base64url without padding, as browsers put the challenge into clientDataJSON.
    function base64Url(bytes memory data) internal pure returns (string memory) {
        bytes memory b = bytes(vm.toBase64URL(data));
        uint256 len = b.length;
        while (len > 0 && b[len - 1] == "=") len--;
        bytes memory out = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            out[i] = b[i];
        }
        return string(out);
    }
}
