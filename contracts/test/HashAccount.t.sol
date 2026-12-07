// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {HashAccount, HashAccountFactory} from "../src/HashAccount.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// A signer written the slow, obvious way, to check the verifier in the contract against.
contract Keys {
    function sk(bytes32 seed, uint32 epoch, uint32 leaf, uint256 c) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(seed, epoch, leaf, uint8(c)));
    }

    function chain(bytes32 v, uint256 from, uint256 to, uint32 leaf, uint256 c) public pure returns (bytes32) {
        for (uint256 s = from; s < to; s++) v = keccak256(abi.encodePacked(v, leaf, uint8(c), uint8(s)));
        return v;
    }

    function leafOf(bytes32 seed, uint32 epoch, uint32 leaf) public pure returns (bytes32) {
        bytes32[67] memory ends;
        for (uint256 c; c < 67; c++) ends[c] = chain(sk(seed, epoch, leaf, c), 0, 15, leaf, c);
        return keccak256(abi.encodePacked(ends));
    }

    function digits(bytes32 d) public pure returns (uint256[67] memory n) {
        uint256 sum;
        for (uint256 c; c < 64; c++) {
            n[c] = (uint256(d) >> (252 - 4 * c)) & 15;
            sum += 15 - n[c];
        }
        for (uint256 c; c < 3; c++) n[64 + c] = (sum >> (8 - 4 * c)) & 15;
    }

    function sign(bytes32 seed, uint32 epoch, uint32 leaf, bytes32 d) public pure returns (bytes32[67] memory sig) {
        uint256[67] memory n = digits(d);
        for (uint256 c; c < 67; c++) sig[c] = chain(sk(seed, epoch, leaf, c), 0, n[c], leaf, c);
    }

    /// root and the path of one leaf, for a tree of 2^h leaves
    function tree(bytes32 seed, uint32 epoch, uint32 h, uint32 leaf) public pure returns (bytes32 root, bytes32[] memory path) {
        uint256 n = uint256(1) << h;
        bytes32[] memory level = new bytes32[](n);
        for (uint256 i; i < n; i++) level[i] = leafOf(seed, epoch, uint32(i));
        path = new bytes32[](h);
        uint256 idx = leaf;
        for (uint256 k; k < h; k++) {
            path[k] = level[idx ^ 1];
            uint256 m = level.length / 2;
            bytes32[] memory up = new bytes32[](m);
            for (uint256 i; i < m; i++) up[i] = keccak256(abi.encodePacked(level[2 * i], level[2 * i + 1]));
            level = up;
            idx >>= 1;
        }
        root = level[0];
    }
}

contract HashAccountTest {
    Keys k = new Keys();
    HashAccountFactory f = new HashAccountFactory();
    MockUSDC usdc = new MockUSDC();
    bytes32 constant SEED = keccak256("seed one");
    uint32 constant H = 2; // four keys: three to spend, the last to rotate
    HashAccount a;

    function setUp() public {
        (bytes32 root,) = k.tree(SEED, 0, H, 0);
        address want = f.addressOf(root, H);
        a = HashAccount(f.create(root, H));
        require(address(a) == want, "address is predictable");
        usdc.mint(address(a), 1000e6);
    }

    function _pay(address to, uint256 amt) internal view returns (HashAccount.Call[] memory calls) {
        calls = new HashAccount.Call[](1);
        calls[0] = HashAccount.Call(address(usdc), abi.encodeCall(usdc.transfer, (to, amt)));
    }

    function _send(HashAccount.Call[] memory calls, bytes32 seed, uint32 epoch, uint32 h) internal returns (bool) {
        uint32 i = a.next();
        (, bytes32[] memory path) = k.tree(seed, epoch, h, i);
        return a.execute(calls, k.sign(seed, epoch, i, a.digest(calls)), path);
    }

    function testSignedBatchRuns() public {
        require(_send(_pay(address(0xBEEF), 100e6), SEED, 0, H), "ran");
        require(usdc.balanceOf(address(0xBEEF)) == 100e6 && a.next() == 1 && a.keysLeft() == 3, "paid once, one key spent");
    }

    function testWrongKeyIsRefused() public {
        HashAccount.Call[] memory calls = _pay(address(0xBEEF), 100e6);
        (, bytes32[] memory path) = k.tree(SEED, 0, H, 0);
        bytes32[67] memory sig = k.sign(keccak256("someone else"), 0, 0, a.digest(calls));
        try a.execute(calls, sig, path) { revert("accepted a foreign key"); } catch {}
        require(a.next() == 0 && usdc.balanceOf(address(a)) == 1000e6, "nothing moved");
    }

    function testSignatureDoesNotCoverAnotherBatch() public {
        HashAccount.Call[] memory calls = _pay(address(0xBEEF), 100e6);
        (, bytes32[] memory path) = k.tree(SEED, 0, H, 0);
        bytes32[67] memory sig = k.sign(SEED, 0, 0, a.digest(calls));
        try a.execute(_pay(address(0xBAD), 1000e6), sig, path) { revert("signature moved to another batch"); } catch {}
        require(a.execute(calls, sig, path), "the signed batch still runs");
    }

    function testSignatureCannotBeReplayed() public {
        HashAccount.Call[] memory calls = _pay(address(0xBEEF), 100e6);
        (, bytes32[] memory path) = k.tree(SEED, 0, H, 0);
        bytes32[67] memory sig = k.sign(SEED, 0, 0, a.digest(calls));
        a.execute(calls, sig, path);
        try a.execute(calls, sig, path) { revert("replayed"); } catch {}
        require(usdc.balanceOf(address(0xBEEF)) == 100e6, "paid once");
    }

    function testBrokenBatchStillSpendsTheKey() public {
        require(!_send(_pay(address(0xBEEF), 5000e6), SEED, 0, H), "the transfer fails");
        require(a.next() == 1 && usdc.balanceOf(address(a)) == 1000e6, "key spent, funds untouched");
        require(_send(_pay(address(0xBEEF), 10e6), SEED, 0, H), "the next key works");
    }

    function testRunAndRotateAreClosedToOutsiders() public {
        try a.run(_pay(address(this), 1000e6)) { revert("run was open"); } catch {}
        try a.rotate(keccak256("mine"), 2) { revert("rotate was open"); } catch {}
    }

    function testLastKeyOnlyRotatesAndNewSetWorks() public {
        for (uint256 i; i < 3; i++) _send(_pay(address(0xBEEF), 1e6), SEED, 0, H);
        require(a.keysLeft() == 1, "one key left");
        HashAccount.Call[] memory pay = _pay(address(0xBEEF), 1e6);
        (, bytes32[] memory path) = k.tree(SEED, 0, H, 3);
        bytes32[67] memory sig = k.sign(SEED, 0, 3, a.digest(pay));
        try a.execute(pay, sig, path) { revert("last key paid"); } catch {}

        bytes32 seed2 = keccak256("seed two");
        (bytes32 root2,) = k.tree(seed2, 1, 3, 0);
        HashAccount.Call[] memory rot = new HashAccount.Call[](1);
        rot[0] = HashAccount.Call(address(a), abi.encodeCall(a.rotate, (root2, 3)));
        require(_send(rot, SEED, 0, H), "rotated");
        require(a.root() == root2 && a.epoch() == 1 && a.next() == 0 && a.keysLeft() == 8, "new set installed");
        require(_send(_pay(address(0xBEEF), 7e6), seed2, 1, 3), "the new set signs");
        // an old-set signature is worthless now
        HashAccount.Call[] memory again = _pay(address(0xBAD), 1e6);
        (, bytes32[] memory oldPath) = k.tree(SEED, 0, H, 1);
        try a.execute(again, k.sign(SEED, 0, 1, a.digest(again)), oldPath) { revert("old set signed"); } catch {}
    }

    /// any message, any of the spendable keys: the contract's verifier agrees with the reference signer
    function testFuzzVerifierMatchesSigner(bytes32 seed, uint96 amt) public {
        (bytes32 root,) = k.tree(seed, 0, 1, 0);
        HashAccount b = new HashAccount(root, 1);
        usdc.mint(address(b), amt);
        HashAccount.Call[] memory calls = _pay(address(0xCAFE), amt);
        (, bytes32[] memory path) = k.tree(seed, 0, 1, 0);
        require(b.execute(calls, k.sign(seed, 0, 0, b.digest(calls)), path), "verifies");
        // flip one chain value: the signature must die
        bytes32[67] memory sig = k.sign(seed, 0, 0, a.digest(calls));
        sig[uint256(seed) % 67] ^= bytes32(uint256(1));
        try a.execute(calls, sig, path) { revert("accepted a damaged signature"); } catch {}
    }
}
