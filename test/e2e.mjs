// End to end on a local chain: the real contracts, the real server and keeper, and a stand-in for
// Hyperliquid's info API so settlements can be triggered on demand.
import http from 'node:http';
import { ethers } from 'ethers';
import { deployAll, startAnvil, U } from '../scripts/lib.mjs';
import { BOOK_ABI, ORACLE_ABI, ERC20_ABI } from '../client/abi.js';

let n = 0; const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } n++; if (process.env.VERBOSE) console.log('ok', n, m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 20_000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) { console.error('FAIL timed out waiting for', what); process.exit(1); } await sleep(150); } };
const PORT = 8498, RPC = 8499, HLP = 8497, S = 1_000_000n;

// ---- a stand-in Hyperliquid
const spec = (id, extra = {}) => ({ outcome: id, name: 'Recurring', description: `class:priceBinary|underlying:BTC|expiry:20301231-0000|targetPrice:${50000 + id}|period:1d`, sideSpecs: [{ name: 'Yes' }, { name: 'No' }], quoteToken: 'USDC', ...extra });
const H = { live: new Map([101, 102, 103, 104].map((id) => [id, spec(id)])), done: new Map(), mids: { 101: 0.6, 102: 0.33, 103: 0.5, 104: 0.2 } };
H.live.set(102, spec(102, { name: 'template:scalarPrice', description: 'high:45000|low:44000|perp:BTC|priceDescription:the BTC perp|seconds:90|time:20301231-0000', sideSpecs: [{ name: 'template:Long' }, { name: 'template:Short' }] }));
const settleOnHl = (id, fraction) => { H.done.set(id, { spec: H.live.get(id), settleFraction: fraction, details: 'test' }); H.live.delete(id); };
const hlServer = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c; const q = JSON.parse(b || '{}'); let out = null;
  if (q.type === 'outcomeMeta') out = { outcomes: [...H.live.values()], questions: [], deployers: [], feeScale: '1.0' };
  else if (q.type === 'outcomeTemplates') out = [{ id: 'scalarPrice', role: { standaloneOutcome: { sideNames: ['Long', 'Short'] } }, name: '{perp} from {low} to {high} at {time}', description: 'Long pays (price - {low}) / ({high} - {low}).' }];
  else if (q.type === 'allMids') { out = {}; for (const id of H.live.keys()) { out['#' + id * 10] = String(H.mids[id]); out['#' + (id * 10 + 1)] = String(1 - H.mids[id]); } }
  else if (q.type === 'l2Book') { const id = Number(q.coin.slice(1)) / 10; out = H.live.has(id) ? { coin: q.coin, time: Date.now(), levels: [[{ px: String(H.mids[id] - 0.01), sz: '100.0', n: 1 }], [{ px: String(H.mids[id] + 0.01), sz: '80.0', n: 1 }]] } : null; }
  else if (q.type === 'candleSnapshot') out = [];
  else if (q.type === 'settledOutcome') out = H.done.get(q.outcome) || null;
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
}).listen(HLP);

// ---- chain
const anvil = await startAnvil(RPC, 31337);
const done = (code) => { anvil.stop(); hlServer.close(); process.exit(code); };
process.on('exit', anvil.stop);
const provider = new ethers.JsonRpcProvider(anvil.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
const hd = (i) => ethers.HDNodeWallet.fromPhrase('test test test test test test test test test test test junk', undefined, `m/44'/60'/0'/0/${i}`);
const [deployer, alice, bob, sink, keeper, arb, mallory] = [0, 1, 2, 3, 4, 5, 6].map((i) => new ethers.NonceManager(hd(i).connect(provider)));
const addr = Object.fromEntries(await Promise.all(Object.entries({ alice, bob, sink, keeper, arb, mallory }).map(async ([k, v]) => [k, await v.getAddress()])));
const d = await deployAll(deployer, { usdc: null, arbiter: addr.arb, sink: addr.sink, window: 60, ruling: 600 });
const usdc = new ethers.Contract(d.usdc, [...ERC20_ABI, 'function mint(address,uint256)'], deployer), book = new ethers.Contract(d.book, BOOK_ABI, provider), oracle = new ethers.Contract(d.oracle, ORACLE_ABI, provider);
const tx = async (p) => (await p).wait();
for (const w of [alice, bob, keeper, mallory]) { await tx(usdc.mint(await w.getAddress(), 10_000n * U)); await tx(usdc.connect(w).approve(d.book, ethers.MaxUint256)); await tx(usdc.connect(w).approve(d.oracle, ethers.MaxUint256)); }
const bal = (who) => usdc.balanceOf(who), reverts = async (signer, call, why) => { try { await (await call(signer)).wait(); return false; } catch (e) { signer.reset(); return (e.reason || e.shortMessage || e.message || '').includes(why); } }; // reset: a refused call must not use up a nonce
const forward = async (sec) => { await provider.send('evm_increaseTime', [sec]); await provider.send('evm_mine', []); };
const solvent = async () => (await bal(d.book)) === (await book.totalCash()) + (await book.totalBacking()) + (await book.totalLocked());

// ---- server + keeper
Object.assign(process.env, { PORT: String(PORT), CHAIN_ID: '31337', RPC_URL: anvil.url, BOOK_ADDR: d.book, ORACLE_ADDR: d.oracle, START_BLOCK: '0', KEEPER_KEY: hd(4).privateKey, ARBITER_KEY: hd(5).privateKey, HL_API: `http://127.0.0.1:${HLP}`, HL_META_MS: '400', HL_MIDS_MS: '400', CHAIN_MS: '300', KEEPER_MS: '400', EXPLORER: '' });
const _log = console.log; console.log = () => {}; await import('../server/index.js'); console.log = _log;
const get = async (p) => { const r = await fetch(`http://127.0.0.1:${PORT}${p}`); return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }; };

// 1. config and catalog
let r = await get('/api/config');
ok(r.status === 200 && r.body.book === d.book && r.body.oracle === d.oracle && r.body.usdc === d.usdc && r.body.feeBps === 100 && r.body.bond === String(100n * U) && r.body.window === 60 && r.body.arbiter === addr.arb && r.body.sink === addr.sink && !r.body.devKey, 'config');
r = await waitFor(async () => { const x = await get('/api/markets'); return x.body.groups?.length === 4 && x.body.groups[0].outcomes[0].hl !== null ? x : null; }, 'markets');
const g101 = r.body.groups.find((g) => g.outcomes[0].id === 101), g102 = r.body.groups.find((g) => g.outcomes[0].id === 102);
ok(g101.title === 'BTC at or above 50,101 on Dec 31, 2030 00:00 UTC?' && g101.outcomes[0].hl === 0.6 && g101.outcomes[0].sides.join() === 'Yes,No' && g101.outcomes[0].bid === 0, 'binary market mirrored');
ok(g102.title === 'BTC from 44000 to 45000 at Dec 31, 2030 00:00 UTC' && g102.outcomes[0].sides.join() === 'Long,Short' && g102.outcomes[0].kind === 'scalar', 'scalar market mirrored');

// 2. two buyers mint a pair
const a0 = await bal(addr.alice), b0 = await bal(addr.bob);
await tx(book.connect(alice).place(101, true, false, 600, 10n * S, 0, 40)); // alice bids 60c for Yes
r = await get('/api/market/101');
ok(r.body.bids.length === 1 && r.body.bids[0][0] === 600 && r.body.bids[0][1] === String(10n * S) && r.body.asks.length === 0 && r.body.hlBook.bids[0][0] === 0.59 && r.body.live && r.body.report.status === 0, 'resting bid shows in the market view next to the Hyperliquid book');
r = await get('/api/account/' + addr.alice);
ok(r.body.orders.length === 1 && r.body.orders[0].market === 101 && r.body.orders[0].isBid && !r.body.orders[0].shares && r.body.orders[0].price === 600 && r.body.wallet === String(a0 - 6n * U), 'account view lists the order');
await tx(book.connect(bob).place(101, false, false, 600, 10n * S, 0, 40)); // bob buys No at 40c
ok((await book.sharesOf(101, 0, addr.alice)) === 10n * S && (await book.sharesOf(101, 1, addr.bob)) === 10n * S, 'pair minted');
ok((await bal(addr.bob)) === b0 - 4n * U - 40_000n && (await book.cash(addr.sink)) === 40_000n, 'taker paid 40c a share plus 1% of 40c');
ok(await solvent(), 'solvent after mint');
r = await waitFor(async () => { const x = await get('/api/trades'); return x.body.length === 1 ? x : null; }, 'trade on the tape');
ok(r.body[0].market === 101 && r.body[0].price === 600 && r.body[0].amount === String(10n * S) && r.body[0].kind === 0 && r.body[0].taker === addr.bob, 'trade read from events');
r = await get('/api/account/' + addr.bob);
ok(r.body.positions.length === 1 && r.body.positions[0].id === 101 && r.body.positions[0].side1 === String(10n * S) && r.body.positions[0].side0 === '0' && r.body.orders.length === 0, 'position in the account view');

// 3. shares change hands at the resting price
await tx(book.connect(alice).place(101, false, true, 700, 4n * S, 0, 40)); // alice offers 4 Yes at 70c
await tx(book.connect(bob).place(101, true, false, 750, 4n * S, 1, 40)); // bob lifts, fill now only
ok((await book.cash(addr.alice)) === 2_800_000n && (await book.sharesOf(101, 0, addr.bob)) === 4n * S && (await book.sharesOf(101, 0, addr.alice)) === 6n * S, 'sold at 70c, credited in the book');
// bob now holds 4 Yes and 10 No: merge 4 pairs back into dollars
await tx(book.connect(bob).merge(101, 4n * S));
ok((await book.cash(addr.bob)) === 4n * U && (await book.totalBacking()) === 6n * U, 'merge returns one dollar a pair');
ok(await solvent(), 'solvent after transfers and merge');
r = await waitFor(async () => { const x = await get('/api/stats'); return x.body.trades === 2 && x.body.backing === String(6n * U) ? x : null; }, 'stats');
ok(r.body.live && r.body.markets === 4 && r.body.used === 1 && r.body.backing === String(6n * U) && r.body.volume === String(4n * U + 2_800_000n) && r.body.keeper, 'stats read from the chain');

// 4. Hyperliquid settles 101 to Yes: keeper reports, window passes, keeper finalizes, winners redeem
await tx(book.connect(alice).place(101, true, false, 100, 5n * S, 0, 40)); // a resting order left in the book
const k0 = await bal(addr.keeper);
settleOnHl(101, '1.0');
await waitFor(async () => Number((await oracle.reports(101))[0]) === 1, 'keeper report of 101');
let rep = await oracle.reports(101);
ok(Number(rep[1]) === 1_000_000 && rep[4] === addr.keeper && (await bal(addr.keeper)) === k0 - 100n * U, 'keeper reported 1.0 and posted the bond');
ok(await reverts(bob, (w) => book.connect(w).place(101, true, false, 500, S, 0, 40), 'settling'), 'trading closed once reported');
ok(await reverts(alice, (w) => book.connect(w).redeem(101), 'not final'), 'no redeem before final');
await forward(61);
await waitFor(async () => Number((await oracle.reports(101))[0]) === 3, 'keeper finalize of 101');
await waitFor(async () => (await bal(addr.keeper)) === k0, 'keeper collects its bond');
r = await waitFor(async () => { const x = await get('/api/market/101'); return x.body.status === 3 ? x : null; }, 'final in the API');
ok(r.body.value === 1_000_000 && !r.body.live && r.body.title === 'BTC at or above 50,101 on Dec 31, 2030 00:00 UTC?' && r.body.hlBook === null, 'settled market keeps its name');
r = await get('/api/markets'); ok(r.body.groups.length === 3 && r.body.settled.length === 1 && r.body.settled[0].outcomes[0].id === 101, 'moved to the settled list');
await tx(book.connect(alice).redeem(101)); await tx(book.connect(bob).redeem(101));
const openIds = [...(await book.ordersOf(addr.alice))]; ok(openIds.length === 1, 'one order still resting'); await tx(book.connect(alice).cancelMany(openIds));
ok((await book.cash(addr.alice)) === 2_800_000n + 6n * U && (await book.cash(addr.bob)) === 4n * U, 'Yes paid 1 USDC a share, No paid nothing, and the resting order (paid from the book balance) came back in full');
await tx(book.connect(alice).withdraw(await book.cash(addr.alice))); await tx(book.connect(bob).withdraw(await book.cash(addr.bob)));
ok((await book.totalBacking()) === 0n && (await book.totalLocked()) === 0n && (await book.totalCash()) === (await book.cash(addr.sink)) && (await solvent()), 'market fully paid out');
const fees1 = await book.cash(addr.sink);
ok((await bal(addr.alice)) + (await bal(addr.bob)) + fees1 === a0 + b0, 'no money created or lost');

// 5. a scalar outcome settles at a fraction
await tx(book.connect(alice).place(102, true, false, 330, 20n * S, 0, 40));
await tx(book.connect(bob).place(102, false, false, 330, 20n * S, 0, 40));
settleOnHl(102, '0.3275');
await waitFor(async () => Number((await oracle.reports(102))[0]) === 1, 'keeper report of 102');
ok(Number((await oracle.reports(102))[1]) === 327_500, 'fraction carried to six decimals');
await forward(61); await waitFor(async () => Number((await oracle.reports(102))[0]) === 3, 'final 102');
await tx(book.connect(alice).redeem(102)); await tx(book.connect(bob).redeem(102));
ok((await book.cash(addr.alice)) === 6_550_000n && (await book.cash(addr.bob)) === 13_450_000n, 'Long 32.75c a share, Short 67.25c a share');

// 6. a premature report: challenged by the keeper, dismissed by the arbiter, market reopens
await tx(book.connect(alice).place(103, true, false, 500, 2n * S, 0, 40));
await tx(book.connect(bob).place(103, false, false, 500, 2n * S, 0, 40));
const m0 = await bal(addr.mallory), k1 = await bal(addr.keeper);
await tx(oracle.connect(mallory).report(103, 0)); // Hyperliquid has not settled 103
await waitFor(async () => Number((await oracle.reports(103))[0]) === 0 && (await bal(addr.keeper)) === k1 + 100n * U, 'challenge, dismissal and collection');
ok((await bal(addr.mallory)) === m0 - 100n * U && (await oracle.owed(addr.mallory)) === 0n, 'the false reporter lost the bond to the challenger');
await tx(book.connect(alice).place(103, true, false, 400, S, 0, 40)); ok(true, 'trading is open again');
r = await get('/api/keeper'); ok(r.body.address === addr.keeper && r.body.arbiter && r.body.log.some((l) => /dismissed a premature report on outcome 103/.test(l.m)) && r.body.log.some((l) => /challenged a wrong report on outcome 103/.test(l.m)), 'keeper log explains what happened');

// 7. a wrong value on a settled outcome: challenged, ruled, the truth wins
await tx(book.connect(alice).place(104, true, false, 200, 5n * S, 0, 40));
await tx(book.connect(bob).place(104, false, false, 200, 5n * S, 0, 40));
const m1 = await bal(addr.mallory);
await tx(oracle.connect(mallory).report(104, 1_000_000)); settleOnHl(104, '0.0'); // Hyperliquid says side 1 won
await waitFor(async () => Number((await oracle.reports(104))[0]) === 3, 'ruling on 104');
ok(Number((await oracle.reports(104))[1]) === 0 && (await bal(addr.mallory)) === m1 - 100n * U && (await oracle.owed(addr.mallory)) === 0n, 'final value is Hyperliquid\'s, the wrong reporter is not repaid');
const cb = await book.cash(addr.bob), ca = await book.cash(addr.alice);
await tx(book.connect(bob).redeem(104)); await tx(book.connect(alice).redeem(104));
ok((await book.cash(addr.bob)) === cb + 5n * U && (await book.cash(addr.alice)) === ca, 'side 1 paid in full, side 0 paid nothing');
ok(await solvent(), 'solvent at the end');

// 8. edges of the API
r = await get('/api/market/999999'); ok(r.status === 200 && r.body.unknown && !r.body.live && r.body.title === 'Outcome 999999', 'unknown outcome id');
r = await get('/api/account/0x0000000000000000000000000000000000000001'); ok(r.status === 200 && r.body.cash === '0' && r.body.positions.length === 0, 'empty account');
r = await get('/api/account/nope'); ok(r.status === 404, 'bad address');
r = await get('/api/nope'); ok(r.status === 404, 'unknown route');
for (const p of ['/', '/markets', '/market', '/portfolio', '/docs', '/abi.js', '/common.js']) { r = await get(p); ok(r.status === 200 && r.body.length > 500, 'serves ' + p); }
r = await get('/../server/index.js'); ok(r.status === 404 || r.status === 403, 'no path traversal');
r = await get('/missing-page'); ok(r.status === 404, '404 page');

console.log(`e2e: ${n} checks passed`);
done(0);
