// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title HashAccount
/// @notice An account that moves only on a hash-based signature. Its owner is the Merkle root of a set of
/// one-time Winternitz keys (w = 16, keccak256). No elliptic-curve key can authorize anything: whoever
/// sends the transaction is a courier that pays gas and nothing more.
///
/// Each call batch is signed by the next unused key, in order. A key is spent as soon as its signature
/// verifies, even when the batch itself fails, so one key never signs two messages. The last key of a set
/// can only install a new set.
contract HashAccount {
    struct Call {
        address to;
        bytes data;
    }

    uint256 internal constant CHAINS = 67; // 64 digits of the message, 3 digits of the checksum
    uint256 internal constant TOP = 15; // the last step of every chain

    /// @notice Merkle root of the current key set.
    bytes32 public root;
    /// @notice Depth of the tree: the set holds 2^height keys.
    uint32 public height;
    /// @notice Index of the next unused key.
    uint32 public next;
    /// @notice How many key sets came before this one.
    uint32 public epoch;

    event Executed(uint32 indexed epoch, uint32 indexed index, bool ok, bytes result);
    event Rotated(uint32 indexed epoch, bytes32 root, uint32 height);

    constructor(bytes32 root_, uint32 height_) {
        require(root_ != bytes32(0) && height_ >= 1 && height_ <= 20, "keys");
        root = root_;
        height = height_;
        emit Rotated(0, root_, height_);
    }

    /// @notice What the next key has to sign for this batch.
    function digest(Call[] calldata calls) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), epoch, next, calls));
    }

    /// @notice How many keys of the current set are left, the reserved last one included.
    function keysLeft() external view returns (uint256) {
        return (uint256(1) << height) - next;
    }

    /// @notice Run a batch signed by the next one-time key. Anyone may send it.
    /// @param sig the 67 chain values of the Winternitz signature
    /// @param path the Merkle path from that key to the root, leaf level first
    function execute(Call[] calldata calls, bytes32[CHAINS] calldata sig, bytes32[] calldata path) external returns (bool ok) {
        uint32 i = next;
        uint32 h = height;
        uint32 e = epoch;
        uint256 size = uint256(1) << h;
        require(i < size, "keys used up");
        require(path.length == h, "path");
        if (i == size - 1) _onlyRotation(calls);

        bytes32 node = _leaf(digest(calls), sig, i);
        uint256 idx = i;
        for (uint256 k; k < h; k++) {
            node = idx & 1 == 0 ? keccak256(abi.encodePacked(node, path[k])) : keccak256(abi.encodePacked(path[k], node));
            idx >>= 1;
        }
        require(node == root, "bad signature");

        next = i + 1; // spent, whatever happens to the calls
        bytes memory ret;
        (ok, ret) = address(this).call(abi.encodeCall(this.run, (calls)));
        emit Executed(e, i, ok, ret);
    }

    /// @dev The batch itself. Only reachable through execute, so a failure here undoes the calls and nothing else.
    function run(Call[] calldata calls) external {
        require(msg.sender == address(this), "self");
        for (uint256 c; c < calls.length; c++) {
            (bool ok, bytes memory ret) = calls[c].to.call(calls[c].data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }

    /// @notice Install a new key set. Only the account can call this, through a signed batch.
    function rotate(bytes32 root_, uint32 height_) external {
        require(msg.sender == address(this), "self");
        require(root_ != bytes32(0) && height_ >= 1 && height_ <= 20, "keys");
        root = root_;
        height = height_;
        next = 0;
        epoch += 1;
        emit Rotated(epoch, root_, height_);
    }

    /// @dev The last key may only install the next set, and the arguments are checked before the key is spent.
    function _onlyRotation(Call[] calldata calls) internal view {
        require(calls.length == 1 && calls[0].to == address(this) && calls[0].data.length == 68, "last key rotates");
        require(bytes4(calls[0].data[:4]) == this.rotate.selector, "last key rotates");
        (bytes32 r, uint256 h) = abi.decode(calls[0].data[4:], (bytes32, uint256));
        require(r != bytes32(0) && h >= 1 && h <= 20, "keys");
    }

    /// @dev Finish every chain from where the signature left it and hash the 67 ends into the one-time public key.
    function _leaf(bytes32 d, bytes32[CHAINS] calldata sig, uint32 index) internal pure returns (bytes32) {
        bytes32[CHAINS] memory ends;
        uint256 sum;
        for (uint256 c; c < 64; c++) {
            uint256 n = (uint256(d) >> (252 - 4 * c)) & 15;
            sum += TOP - n;
            ends[c] = _chain(sig[c], n, index, c);
        }
        for (uint256 c; c < 3; c++) {
            uint256 n = (sum >> (8 - 4 * c)) & 15;
            ends[64 + c] = _chain(sig[64 + c], n, index, 64 + c);
        }
        return keccak256(abi.encodePacked(ends));
    }

    function _chain(bytes32 v, uint256 from, uint32 index, uint256 c) internal pure returns (bytes32) {
        for (uint256 s = from; s < TOP; s++) v = keccak256(abi.encodePacked(v, index, uint8(c), uint8(s)));
        return v;
    }
}

/// @title HashAccountFactory
/// @notice Deploys accounts at an address fixed by their first key set. No owner, no fee.
contract HashAccountFactory {
    event Created(address indexed account, bytes32 indexed root, uint32 height);

    function create(bytes32 root, uint32 height) external returns (address account) {
        account = address(new HashAccount{salt: root}(root, height));
        emit Created(account, root, height);
    }

    function addressOf(bytes32 root, uint32 height) external view returns (address) {
        bytes32 code = keccak256(abi.encodePacked(type(HashAccount).creationCode, abi.encode(root, height)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), root, code)))));
    }
}
