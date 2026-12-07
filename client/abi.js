// Human-readable ABIs shared by the site, the server, the scripts and the tests.
export const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 value) returns (bool)',
  'function transfer(address to, uint256 value) returns (bool)',
  'function decimals() view returns (uint8)',
];
export const BOOK_ABI = [
  'function usdc() view returns (address)', 'function oracle() view returns (address)', 'function sink() view returns (address)', 'function feeBps() view returns (uint16)',
  'function cash(address) view returns (uint256)', 'function sharesOf(uint64 market, uint8 side, address who) view returns (uint256)',
  'function totalCash() view returns (uint256)', 'function totalBacking() view returns (uint256)', 'function totalLocked() view returns (uint256)',
  'function markets(uint64) view returns (uint128 backing, uint128 volume, uint64 trades, uint16 last, bool listed)',
  'function orders(uint64) view returns (address owner, uint64 amount, uint16 price, bool isBid, bool shares, uint64 market, uint64 prev, uint64 next, uint32 idx)',
  'function nextOrderId() view returns (uint64)', 'function marketCount() view returns (uint256)', 'function marketsPage(uint256 from, uint256 n) view returns (uint64[])',
  'function best(uint64 market) view returns (uint16 bid, uint16 ask)',
  'function depth(uint64 market, bool isBid, uint256 n) view returns (uint16[] prices, uint128[] totals)',
  'function ordersOf(address who) view returns (uint64[])',
  'function snapshot(uint64 market, address who) view returns (uint16 bid, uint16 ask, uint16 last, uint128 backing, uint128 volume, uint64 trades, uint8 status, uint32 value, uint256 side0, uint256 side1)',
  'function deposit(uint256 amount)', 'function withdraw(uint256 amount)',
  'function split(uint64 market, uint256 amount)', 'function merge(uint64 market, uint256 amount)',
  'function transferShares(uint64 market, uint8 side, address to, uint256 amount)',
  'function place(uint64 market, bool isBid, bool useShares, uint16 price, uint64 amount, uint8 flags, uint16 maxFills) returns (uint64 id, uint64 filled)',
  'function cancel(uint64 id)', 'function cancelMany(uint64[] ids)', 'function redeem(uint64 market) returns (uint256 payout)',
  'event Placed(uint64 indexed id, uint64 indexed market, address indexed owner, bool isBid, bool shares, uint16 price, uint64 amount)',
  'event Cancelled(uint64 indexed id, uint64 indexed market, address indexed owner, uint64 amount)',
  'event Trade(uint64 indexed market, uint64 indexed makerId, address maker, address indexed taker, uint16 price, uint64 amount, bool takerIsBid, uint8 kind)',
  'event Redeemed(uint64 indexed market, address indexed who, uint256 side0, uint256 side1, uint256 payout)',
];
export const ORACLE_ABI = [
  'function token() view returns (address)', 'function bond() view returns (uint256)', 'function window() view returns (uint256)', 'function ruling() view returns (uint256)',
  'function arbiter() view returns (address)', 'function sink() view returns (address)', 'function owed(address) view returns (uint256)',
  'function reports(uint256 id) view returns (uint8 status, uint32 value, uint32 counter, uint64 at, address reporter, address challenger)',
  'function result(uint256 id) view returns (bool isFinal, uint32 value)',
  'function report(uint256 id, uint32 value)', 'function challenge(uint256 id, uint32 value)', 'function finalize(uint256 id)',
  'function rule(uint256 id, uint32 value)', 'function dismiss(uint256 id)', 'function timeout(uint256 id)', 'function collect()',
  'event Reported(uint256 indexed id, address indexed reporter, uint32 value)', 'event Challenged(uint256 indexed id, address indexed challenger, uint32 value)',
  'event Settled(uint256 indexed id, uint32 value, uint8 how)', 'event Dismissed(uint256 indexed id, address indexed challenger)',
];
export const ACCOUNT_ABI = [
  'function root() view returns (bytes32)', 'function height() view returns (uint32)', 'function next() view returns (uint32)', 'function epoch() view returns (uint32)', 'function keysLeft() view returns (uint256)',
  'function digest((address to, bytes data)[] calls) view returns (bytes32)',
  'function execute((address to, bytes data)[] calls, bytes32[67] sig, bytes32[] path) returns (bool ok)',
  'function rotate(bytes32 root, uint32 height)',
  'event Executed(uint32 indexed epoch, uint32 indexed index, bool ok, bytes result)', 'event Rotated(uint32 indexed epoch, bytes32 root, uint32 height)',
];
export const QFACTORY_ABI = ['function create(bytes32 root, uint32 height) returns (address account)', 'function addressOf(bytes32 root, uint32 height) view returns (address)', 'event Created(address indexed account, bytes32 indexed root, uint32 height)'];
/** keccak256 of the code every account made by HashAccountFactory runs. The account has no immutables, so it is one value. */
export const ACCOUNT_CODEHASH = '0x0a8b824d0216e079c84c99d693db750e5124b39bf73289c8738cc5b9f521b9ff';
