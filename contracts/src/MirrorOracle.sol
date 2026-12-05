// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20O {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// @title MirrorOracle
/// @notice Carries the settlement of a Hyperliquid outcome onto this chain.
///
///         Anyone may report how an outcome settled by posting a bond. If nobody challenges the report
///         inside the window, it becomes final and the bond is returned (credited, then collected with collect()). A challenger posts the same bond
///         and a different value; the arbiter then picks the value that matches Hyperliquid and the party
///         that reported it takes both bonds. If Hyperliquid has not settled the outcome at all, the arbiter
///         dismisses the report, the challenger takes both bonds and the outcome is open to report again. If the arbiter does not rule in time, the outcome settles at
///         one half and both bonds are returned, so no market can stay open forever.
///
///         A value is the payout of side 0 in millionths of a dollar, the same number Hyperliquid calls
///         settleFraction: 1000000 means side 0 won, 0 means side 1 won, anything between is a scalar payout. Final values never change. The arbiter can act only on a challenged report.
contract MirrorOracle {
    uint32 public constant ONE = 1_000_000;
    uint32 public constant HALF = 500_000;

    IERC20O public immutable token; // bond currency (USDC)
    uint256 public immutable bond; // per report and per challenge
    uint256 public immutable window; // seconds a report can be challenged
    uint256 public immutable ruling; // seconds the arbiter has to rule on a challenge
    address public immutable arbiter; // rules on challenged reports only
    address public immutable sink; // receives bonds when both parties were wrong

    enum Status {
        None,
        Reported,
        Challenged,
        Final
    }

    struct Report {
        Status status;
        uint32 value; // reported value; the final value once status is Final
        uint32 counter; // challenger's value
        uint64 at; // time of the report, then of the challenge
        address reporter;
        address challenger;
    }

    mapping(uint256 => Report) public reports;
    mapping(address => uint256) public owed; // bonds returned or won, waiting to be collected
    uint256 private _lock = 1;

    event Reported(uint256 indexed id, address indexed reporter, uint32 value);
    event Challenged(uint256 indexed id, address indexed challenger, uint32 value);
    event Settled(uint256 indexed id, uint32 value, uint8 how); // how: 0 unchallenged, 1 arbiter, 2 timeout

    event Dismissed(uint256 indexed id, address indexed challenger);
    event Collected(address indexed who, uint256 amount);

    modifier lock() {
        require(_lock == 1, "reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address token_, uint256 bond_, uint256 window_, uint256 ruling_, address arbiter_, address sink_) {
        require(token_ != address(0) && arbiter_ != address(0) && sink_ != address(0), "zero address");
        require(bond_ > 0 && window_ >= 60 && ruling_ >= 60, "bad params");
        token = IERC20O(token_);
        bond = bond_;
        window = window_;
        ruling = ruling_;
        arbiter = arbiter_;
        sink = sink_;
    }

    /// @notice Report that outcome `id` settled on Hyperliquid with side 0 paying `value` millionths of a dollar per share.
    function report(uint256 id, uint32 value) external lock {
        require(value <= ONE, "value");
        Report storage r = reports[id];
        require(r.status == Status.None, "already reported");
        r.status = Status.Reported;
        r.value = value;
        r.at = uint64(block.timestamp);
        r.reporter = msg.sender;
        _pull(msg.sender, bond);
        emit Reported(id, msg.sender, value);
    }

    /// @notice Challenge a report inside the window with a different value.
    function challenge(uint256 id, uint32 value) external lock {
        require(value <= ONE, "value");
        Report storage r = reports[id];
        require(r.status == Status.Reported, "nothing to challenge");
        require(block.timestamp < uint256(r.at) + window, "window closed");
        require(value != r.value, "same value");
        r.status = Status.Challenged;
        r.counter = value;
        r.at = uint64(block.timestamp);
        r.challenger = msg.sender;
        _pull(msg.sender, bond);
        emit Challenged(id, msg.sender, value);
    }

    /// @notice Make an unchallenged report final once its window has passed. Anyone may call.
    function finalize(uint256 id) external lock {
        Report storage r = reports[id];
        require(r.status == Status.Reported, "not reported");
        require(block.timestamp >= uint256(r.at) + window, "window open");
        r.status = Status.Final;
        _push(r.reporter, bond);
        emit Settled(id, r.value, 0);
    }

    /// @notice The arbiter rules on a challenged report. Whoever reported `value` takes both bonds.
    function rule(uint256 id, uint32 value) external lock {
        require(msg.sender == arbiter, "arbiter only");
        require(value <= ONE, "value");
        Report storage r = reports[id];
        require(r.status == Status.Challenged, "not challenged");
        require(block.timestamp < uint256(r.at) + ruling, "ruling period over");
        address winner = value == r.value ? r.reporter : value == r.counter ? r.challenger : sink;
        r.status = Status.Final;
        r.value = value;
        _push(winner, bond * 2);
        emit Settled(id, value, 1);
    }

    /// @notice The arbiter finds that Hyperliquid has not settled this outcome yet. The report is erased, the
    ///         challenger takes both bonds, and the outcome can be reported again later.
    function dismiss(uint256 id) external lock {
        require(msg.sender == arbiter, "arbiter only");
        Report storage r = reports[id];
        require(r.status == Status.Challenged, "not challenged");
        require(block.timestamp < uint256(r.at) + ruling, "ruling period over");
        address challenger = r.challenger;
        delete reports[id];
        _push(challenger, bond * 2);
        emit Dismissed(id, challenger);
    }

    /// @notice If the arbiter did not rule in time, settle at one half and return both bonds. Anyone may call.
    function timeout(uint256 id) external lock {
        Report storage r = reports[id];
        require(r.status == Status.Challenged, "not challenged");
        require(block.timestamp >= uint256(r.at) + ruling, "ruling period open");
        r.status = Status.Final;
        r.value = HALF;
        _push(r.reporter, bond);
        _push(r.challenger, bond);
        emit Settled(id, HALF, 2);
    }

    /// @notice Whether outcome `id` is final, and the payout of side 0 in millionths.
    function result(uint256 id) external view returns (bool isFinal, uint32 value) {
        Report storage r = reports[id];
        isFinal = r.status == Status.Final;
        value = isFinal ? r.value : 0;
    }

    /// @notice Collect bonds returned or won.
    function collect() external lock {
        uint256 amount = owed[msg.sender];
        require(amount > 0, "nothing owed");
        owed[msg.sender] = 0;
        require(token.transfer(msg.sender, amount), "transfer failed");
        emit Collected(msg.sender, amount);
    }

    function _pull(address from, uint256 amount) private {
        require(token.transferFrom(from, address(this), amount), "transfer failed");
    }

    // Bonds are credited, not sent, so a recipient that cannot receive the token can never block a settlement.
    function _push(address to, uint256 amount) private {
        owed[to] += amount;
    }
}
