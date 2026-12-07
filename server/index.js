// ECHO server: serves the site, mirrors Hyperliquid's outcome list and prices, reads the book and the oracle
// from the chain, and (optionally) runs the keeper that carries Hyperliquid settlements onto the chain.
// It holds no user funds and keeps no ledger: balances, orders and results all come from the contracts.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { ERC20_ABI, BOOK_ABI, ORACLE_ABI } from '../client/abi.js';
import { hl, buildCatalog, describeOutcome, describeQuestion, settled as hlSettled } from './hl.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), CLIENT = path.join(ROOT, 'client');
const PORT = +(process.env.PORT || 8372);
const CHAIN_ID = +(process.env.CHAIN_ID || 99901), MAINNET = CHAIN_ID === 99901;
const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
const EXPLORER = process.env.EXPLORER || 'https://elysium.kinetiq.xyz/explorer';
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || '');
const dep = (() => { const f = path.join(ROOT, 'deployments', CHAIN_ID + '.json'); try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; } })();
const pick = (env, key) => (isAddr(process.env[env]) ? process.env[env] : dep[key] || '');
const BOOK = pick('BOOK_ADDR', 'book'), ORACLE = pick('ORACLE_ADDR', 'oracle');
const START_BLOCK = +(process.env.START_BLOCK || dep.block || 0);
const MINT = isAddr(process.env.ECHO_MINT) ? process.env.ECHO_MINT : '';
const X_URL = /^https:\/\/(x|twitter)\.com\/[A-Za-z0-9_]{1,15}$/.test(process.env.X_URL || '') ? process.env.X_URL : '';
const GH_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(process.env.GH_URL || 'https://github.com/ECHOOnElysium/echo') ? process.env.GH_URL || 'https://github.com/ECHOOnElysium/echo' : '';
const DATA_PATH = process.env.DATA_PATH || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Elysium's public RPC allows a few requests a second and refuses JSON-RPC batches. So: no batching, requests spaced
// RPC_GAP_MS apart, and every multi-value read goes through Multicall3 as a single eth_call.
const RPC_GAP_MS = +(process.env.RPC_GAP_MS ?? (MAINNET ? 280 : 0));
class SpacedProvider extends ethers.JsonRpcProvider {
  #tail = Promise.resolve();
  _send(payload) { const run = () => super._send(payload), p = this.#tail.then(run, run); this.#tail = p.then(() => sleep(RPC_GAP_MS), () => sleep(RPC_GAP_MS)); return p; }
}
const provider = new SpacedProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
const MC_ADDR = '0xcA11bde05977b3631167028862bE2a173976CA11', mc = new ethers.Contract(MC_ADDR, ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'], provider);
let hasMc = null;
/** Read many view functions at once: calls = [[contract, 'fn', args?], ...]. One eth_call per 120 where Multicall3 exists. */
async function readMany(calls) {
  if (!calls.length) return [];
  if (hasMc === null) hasMc = (await provider.getCode(MC_ADDR)) !== '0x';
  if (!hasMc) { const out = []; for (let i = 0; i < calls.length; i += 40) out.push(...(await Promise.all(calls.slice(i, i + 40).map(([c, fn, args = []]) => c[fn](...args))))); return out; }
  const out = [];
  for (let i = 0; i < calls.length; i += 120) {
    const part = calls.slice(i, i + 120), r = await mc.aggregate3(part.map(([c, fn, args = []]) => ({ target: c.target, allowFailure: false, callData: c.interface.encodeFunctionData(fn, args) })));
    part.forEach(([c, fn], j) => { const d = c.interface.decodeFunctionResult(fn, r[j].returnData); out.push(d.length === 1 ? d[0] : d); });
  }
  return out;
}
const book = BOOK ? new ethers.Contract(BOOK, BOOK_ABI, provider) : null;
const oracle = ORACLE ? new ethers.Contract(ORACLE, ORACLE_ABI, provider) : null;
const ZERO = ethers.ZeroAddress;

// ------------------------------------------------------------------ Hyperliquid mirror
let catalog = { outcomes: new Map(), groups: [] }, templates = {}, mids = {}, hlAt = 0, midsAt = 0, hlError = '';
// descriptions of outcomes that have left Hyperliquid's live list (settled), kept so positions stay readable
const past = new Map();
if (DATA_PATH && existsSync(DATA_PATH)) { try { for (const d of JSON.parse(readFileSync(DATA_PATH, 'utf8')).past || []) past.set(d.id, d); } catch {} }
const savePast = () => { if (!DATA_PATH) return; try { mkdirSync(path.dirname(DATA_PATH), { recursive: true }); writeFileSync(DATA_PATH, JSON.stringify({ past: [...past.values()] })); } catch {} };

async function refreshCatalog() {
  try {
    const [meta, tpl] = await Promise.all([hl({ type: 'outcomeMeta' }), hl({ type: 'outcomeTemplates' })]);
    if (!meta || !Array.isArray(meta.outcomes)) throw new Error('unexpected outcomeMeta');
    templates = Object.fromEntries((tpl || []).map((t) => [t.id, t]));
    const next = buildCatalog(meta, tpl);
    // anything that was live and is gone has settled (or been removed): keep its description
    for (const [id, d] of catalog.outcomes) if (!next.outcomes.has(id) && !past.has(id)) { past.set(id, { ...d, kv: undefined }); }
    catalog = next; hlAt = Date.now(); hlError = '';
  } catch (e) { hlError = e.message; }
}
async function refreshMids() { try { const m = await hl({ type: 'allMids' }); if (m && typeof m === 'object') { mids = m; midsAt = Date.now(); } } catch {} }
const hlMid = (id, side = 0) => { const v = Number(mids['#' + (id * 10 + side)]); return Number.isFinite(v) ? v : null; };

/** Description of any outcome id: live on Hyperliquid, settled there, or unknown. */
async function describe(id) {
  if (catalog.outcomes.has(id)) return catalog.outcomes.get(id);
  if (past.has(id) && past.get(id).title) return past.get(id);
  let d = { id, title: `Outcome ${id}`, sides: ['Yes', 'No'], rules: '', category: 'Other', kind: 'binary', expiry: 0, venue: '', unknown: true };
  try {
    const s = await hlSettled(id);
    if (s && s.spec) {
      const parent = s.question && s.question.name ? describeQuestion({ question: 0, name: s.question.name, description: s.question.description }, templates) : null;
      d = { ...describeOutcome(s.spec, templates, parent), kv: undefined };
      if (parent) { d.questionTitle = parent.title; if (!d.rules || d.rules.length < 40) d.rules = (d.rules ? d.rules + ' ' : '') + parent.rules; }
    }
  } catch {}
  past.set(id, d); savePast(); return d;
}

// ------------------------------------------------------------------ chain state
const K = {}; // values fixed at deployment, read once
let chain = new Map(), listed = [], block = 0, chainAt = 0, totals = { cash: '0', backing: '0', locked: '0', volume: '0', trades: 0, orders: 0 }, chainError = '';
const snapToObj = (r) => ({ bid: Number(r[0]), ask: Number(r[1]), last: Number(r[2]), backing: r[3].toString(), volume: r[4].toString(), trades: Number(r[5]), status: Number(r[6]), value: Number(r[7]) });
async function readFixed() {
  if (K.done || !book) return;
  const r = await readMany([[book, 'usdc'], [book, 'sink'], [book, 'feeBps'], [oracle, 'bond'], [oracle, 'window'], [oracle, 'ruling'], [oracle, 'arbiter']]);
  K.usdc = r[0]; K.sink = r[1]; K.feeBps = Number(r[2]); K.bond = r[3].toString(); K.window = Number(r[4]); K.ruling = Number(r[5]); K.arbiter = r[6]; K.done = true;
}
async function refreshListed(count) {
  if (count <= listed.length) return;
  const from = listed.length, more = await readMany(Array.from({ length: Math.ceil((count - from) / 200) }, (_, i) => [book, 'marketsPage', [from + i * 200, 200]]));
  if (listed.length === from) listed = [...listed, ...more.flat().map(Number)];
}
async function refreshChain() {
  if (!book) return;
  try {
    await readFixed();
    const [n, tc, tb, tl, nextId] = await readMany([[book, 'marketCount'], [book, 'totalCash'], [book, 'totalBacking'], [book, 'totalLocked'], [book, 'nextOrderId']]), bn = await provider.getBlockNumber();
    await refreshListed(Number(n));
    // every market anyone has used, plus everything live on Hyperliquid
    const ids = [...new Set([...listed, ...catalog.outcomes.keys()])];
    const snaps = await readMany(ids.map((id) => [book, 'snapshot', [id, ZERO]]));
    const next = new Map(); let vol = 0n, trades = 0;
    ids.forEach((id, i) => { const s = snapToObj(snaps[i]); next.set(id, s); vol += BigInt(s.volume); trades += s.trades; });
    chain = next; block = bn; chainAt = Date.now(); chainError = '';
    totals = { cash: tc.toString(), backing: tb.toString(), locked: tl.toString(), volume: vol.toString(), trades, orders: Number(nextId) - 1 };
  } catch (e) { chainError = e.shortMessage || e.message; }
}
const emptySnap = { bid: 0, ask: 0, last: 0, backing: '0', volume: '0', trades: 0, status: 0, value: 0 };
const snapOf = (id) => chain.get(id) || emptySnap;

// recent trades, read from Trade events
const tape = []; let tapeBlock = 0;
async function refreshTape() {
  if (!book || !block) return;
  try {
    if (!tapeBlock) tapeBlock = Math.max(START_BLOCK, block - +(process.env.LOOKBACK || 20_000));
    while (tapeBlock < block) {
      const to = Math.min(block, tapeBlock + 2000), logs = await book.queryFilter(book.filters.Trade(), tapeBlock + 1, to);
      for (const l of logs) tape.push({ market: Number(l.args.market), price: Number(l.args.price), amount: l.args.amount.toString(), takerIsBid: l.args.takerIsBid, kind: Number(l.args.kind), maker: l.args.maker, taker: l.args.taker, block: l.blockNumber, tx: l.transactionHash });
      tapeBlock = to;
    }
    if (tape.length > 600) tape.splice(0, tape.length - 600);
  } catch (e) { chainError = e.shortMessage || e.message; }
}

// ------------------------------------------------------------------ API views
const config = () => ({ name: 'ECHO', chainId: CHAIN_ID, chainHex: '0x' + CHAIN_ID.toString(16), rpcUrl: process.env.PUBLIC_RPC_URL || RPC_URL, explorer: EXPLORER, network: process.env.NETWORK || (MAINNET ? 'Elysium' : 'Local chain'), gas: 'HYPE',
  book: BOOK, oracle: ORACLE, usdc: K.usdc || '', sink: K.sink || '', feeBps: K.feeBps ?? 0, bond: K.bond || '0', window: K.window || 0, ruling: K.ruling || 0, arbiter: K.arbiter || '',
  mint: MINT, x: X_URL, gh: GH_URL, keeper: keeperAddr, ...(process.env.DEV_KEY && !MAINNET ? { devKey: process.env.DEV_KEY } : {}) });

const outView = (id) => { const d = catalog.outcomes.get(id) || past.get(id) || { id, title: `Outcome ${id}`, sides: ['Yes', 'No'], category: 'Other', expiry: 0 };
  return { id, title: d.title, sides: d.sides, kind: d.kind || 'binary', fallback: !!d.fallback, hl: hlMid(id, 0), live: catalog.outcomes.has(id), ...snapOf(id) }; };
function marketsView() {
  const groups = catalog.groups.map((g) => ({ key: g.key, title: g.title, category: g.category, expiry: g.expiry, question: g.question, outcomes: g.outcomes.map(outView) }));
  // markets used here that Hyperliquid has already settled: shown until everything is redeemed
  const liveIds = new Set(catalog.outcomes.keys());
  const settledList = listed.filter((id) => !liveIds.has(id)).map((id) => { const d = past.get(id); return { key: 'o' + id, title: d ? (d.questionTitle ? d.questionTitle + ': ' : '') + d.title : `Outcome ${id}`, category: d ? d.category : 'Other', expiry: d ? d.expiry : 0, question: null, settled: true, outcomes: [outView(id)] }; });
  return { at: hlAt, midsAt, chainAt, block, hlError, chainError, groups, settled: settledList };
}
const l2Cache = new Map();
async function hlBook(id) {
  const c = l2Cache.get(id); if (c && Date.now() - c.at < 2500) return c.v;
  let v = null; try { const r = await hl({ type: 'l2Book', coin: '#' + id * 10 }, { timeout: 6000 }); if (r && r.levels) v = { bids: r.levels[0].slice(0, 12).map((x) => [Number(x.px), Number(x.sz)]), asks: r.levels[1].slice(0, 12).map((x) => [Number(x.px), Number(x.sz)]) }; } catch {}
  l2Cache.set(id, { at: Date.now(), v }); if (l2Cache.size > 400) l2Cache.clear(); return v;
}
const candleCache = new Map();
async function hlCandles(id) {
  const c = candleCache.get(id); if (c && Date.now() - c.at < 60_000) return c.v;
  let v = []; try { const end = Date.now(), r = await hl({ type: 'candleSnapshot', req: { coin: '#' + id * 10, interval: '15m', startTime: end - 3 * 86400_000, endTime: end } }, { timeout: 8000 }); if (Array.isArray(r)) v = r.map((k) => [k.t, Number(k.c)]); } catch {}
  candleCache.set(id, { at: Date.now(), v }); if (candleCache.size > 400) candleCache.clear(); return v;
}
async function marketView(id) {
  const d = await describe(id);
  const live = catalog.outcomes.has(id), hbP = live ? hlBook(id) : null, cdP = live ? hlCandles(id) : [];
  let bids = null, asks = null, rep = null;
  if (book) { const r = await readMany([[book, 'depth', [id, true, 16]], [book, 'depth', [id, false, 16]], [oracle, 'reports', [id]], [book, 'snapshot', [id, ZERO]]]); [bids, asks, rep] = r; chain.set(id, snapToObj(r[3])); }
  const hb = await hbP, candles = await cdP;
  const lv = (r) => (r ? r[0].map((p, i) => [Number(p), r[1][i].toString()]) : []);
  const group = catalog.groups.find((g) => g.outcomes.includes(id));
  return { ...outView(id), title: d.title, sides: d.sides, rules: d.rules || '', category: d.category, expiry: d.expiry, venue: d.venue || '', questionTitle: d.questionTitle || '', unknown: !!d.unknown,
    hlSide1: hlMid(id, 1), hlBook: hb, candles, bids: lv(bids), asks: lv(asks),
    report: rep ? { status: Number(rep[0]), value: Number(rep[1]), counter: Number(rep[2]), at: Number(rep[3]), reporter: rep[4], challenger: rep[5] } : null,
    siblings: group && group.outcomes.length > 1 ? group.outcomes.map((o) => { const v = outView(o); return { id: o, title: v.title, hl: v.hl, bid: v.bid, ask: v.ask, last: v.last }; }) : [],
    trades: tape.filter((t) => t.market === id).slice(-30).reverse() };
}
const acctCache = new Map();
async function accountView(who) {
  const c = acctCache.get(who); if (c && Date.now() - c.at < 1500) return c.v;
  const usdc = new ethers.Contract(K.usdc, ERC20_ABI, provider);
  await refreshListed(Number(await book.marketCount())); // only markets that have been used can hold a position
  const ids = listed;
  const head = await readMany([[book, 'cash', [who]], [book, 'ordersOf', [who]], [usdc, 'balanceOf', [who]], [usdc, 'allowance', [who, BOOK]], [oracle, 'owed', [who]], ...ids.map((id) => [book, 'snapshot', [id, who]])]);
  const orderIds = [...head[1]].map(Number), os = await readMany(orderIds.map((id) => [book, 'orders', [id]]));
  const positions = [];
  for (let i = 0; i < ids.length; i++) { const r = head[5 + i]; if (r[8] > 0n || r[9] > 0n) { const d = await describe(ids[i]); positions.push({ id: ids[i], title: (d.questionTitle ? d.questionTitle + ': ' : '') + d.title, sides: d.sides, side0: r[8].toString(), side1: r[9].toString(), status: Number(r[6]), value: Number(r[7]), bid: Number(r[0]), ask: Number(r[1]), last: Number(r[2]), hl: hlMid(ids[i], 0) }); } }
  const orders = [];
  for (let i = 0; i < orderIds.length; i++) { const o = os[i], d = await describe(Number(o[5])); orders.push({ id: orderIds[i], market: Number(o[5]), title: (d.questionTitle ? d.questionTitle + ': ' : '') + d.title, sides: d.sides, amount: o[1].toString(), price: Number(o[2]), isBid: o[3], shares: o[4] }); }
  const v = { address: who, cash: head[0].toString(), wallet: head[2].toString(), allowance: head[3].toString(), owed: head[4].toString(), positions, orders };
  acctCache.set(who, { at: Date.now(), v }); if (acctCache.size > 2000) acctCache.clear(); return v;
}
const statsView = () => ({ live: !!book && !!chainAt, block, markets: catalog.outcomes.size, questions: catalog.groups.filter((g) => g.question !== null).length, used: listed.length, ...totals, hlAt, chainAt, keeper: !!keeper });

// ------------------------------------------------------------------ keeper: carry Hyperliquid settlements onto the chain
// The keeper key posts bonds and pays gas. It never holds user funds. Without it the site still works and anyone
// can report, challenge and finalize straight on the oracle contract.
const keeper = process.env.KEEPER_KEY && oracle ? new ethers.NonceManager(new ethers.Wallet(process.env.KEEPER_KEY, provider)) : null;
const keeperAddr = keeper ? await keeper.getAddress() : '';
const arbiterKey = process.env.ARBITER_KEY && oracle ? new ethers.NonceManager(new ethers.Wallet(process.env.ARBITER_KEY, provider)) : null;
const keeperLog = [];
const note = (m) => { log('[keeper]', m); keeperLog.push({ at: Date.now(), m }); if (keeperLog.length > 100) keeperLog.shift(); };
const sendTx = async (signer, c, fn, args) => { try { const tx = await c.connect(signer)[fn](...args); await tx.wait(); return true; } catch (e) { signer.reset?.(); note(`${fn}(${args.join(', ')}) failed: ${e.shortMessage || e.reason || e.message}`); return false; } };
let approved = false;
async function keeperRun() {
  if (!keeper && !arbiterKey) return;
  await readFixed();
  const now = (await provider.getBlock('latest')).timestamp, liveIds = new Set(catalog.outcomes.keys()); // chain time, the clock the oracle uses
  // only markets somebody has used here need a result
  for (const id of listed) {
    const s = snapOf(id); if (s.status === 3) continue;
    // while Hyperliquid still lists the outcome as live it has not settled; a report made anyway is premature
    const truth = hlAt && liveIds.has(id) ? null : await hlSettled(id).catch(() => undefined);
    if (truth === undefined) continue; // Hyperliquid did not answer: do nothing
    // the cached snapshot can be a few seconds old: act only on what the oracle says right now
    const r = await oracle.reports(id), status = Number(r[0]), value = Number(r[1]), at = Number(r[3]);
    if (status === 3) continue;
    if (status === 0) {
      if (!truth || !keeper) continue;
      if (!approved) { const usdc = new ethers.Contract(K.usdc, ERC20_ABI, provider); if ((await usdc.allowance(keeperAddr, ORACLE)) < BigInt(K.bond)) await sendTx(keeper, usdc, 'approve', [ORACLE, ethers.MaxUint256]); approved = true; }
      if (await sendTx(keeper, oracle, 'report', [id, truth.value])) note(`reported outcome ${id} = ${truth.value / 1e6} (${truth.details || 'settled on Hyperliquid'})`);
      continue;
    }
    if (status === 1) {
      const right = truth && truth.value === value;
      if (right) { if (now >= at + K.window && (keeper || arbiterKey) && (await sendTx(keeper || arbiterKey, oracle, 'finalize', [id]))) note(`finalized outcome ${id} = ${value / 1e6}`); }
      else if (keeper && now < at + K.window && r[4].toLowerCase() !== keeperAddr.toLowerCase()) {
        // a report that does not match Hyperliquid: challenge it with Hyperliquid's value (any other value if it has not settled)
        const counter = truth ? truth.value : value === 500_000 ? 0 : 500_000;
        if (!approved) { const usdc = new ethers.Contract(K.usdc, ERC20_ABI, provider); if ((await usdc.allowance(keeperAddr, ORACLE)) < BigInt(K.bond)) await sendTx(keeper, usdc, 'approve', [ORACLE, ethers.MaxUint256]); approved = true; }
        if (await sendTx(keeper, oracle, 'challenge', [id, counter])) note(`challenged a wrong report on outcome ${id}: reported ${value / 1e6}, Hyperliquid says ${truth ? truth.value / 1e6 : 'not settled'}`);
      }
    } else if (status === 2 && arbiterKey && now < at + K.ruling) {
      if (truth) { if (await sendTx(arbiterKey, oracle, 'rule', [id, truth.value])) note(`ruled outcome ${id} = ${truth.value / 1e6}`); }
      else if (await sendTx(arbiterKey, oracle, 'dismiss', [id])) note(`dismissed a premature report on outcome ${id}`);
    } else if (status === 2 && now >= at + K.ruling && keeper) { if (await sendTx(keeper, oracle, 'timeout', [id])) note(`outcome ${id} timed out at one half`); }
  }
  if (keeper) { try { if ((await oracle.owed(keeperAddr)) > 0n && (await sendTx(keeper, oracle, 'collect', []))) note('collected returned bonds'); } catch {} }
}

// ------------------------------------------------------------------ loops
const every = (fn, ms) => { let busy = false; const run = async () => { if (busy) return; busy = true; try { await fn(); } catch (e) { log(fn.name, 'failed:', e.shortMessage || e.message); } busy = false; }; setInterval(run, ms); return run(); };
await every(refreshCatalog, +(process.env.HL_META_MS || 60_000));
every(refreshMids, +(process.env.HL_MIDS_MS || 5000));
await every(async function chainLoop() { await refreshChain(); await refreshTape(); }, +(process.env.CHAIN_MS || (MAINNET ? 20_000 : 2500)));
if (keeper || arbiterKey) every(keeperRun, +(process.env.KEEPER_MS || (MAINNET ? 60_000 : 4000)));

// ------------------------------------------------------------------ http
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const PAGES = { '/': 'index.html', '/markets': 'markets.html', '/market': 'market.html', '/portfolio': 'portfolio.html', '/edge': 'edge.html', '/docs': 'docs.html' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const needBook = (res) => { if (book && K.done) return false; json(res, 503, { error: book ? 'the chain is not answering yet' : 'contracts are not deployed on this chain yet' }); return true; };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), u = url.pathname;
  try {
    if (u === '/api/config') return json(res, 200, config());
    if (u === '/api/stats') return json(res, 200, statsView());
    if (u === '/api/markets') return json(res, 200, marketsView());
    if (u === '/api/trades') return json(res, 200, tape.slice(-60).reverse().map((t) => ({ ...t, title: (catalog.outcomes.get(t.market) || past.get(t.market) || {}).title || `Outcome ${t.market}` })));
    if (u === '/api/keeper') return json(res, 200, { address: keeperAddr, arbiter: !!arbiterKey, log: keeperLog.slice(-40).reverse() });
    let m;
    if ((m = /^\/api\/market\/(\d{1,12})$/.exec(u))) return json(res, 200, await marketView(Number(m[1])));
    if ((m = /^\/api\/account\/(0x[0-9a-fA-F]{40})$/.exec(u))) { if (needBook(res)) return; return json(res, 200, await accountView(ethers.getAddress(m[1].toLowerCase()))); }
    if (u.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    const rel = PAGES[u] || u.slice(1), file = path.normalize(path.join(CLIENT, rel));
    if (!file.startsWith(CLIENT)) { res.writeHead(403); return res.end(); }
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': file.includes('vendor') ? 'public, max-age=86400' : 'no-cache' }); res.end(data);
  } catch (e) {
    if (u.startsWith('/api/')) return json(res, 500, { error: e.shortMessage || e.message });
    try { const data = await readFile(path.join(CLIENT, '404.html')); res.writeHead(404, { 'content-type': TYPES['.html'] }); res.end(data); } catch { res.writeHead(404); res.end('not found'); }
  }
}).listen(PORT, () => log(`ECHO on :${PORT} · chain ${CHAIN_ID} · book ${BOOK || 'not set'} · oracle ${ORACLE || 'not set'} · keeper ${keeperAddr || 'off'} · ${catalog.outcomes.size} outcomes mirrored`));
