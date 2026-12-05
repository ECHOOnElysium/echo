// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20B {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

interface IMirrorOracle {
    /// @return status 0 none, 1 reported, 2 challenged, 3 final
    function reports(uint256 id) external view returns (uint8 status, uint32 value, uint32 counter, uint64 at, address reporter, address challenger);
}

/// @title OutcomeBook
/// @notice A central limit order book for two-sided outcomes, held entirely in this contract.
///
///         A market is identified by the id of the Hyperliquid outcome it mirrors. It has two sides,
///         0 and 1. One share of side 0 plus one share of side 1 is always worth exactly one dollar:
///         the pair is created by locking 1 USDC and destroyed by releasing it. When the oracle reports
///         the final value v (in millionths of a dollar), a share of side 0 pays v and a share of side 1 pays
///         1 - v.
///
///         The book is quoted in the price of side 0. A bid buys side 0; an ask sells it. Either can be
///         funded two ways:
///           bid  with USDC  = buy side 0 at p          bid  with side 1 shares = sell side 1 at 1 - p
///           ask  with shares = sell side 0 at p         ask  with USDC          = buy side 1 at 1 - p
///         When a USDC bid meets a USDC ask the contract mints a new pair from the two payments. When a
///         share bid meets a share ask it burns the pair and pays both sellers. Otherwise shares change
///         hands. Every trade executes at the resting order's price.
///
///         There is no owner, no pause and no upgrade. The fee rate and its recipient are fixed at
///         deployment. Funds leave only to the address that owns them.
contract OutcomeBook {
    uint16 public constant ONE = 1000; // prices are thousandths of a dollar, 1..999
    uint64 public constant LOT = 1000; // share amounts are multiples of 0.001 share, so every cost is exact
    uint64 public constant MIN_ORDER = 1_000_000; // 1 share (shares use 6 decimals, like USDC)
    uint32 public constant VALUE_ONE = 1_000_000; // oracle values are millionths of a dollar
    uint16 public constant MAX_FEE_BPS = 200;

    uint8 public constant FLAG_IOC = 1; // fill what crosses, never rest
    uint8 public constant FLAG_POST = 2; // rest only, revert if it would trade

    IERC20B public immutable usdc;
    IMirrorOracle public immutable oracle;
    address public immutable sink; // receives taker fees
    uint16 public immutable feeBps; // taker fee, charged on min(p, 1 - p) per share

    struct Order {
        address owner;
        uint64 amount; // shares still open
        uint16 price; // price of side 0
        bool isBid;
        bool shares; // funded with shares of the opposite kind instead of USDC
        uint64 market;
        uint64 prev;
        uint64 next;
        uint32 idx; // position in the owner's order list
    }

    struct Level {
        uint64 head;
        uint64 tail;
        uint128 total;
    }

    struct Market {
        uint128 backing; // USDC held against outstanding shares
        uint128 volume; // USDC paid for shares, both sides of mints counted once
        uint64 trades;
        uint16 last; // last traded price of side 0
        bool listed; // already in marketList
    }

    mapping(uint64 => Order) public orders;
    uint64 public nextOrderId = 1;
    mapping(uint64 => Market) public markets;
    uint64[] public marketList; // every market that has ever been used, in order of first use
    mapping(uint64 => mapping(bool => mapping(uint16 => Level))) public levels;
    mapping(uint64 => mapping(bool => uint256[4])) private _map; // one bit per price that has orders
    mapping(address => uint64[]) private _userOrders;

    mapping(address => uint256) public cash; // USDC owned by an address inside the book
    mapping(uint64 => mapping(uint8 => mapping(address => uint256))) public sharesOf;

    // Sums, so anyone can check: usdc.balanceOf(this) == totalCash + totalBacking + totalLocked
    uint256 public totalCash;
    uint256 public totalBacking;
    uint256 public totalLocked; // USDC inside resting orders

    uint256 private _lock = 1;

    event Deposit(address indexed who, uint256 amount);
    event Withdraw(address indexed who, uint256 amount);
    event Split(uint64 indexed market, address indexed who, uint256 amount);
    event Merge(uint64 indexed market, address indexed who, uint256 amount);
    event Transfer(uint64 indexed market, uint8 side, address indexed from, address indexed to, uint256 amount);
    event Placed(uint64 indexed id, uint64 indexed market, address indexed owner, bool isBid, bool shares, uint16 price, uint64 amount);
    event Cancelled(uint64 indexed id, uint64 indexed market, address indexed owner, uint64 amount);
    /// @param kind 0 mint (two buyers), 1 side 0 changes hands, 2 side 1 changes hands, 3 burn (two sellers)
    event Trade(uint64 indexed market, uint64 indexed makerId, address maker, address indexed taker, uint16 price, uint64 amount, bool takerIsBid, uint8 kind);
    event Redeemed(uint64 indexed market, address indexed who, uint256 side0, uint256 side1, uint256 payout);

    modifier lock() {
        require(_lock == 1, "reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address usdc_, address oracle_, address sink_, uint16 feeBps_) {
        require(usdc_ != address(0) && oracle_ != address(0) && sink_ != address(0), "zero address");
        require(feeBps_ <= MAX_FEE_BPS, "fee too high");
        usdc = IERC20B(usdc_);
        oracle = IMirrorOracle(oracle_);
        sink = sink_;
        feeBps = feeBps_;
    }

    // ---------------------------------------------------------------- cash

    function deposit(uint256 amount) external lock {
        require(amount > 0, "amount");
        cash[msg.sender] += amount;
        totalCash += amount;
        _pull(amount);
        emit Deposit(msg.sender, amount);
    }

    function withdraw(uint256 amount) external lock {
        require(amount > 0 && cash[msg.sender] >= amount, "amount");
        cash[msg.sender] -= amount;
        totalCash -= amount;
        require(usdc.transfer(msg.sender, amount), "transfer failed");
        emit Withdraw(msg.sender, amount);
    }

    // ---------------------------------------------------------------- pairs

    /// @notice Lock `amount` USDC and receive `amount` shares of each side.
    function split(uint64 market, uint256 amount) external lock {
        require(amount > 0 && amount % LOT == 0, "amount");
        require(_status(market) == 0, "settling");
        _list(market);
        _spend(amount);
        markets[market].backing += uint128(amount);
        totalBacking += amount;
        sharesOf[market][0][msg.sender] += amount;
        sharesOf[market][1][msg.sender] += amount;
        emit Split(market, msg.sender, amount);
    }

    /// @notice Burn `amount` shares of each side and receive `amount` USDC. Works at any time.
    function merge(uint64 market, uint256 amount) external lock {
        require(amount > 0 && amount % LOT == 0, "amount");
        sharesOf[market][0][msg.sender] -= amount;
        sharesOf[market][1][msg.sender] -= amount;
        markets[market].backing -= uint128(amount);
        totalBacking -= amount;
        cash[msg.sender] += amount;
        totalCash += amount;
        emit Merge(market, msg.sender, amount);
    }

    function transferShares(uint64 market, uint8 side, address to, uint256 amount) external lock {
        require(side < 2 && to != address(0) && amount % LOT == 0, "bad transfer");
        sharesOf[market][side][msg.sender] -= amount;
        sharesOf[market][side][to] += amount;
        emit Transfer(market, side, msg.sender, to, amount);
    }

    // ---------------------------------------------------------------- orders

    /// @notice Place a limit order. It trades against resting orders at their prices while it crosses,
    ///         then the remainder rests in the book (unless FLAG_IOC).
    /// @param market    Hyperliquid outcome id
    /// @param isBid     true to bid for side 0, false to offer it
    /// @param useShares fund a bid with side 1 shares, or an ask with side 0 shares; otherwise USDC
    /// @param price     price of side 0 in thousandths, 1..999
    /// @param amount    shares, a multiple of LOT, at least MIN_ORDER
    /// @param flags     FLAG_IOC or FLAG_POST or 0
    /// @param maxFills  upper bound on resting orders this call may trade against
    function place(uint64 market, bool isBid, bool useShares, uint16 price, uint64 amount, uint8 flags, uint16 maxFills) external lock returns (uint64 id, uint64 filled) {
        require(price > 0 && price < ONE, "price");
        require(amount >= MIN_ORDER && amount % LOT == 0, "amount");
        require(flags <= FLAG_POST, "flags");
        require(_status(market) == 0, "settling");
        _list(market);
        uint8 give = isBid ? 1 : 0; // the side a share-funded order hands over
        if (useShares) sharesOf[market][give][msg.sender] -= amount;

        uint256 spend; // USDC the taker owes
        uint256 gain; // USDC the taker receives
        uint64 left = amount;
        {
            Market storage mk = markets[market];
            uint256 vol;
            uint256 fees;
            uint16 fills;
            uint16 lastP;
            while (left > 0 && fills < maxFills) {
                uint16 p = isBid ? _lowestAsk(market) : _highestBid(market);
                if (p == 0 || (isBid ? p > price : p < price)) break;
                require(flags != FLAG_POST, "would trade");
                (uint64 f, uint256 s, uint256 g) = _fill(market, isBid, useShares, p, left);
                spend += s;
                gain += g;
                left -= f;
                vol += s + g;
                fees += (uint256(f) * (p < ONE - p ? p : ONE - p) * feeBps) / (uint256(ONE) * 10_000);
                lastP = p;
                fills++;
            }
            if (fills > 0) {
                mk.volume += uint128(vol);
                mk.trades += fills;
                mk.last = lastP;
                if (fees > 0) {
                    spend += fees;
                    cash[sink] += fees;
                    totalCash += fees;
                }
            }
        }
        filled = amount - left;

        if (left > 0) {
            uint16 opp = isBid ? _lowestAsk(market) : _highestBid(market);
            bool crosses = opp != 0 && (isBid ? opp <= price : opp >= price);
            if (flags == FLAG_IOC || crosses) {
                // not resting: hand back what was not used
                if (useShares) sharesOf[market][give][msg.sender] += left;
            } else {
                if (!useShares) {
                    uint256 lockAmt = _cost(isBid, price, left);
                    spend += lockAmt;
                    totalLocked += lockAmt;
                }
                id = _rest(market, isBid, useShares, price, left);
            }
        }

        if (gain >= spend) {
            if (gain > spend) {
                cash[msg.sender] += gain - spend;
                totalCash += gain - spend;
            }
        } else {
            _spend(spend - gain);
        }
    }

    function cancel(uint64 id) external lock {
        _cancel(id);
    }

    function cancelMany(uint64[] calldata ids) external lock {
        for (uint256 i = 0; i < ids.length; i++) _cancel(ids[i]);
    }

    // ---------------------------------------------------------------- settlement

    /// @notice After the oracle is final: turn every share you hold in `market` into USDC.
    function redeem(uint64 market) external lock returns (uint256 payout) {
        (uint8 status, uint32 value,,,,) = oracle.reports(market);
        require(status == 3, "not final");
        uint256 a = sharesOf[market][0][msg.sender];
        uint256 b = sharesOf[market][1][msg.sender];
        require(a + b > 0, "no shares");
        sharesOf[market][0][msg.sender] = 0;
        sharesOf[market][1][msg.sender] = 0;
        // each term rounds down; at most two millionths of a dollar per redemption stay behind as backing
        payout = (a * value) / VALUE_ONE + (b * (VALUE_ONE - value)) / VALUE_ONE;
        markets[market].backing -= uint128(payout);
        totalBacking -= payout;
        cash[msg.sender] += payout;
        totalCash += payout;
        emit Redeemed(market, msg.sender, a, b, payout);
    }

    // ---------------------------------------------------------------- views

    /// @notice Best bid and best ask for side 0 (0 when that side of the book is empty).
    function best(uint64 market) external view returns (uint16 bid, uint16 ask) {
        return (_highestBid(market), _lowestAsk(market));
    }

    /// @notice Up to `n` price levels from the top of one side of the book.
    function depth(uint64 market, bool isBid, uint256 n) external view returns (uint16[] memory prices, uint128[] memory totals) {
        prices = new uint16[](n);
        totals = new uint128[](n);
        uint256[4] storage m = _map[market][isBid];
        uint256 k;
        if (isBid) {
            for (uint256 p = ONE - 1; p >= 1 && k < n; p--) {
                if (m[p >> 8] == 0) {
                    if (p < 256) break;
                    p = (p >> 8) << 8; // jump to the bottom of this word; the loop steps into the next
                    continue;
                }
                if ((m[p >> 8] >> (p & 255)) & 1 == 1) {
                    prices[k] = uint16(p);
                    totals[k++] = levels[market][true][uint16(p)].total;
                }
            }
        } else {
            for (uint256 p = 1; p < ONE && k < n; p++) {
                if (m[p >> 8] == 0) {
                    p = ((p >> 8) << 8) + 255;
                    continue;
                }
                if ((m[p >> 8] >> (p & 255)) & 1 == 1) {
                    prices[k] = uint16(p);
                    totals[k++] = levels[market][false][uint16(p)].total;
                }
            }
        }
        assembly ("memory-safe") {
            mstore(prices, k)
            mstore(totals, k)
        }
    }

    function marketCount() external view returns (uint256) {
        return marketList.length;
    }

    /// @notice Up to `n` market ids starting at position `from` of marketList.
    function marketsPage(uint256 from, uint256 n) external view returns (uint64[] memory ids) {
        uint256 len = marketList.length;
        if (from > len) from = len;
        if (n > len - from) n = len - from;
        ids = new uint64[](n);
        for (uint256 i = 0; i < n; i++) ids[i] = marketList[from + i];
    }

    function ordersOf(address who) external view returns (uint64[] memory) {
        return _userOrders[who];
    }

    /// @notice Everything a trading screen needs for one market and one account, in one call.
    function snapshot(uint64 market, address who)
        external
        view
        returns (uint16 bid, uint16 ask, uint16 last, uint128 backing, uint128 volume, uint64 trades, uint8 status, uint32 value, uint256 side0, uint256 side1)
    {
        Market storage mk = markets[market];
        (status, value,,,,) = oracle.reports(market);
        if (status != 3) value = 0;
        return (_highestBid(market), _lowestAsk(market), mk.last, mk.backing, mk.volume, mk.trades, status, value, sharesOf[market][0][who], sharesOf[market][1][who]);
    }

    // ---------------------------------------------------------------- internals

    function _list(uint64 market) private {
        Market storage mk = markets[market];
        if (!mk.listed) {
            mk.listed = true;
            marketList.push(market);
        }
    }

    function _status(uint64 market) private view returns (uint8 status) {
        (status,,,,,) = oracle.reports(market);
    }

    /// @dev USDC a USDC-funded order pays per `amount` shares: p for a bid, 1 - p for an ask. Exact.
    function _cost(bool isBid, uint16 price, uint64 amount) private pure returns (uint256) {
        uint256 c = (uint256(amount) * price) / ONE;
        return isBid ? c : amount - c;
    }

    /// @dev Trade the taker against the first order at price `p` on the other side.
    ///      Returns the shares traded, the USDC the taker owes and the USDC the taker receives.
    function _fill(uint64 market, bool isBid, bool useShares, uint16 p, uint64 left) private returns (uint64 f, uint256 spend, uint256 gain) {
        Level storage lv = levels[market][!isBid][p];
        uint64 mid = lv.head;
        Order storage m = orders[mid];
        f = left < m.amount ? left : m.amount;
        uint256 costBid = (uint256(f) * p) / ONE;
        uint256 costAsk = f - costBid;
        address maker = m.owner;
        bool bidShares = isBid ? useShares : m.shares;
        bool askShares = isBid ? m.shares : useShares;
        address bidder = isBid ? msg.sender : maker;
        address asker = isBid ? maker : msg.sender;
        uint256 makerGets; // USDC credited to the maker
        uint256 unlocked; // USDC leaving the maker's resting order
        uint8 kind;
        if (!bidShares && !askShares) {
            // two buyers: their payments back a new pair
            markets[market].backing += f;
            totalBacking += f;
            sharesOf[market][0][bidder] += f;
            sharesOf[market][1][asker] += f;
            spend = isBid ? costBid : costAsk;
            unlocked = isBid ? costAsk : costBid;
        } else if (!bidShares && askShares) {
            // side 0 changes hands for costBid
            kind = 1;
            sharesOf[market][0][bidder] += f;
            if (isBid) {
                spend = costBid;
                makerGets = costBid;
            } else {
                gain = costBid;
                unlocked = costBid;
            }
        } else if (bidShares && !askShares) {
            // side 1 changes hands for costAsk
            kind = 2;
            sharesOf[market][1][asker] += f;
            if (isBid) {
                gain = costAsk;
                unlocked = costAsk;
            } else {
                spend = costAsk;
                makerGets = costAsk;
            }
        } else {
            // two sellers: the pair is burned and its dollar is split between them
            kind = 3;
            markets[market].backing -= f;
            totalBacking -= f;
            if (isBid) {
                gain = costAsk;
                makerGets = costBid;
            } else {
                gain = costBid;
                makerGets = costAsk;
            }
        }
        if (unlocked > 0) totalLocked -= unlocked;
        if (makerGets > 0) {
            cash[maker] += makerGets;
            totalCash += makerGets;
        }
        m.amount -= f;
        lv.total -= f;
        emit Trade(market, mid, maker, msg.sender, p, f, isBid, kind);
        if (m.amount == 0) _remove(mid);
    }

    function _rest(uint64 market, bool isBid, bool useShares, uint16 price, uint64 amount) private returns (uint64 id) {
        id = nextOrderId++;
        Level storage lv = levels[market][isBid][price];
        uint64 tail = lv.tail;
        orders[id] = Order({owner: msg.sender, amount: amount, price: price, isBid: isBid, shares: useShares, market: market, prev: tail, next: 0, idx: uint32(_userOrders[msg.sender].length)});
        _userOrders[msg.sender].push(id);
        if (tail == 0) {
            lv.head = id;
            _map[market][isBid][price >> 8] |= uint256(1) << (price & 255);
        } else {
            orders[tail].next = id;
        }
        lv.tail = id;
        lv.total += amount;
        emit Placed(id, market, msg.sender, isBid, useShares, price, amount);
    }

    function _cancel(uint64 id) private {
        Order storage o = orders[id];
        require(o.owner == msg.sender, "not your order");
        uint64 amount = o.amount;
        uint64 market = o.market;
        if (o.shares) {
            sharesOf[market][o.isBid ? 1 : 0][msg.sender] += amount;
        } else {
            uint256 back = _cost(o.isBid, o.price, amount);
            totalLocked -= back;
            cash[msg.sender] += back;
            totalCash += back;
        }
        levels[market][o.isBid][o.price].total -= amount;
        _remove(id);
        emit Cancelled(id, market, msg.sender, amount);
    }

    /// @dev Unlink an order from its price level and from its owner's list, then delete it.
    function _remove(uint64 id) private {
        Order storage o = orders[id];
        Level storage lv = levels[o.market][o.isBid][o.price];
        if (o.prev == 0) lv.head = o.next;
        else orders[o.prev].next = o.next;
        if (o.next == 0) lv.tail = o.prev;
        else orders[o.next].prev = o.prev;
        if (lv.head == 0) _map[o.market][o.isBid][o.price >> 8] &= ~(uint256(1) << (o.price & 255));
        uint64[] storage list = _userOrders[o.owner];
        uint64 moved = list[list.length - 1];
        list[o.idx] = moved;
        orders[moved].idx = o.idx;
        list.pop();
        delete orders[id];
    }

    /// @dev Take `amount` USDC from the caller: from cash in the book first, the rest from the wallet.
    function _spend(uint256 amount) private {
        uint256 have = cash[msg.sender];
        if (have >= amount) {
            cash[msg.sender] = have - amount;
            totalCash -= amount;
        } else {
            cash[msg.sender] = 0;
            totalCash -= have;
            _pull(amount - have);
        }
    }

    function _pull(uint256 amount) private {
        require(usdc.transferFrom(msg.sender, address(this), amount), "transfer failed");
    }

    function _lowestAsk(uint64 market) private view returns (uint16) {
        uint256[4] storage m = _map[market][false];
        for (uint256 w = 0; w < 4; w++) {
            uint256 x = m[w];
            if (x != 0) return uint16((w << 8) | _msb(x & (~x + 1)));
        }
        return 0;
    }

    function _highestBid(uint64 market) private view returns (uint16) {
        uint256[4] storage m = _map[market][true];
        for (uint256 w = 4; w > 0; w--) {
            uint256 x = m[w - 1];
            if (x != 0) return uint16(((w - 1) << 8) | _msb(x));
        }
        return 0;
    }

    /// @dev Index of the highest set bit of a non-zero word.
    function _msb(uint256 x) private pure returns (uint256 r) {
        if (x >> 128 > 0) { x >>= 128; r += 128; }
        if (x >> 64 > 0) { x >>= 64; r += 64; }
        if (x >> 32 > 0) { x >>= 32; r += 32; }
        if (x >> 16 > 0) { x >>= 16; r += 16; }
        if (x >> 8 > 0) { x >>= 8; r += 8; }
        if (x >> 4 > 0) { x >>= 4; r += 4; }
        if (x >> 2 > 0) { x >>= 2; r += 2; }
        if (x >> 1 > 0) r += 1;
    }
}
