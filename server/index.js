// ECHO server: serves the site, mirrors Hyperliquid's outcome list and prices, reads the book and the oracle
// from the chain, and (optionally) runs the keeper that carries Hyperliquid settlements onto the chain.
// It holds no user funds and keeps no ledger: balances, orders and results all come from the contracts.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { ERC20_ABI, BOOK_ABI, ORACLE_ABI, ACCOUNT_ABI, QFACTORY_ABI, ACCOUNT_CODEHASH } from '../client/abi.js';
import { hl, buildCatalog, describeOutcome, describeQuestion, settled as hlSettled } from './hl.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), CLIENT = path.join(ROOT, 'client');
const PORT = +(process.env.PORT || 8372);
const CHAIN_ID = +(process.env.CHAIN_ID || 99901), MAINNET = CHAIN_ID === 99901;
const RPC_URL = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
const EXPLORER = process.env.EXPLORER || 'https://elysium.kinetiq.xyz/explorer';
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(a || '');
const dep = (() => { const f = path.join(ROOT, 'deployments', CHAIN_ID + '.json'); try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; } })();
const pick = (env, key) => (isAddr(process.env[env]) ? process.env[env] : dep[key] || '');
const BOOK = pick('BOOK_ADDR', 'book'), ORACLE = pick('ORACLE_ADDR', 'oracle'), QFACTORY = pick('QFACTORY_ADDR', 'qfactory');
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
  book: BOOK, oracle: ORACLE, qfactory: QFACTORY, usdc: K.usdc || '', sink: K.sink || '', feeBps: K.feeBps ?? 0, bond: K.bond || '0', window: K.window || 0, ruling: K.ruling || 0, arbiter: K.arbiter || '',
  mint: MINT, x: X_URL, gh: GH_URL, keeper: keeperAddr, relay: relayAddr, ...(process.env.DEV_KEY && !MAINNET ? { devKey: process.env.DEV_KEY } : {}) });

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
const statsView = () => ({ live: !!book && !!chainAt, block, markets: catalog.outcomes.size, questions: catalog.groups.filter((g) => g.question !== null).length, used: listed.length, ...totals, hlAt, chainAt, keeper: !!keeper, relayed, agentCalls: mcpCalls, agentTools: MCP_TOOLS.length });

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

// ------------------------------------------------------------------ relay: carry a quantum-safe account's signed calls onto the chain
// The relay pays gas and nothing else. An account obeys only its own one-time keys, so the relay cannot change,
// reorder or invent a call, and any wallet can carry the same signed calls if the relay is down.
const relayer = QFACTORY && book ? (process.env.RELAYER_KEY ? new ethers.NonceManager(new ethers.Wallet(process.env.RELAYER_KEY, provider)) : keeper) : null;
const relayAddr = relayer ? await relayer.getAddress() : '';
const factoryC = QFACTORY ? new ethers.Contract(QFACTORY, QFACTORY_ABI, provider) : null;
const RL = { perMin: +(process.env.RELAY_PER_MIN || 10), perDay: +(process.env.RELAY_PER_DAY || 400), creates: +(process.env.RELAY_CREATES_PER_DAY || 6), all: +(process.env.RELAY_ALL_PER_MIN || 90) };
const hits = new Map(), known = new Set(), sentBy = new Map(); let relayed = 0;
const allow = (key, max, ms) => { const now = Date.now(), a = (hits.get(key) || []).filter((t) => now - t < ms); if (a.length >= max) { hits.set(key, a); return false; } a.push(now); hits.set(key, a); if (hits.size > 20000) hits.clear(); return true; };
const bad = (m, code = 400) => { throw Object.assign(new Error(m), { http: code }); };
const isH32 = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);
const relayOn = () => (relayer ? true : bad('the relay is not running on this server; any wallet can carry the same signed calls', 503));
async function qAccount(address) {
  if (!known.has(address)) { const code = await provider.getCode(address); if (code === '0x') bad('there is no account at that address'); if (ethers.keccak256(code) !== ACCOUNT_CODEHASH) bad('that address is not an ECHO quantum-safe account'); known.add(address); }
  const c = new ethers.Contract(address, ACCOUNT_ABI, provider), [next, epoch, height] = (await Promise.all([c.next(), c.epoch(), c.height()])).map(Number);
  return { c, next, epoch, height, left: 2 ** height - next };
}
const cleanCalls = (account, calls) => { if (!Array.isArray(calls) || !calls.length || calls.length > 6) bad('send between one and six calls');
  const open = new Set([BOOK, ORACLE, K.usdc, account].map((x) => String(x).toLowerCase()));
  return calls.map((c) => { if (!isAddr(c?.to) || typeof c.data !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(c.data) || c.data.length > 4098) bad('each call needs a "to" address and hex "data"');
    if (!open.has(c.to.toLowerCase())) bad('the relay only carries calls to the book, the oracle, USDC and the account itself'); return { to: ethers.getAddress(c.to.toLowerCase()), data: c.data.toLowerCase() }; }); };
const qDigest = (account, epoch, index, calls) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'address', 'uint32', 'uint32', 'tuple(address to, bytes data)[]'], [CHAIN_ID, account, epoch, index, calls]));
async function relayCreate(b, ip) {
  relayOn(); const height = Number(b.height); if (!isH32(b.root) || !Number.isInteger(height) || height < 3 || height > 16) bad('root must be 32 bytes of hex and height a whole number from 3 to 16');
  const address = await factoryC.addressOf(b.root, height);
  if ((await provider.getCode(address)) !== '0x') return { address, existed: true };
  if (!allow('c:' + ip, RL.creates, 86400e3)) bad('that is enough new accounts from one place for today', 429);
  if (!allow('all', RL.all, 60e3)) bad('the relay is busy; try again in a minute', 429);
  try { const tx = await factoryC.connect(relayer).create(b.root, height); relayed++; return { address, hash: tx.hash }; } catch (e) { relayer.reset?.(); throw e; }
}
async function relayExecute(b) {
  relayOn(); const account = isAddr(b.account) ? ethers.getAddress(b.account.toLowerCase()) : bad('account must be a 0x address'), calls = cleanCalls(account, b.calls);
  if (!Array.isArray(b.sig) || b.sig.length !== 67 || !b.sig.every(isH32)) bad('sig must be the 67 hashes of a one-time signature');
  if (!Array.isArray(b.path) || b.path.length > 20 || !b.path.every(isH32)) bad('path must be the Merkle path of the key');
  const a = await qAccount(account), id = account + ':' + a.epoch + ':' + a.next, was = sentBy.get(id);
  if (was && Date.now() - was.at < 120e3) return { hash: was.hash, epoch: a.epoch, index: a.next, again: true };
  if (!allow('a:' + account, RL.perMin, 60e3) || !allow('d:' + account, RL.perDay, 86400e3)) bad('this account is sending faster than the relay carries; try again in a minute', 429);
  if (!allow('all', RL.all, 60e3)) bad('the relay is busy; try again in a minute', 429);
  // a generous, fixed gas limit: unused gas costs nothing, and the dry run below runs under the same limit
  const gasLimit = 600000n + BigInt(a.height) * 9000n + BigInt(calls.length) * 900000n; let fine;
  try { fine = await a.c.execute.staticCall(calls, b.sig, b.path, { from: relayAddr, gasLimit }); } catch (e) { bad('the account refused that signature: ' + (e.reason || e.revert?.args?.[0] || 'it does not match key ' + a.next + ' of set ' + a.epoch)); }
  if (!fine) bad('those calls would fail inside the account, so nothing was sent and no key was spent');
  try { const tx = await a.c.connect(relayer).execute(calls, b.sig, b.path, { gasLimit }); sentBy.set(id, { hash: tx.hash, at: Date.now() }); if (sentBy.size > 5000) sentBy.clear(); relayed++; return { hash: tx.hash, epoch: a.epoch, index: a.next }; }
  catch (e) { relayer.reset?.(); throw e; }
}
async function relayHttp(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'POST { op: "create", root, height } or { op: "execute", account, calls, sig, path }', relay: relayAddr });
  let raw = ''; for await (const c of req) { raw += c; if (raw.length > 40000) return json(res, 413, { error: 'too large' }); }
  let b; try { b = JSON.parse(raw); } catch { return json(res, 400, { error: 'send JSON' }); }
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try { return json(res, 200, b.op === 'create' ? await relayCreate(b, ip) : b.op === 'execute' ? await relayExecute(b) : bad('op must be create or execute')); }
  catch (e) { return json(res, e.http || 502, { error: e.http ? e.message : 'the chain did not take it: ' + (e.shortMessage || e.message) }); }
}

// ------------------------------------------------------------------ agents: the same data and the same orders as the app, as MCP tools
// Streamable HTTP, JSON responses. The build_* tools return unsigned transactions; the agent signs them with its own key.
const erc20I = new ethers.Interface(ERC20_ABI), U6 = (v) => (Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
const fail = (m) => { throw new Error(m); };
const argAddr = (a) => (isAddr(a) ? ethers.getAddress(a.toLowerCase()) : fail('address must be a 0x address'));
const argId = (v) => { const id = Number(v); return Number.isInteger(id) && id > 0 ? id : fail('market must be a Hyperliquid outcome id'); };
const ready = () => (book && K.done ? true : fail(book ? 'the chain is not answering yet' : 'the contracts are not deployed on this chain yet'));
const txOut = (who, txs, summary) => ({ chainId: CHAIN_ID, from: who || undefined, transactions: txs.map((t) => ({ ...t, value: '0x0', chainId: CHAIN_ID })), summary, next: 'Sign and send these in order with the key for the trading address. ECHO never sees a key.' });
const row = (g, o) => ({ id: o.id, title: g.outcomes.length > 1 ? g.title + ': ' + o.title : g.title, category: g.category, ends: g.expiry ? new Date(g.expiry).toISOString() : null, sides: o.sides,
  hyperliquid_cents: o.hl === null ? null : +(o.hl * 100).toFixed(2), best_bid_cents: o.bid ? o.bid / 10 : null, best_offer_cents: o.ask ? o.ask / 10 : null, traded_usdc: +U6(o.volume).replace(/,/g, '') });
const allRows = () => catalog.groups.flatMap((g) => g.outcomes.map(outView).filter((o) => !o.fallback).map((o) => [g, o]));
function edgeRows() {
  const out = [], bps = K.feeBps ?? 100;
  for (const [g, o] of allRows()) { if (o.status || o.hl === null) continue;
    for (const side of [0, 1]) { const px = side === 0 ? o.ask : o.bid ? 1000 - o.bid : 0; if (!px) continue;
      const ref = (side === 0 ? o.hl : 1 - o.hl) * 1000, fee = (Math.min(px, 1000 - px) * bps) / 10000;
      out.push({ market: o.id, title: row(g, o).title, buy: o.sides[side], side: side === 0 ? 'yes' : 'no', price_here_cents: px / 10, hyperliquid_cents: +(ref / 10).toFixed(2), fee_cents: +(fee / 10).toFixed(3), gap_after_fee_cents: +((ref - px - fee) / 10).toFixed(3) }); } }
  return out.sort((a, b) => b.gap_after_fee_cents - a.gap_after_fee_cents);
}
const P = { market: { type: 'integer', description: 'Hyperliquid outcome id. The same id is the market on ECHO.' }, address: { type: 'string', description: 'The trading address (0x…). Only used to read balances; never a key.' } };
const MCP_TOOLS = [
  { name: 'search_markets', description: "List outcome markets mirrored from Hyperliquid, with Hyperliquid's price and the best bid and offer in ECHO's onchain book.", props: { query: { type: 'string', description: 'Words to look for in the title.' }, category: { type: 'string' }, has_book: { type: 'boolean', description: 'Only markets with orders resting on ECHO.' }, limit: { type: 'integer', description: 'At most 100. Default 20.' } }, req: [],
    run: (a) => { const q = String(a.query || '').toLowerCase(), cat = String(a.category || '').toLowerCase(); const r = allRows().map(([g, o]) => row(g, o)).filter((m) => (!q || m.title.toLowerCase().includes(q)) && (!cat || m.category.toLowerCase() === cat) && (!a.has_book || m.best_bid_cents || m.best_offer_cents)); return { count: r.length, markets: r.slice(0, Math.min(100, Math.max(1, +a.limit || 20))) }; } },
  { name: 'get_market', description: "One market in full: rules, expiry, ECHO's order book, Hyperliquid's order book for the same outcome, recent trades and settlement status. Book prices are for the first side (usually Yes); the other side costs 100 minus that.", props: { market: P.market }, req: ['market'],
    run: async (a) => { const m = await marketView(argId(a.market)), lv = (x) => x.map(([p, n]) => ({ price_cents: p / 10, shares: Number(n) / 1e6 }));
      return { id: m.id, title: (m.questionTitle ? m.questionTitle + ': ' : '') + m.title, sides: m.sides, category: m.category, ends: m.expiry ? new Date(m.expiry).toISOString() : null, rules: m.rules, live_on_hyperliquid: m.live, hyperliquid_cents: m.hl === null ? null : +(m.hl * 100).toFixed(2),
        book: { bids: lv(m.bids), offers: lv(m.asks) }, hyperliquid_book: m.hlBook ? { bids: m.hlBook.bids.slice(0, 8).map(([p, n]) => ({ price_cents: +(p * 100).toFixed(2), shares: n })), offers: m.hlBook.asks.slice(0, 8).map(([p, n]) => ({ price_cents: +(p * 100).toFixed(2), shares: n })) } : null,
        settlement: ['open', 'reported', 'challenged', 'final'][m.report ? m.report.status : 0], traded_usdc: Number(m.volume) / 1e6, recent_trades: m.trades.slice(0, 10).map((t) => ({ price_cents: t.price / 10, shares: Number(t.amount) / 1e6, block: t.block, tx: t.tx })) }; } },
  { name: 'get_edge', description: "Every side that can be bought on ECHO, ranked by the gap to Hyperliquid's mid price for the same outcome after the taker fee. Positive means cheaper on ECHO.", props: { limit: { type: 'integer', description: 'At most 100. Default 15.' }, only_cheaper: { type: 'boolean' } }, req: [],
    run: (a) => { const r = edgeRows().filter((x) => !a.only_cheaper || x.gap_after_fee_cents > 0); return { count: r.length, sides: r.slice(0, Math.min(100, Math.max(1, +a.limit || 15))) }; } },
  { name: 'get_account', description: 'Balances, shares and resting orders of an address, read from the book contract.', props: { address: P.address }, req: ['address'],
    run: async (a) => { ready(); const v = await accountView(argAddr(a.address)); return { address: v.address, usdc_in_book: Number(v.cash) / 1e6, usdc_in_wallet: Number(v.wallet) / 1e6, usdc_allowance_to_book: Number(v.allowance) / 1e6,
      positions: v.positions.map((p) => ({ market: p.id, title: p.title, [p.sides[0]]: Number(p.side0) / 1e6, [p.sides[1]]: Number(p.side1) / 1e6, settlement: ['open', 'reported', 'challenged', 'final'][p.status] })),
      orders: v.orders.map((o) => { const side = o.shares ? (o.isBid ? 1 : 0) : o.isBid ? 0 : 1; return { order_id: o.id, market: o.market, title: o.title, action: o.shares ? 'sell' : 'buy', side: o.sides[side], price_cents: (side === 0 ? o.price : 1000 - o.price) / 10, shares: Number(o.amount) / 1e6 }; }) }; } },
  { name: 'build_order', description: 'Build the unsigned transactions for a limit order: a USDC approval when one is needed, then the order. An order that crosses the book fills at once at the resting price; the rest waits in the book unless fill_now_only is set.', props: { address: P.address, market: P.market, side: { type: 'string', enum: ['yes', 'no'], description: 'yes is the first side of the market, no is the second.' }, action: { type: 'string', enum: ['buy', 'sell'] }, price_cents: { type: 'number', description: 'Limit price for that side, 0.1 to 99.9.' }, shares: { type: 'number', description: 'At least 1, in steps of 0.001. Each share pays 1 USDC if its side wins.' }, fill_now_only: { type: 'boolean' } }, req: ['address', 'market', 'side', 'action', 'price_cents', 'shares'],
    run: async (a) => { ready(); const who = argAddr(a.address), id = argId(a.market); if (!catalog.outcomes.has(id)) fail('that outcome is not live on Hyperliquid');
      if (snapOf(id).status) fail('that market is settling: a result has been reported, so trading is closed');
      const side = a.side === 'yes' ? 0 : a.side === 'no' ? 1 : fail('side must be yes or no'), sell = a.action === 'sell' ? true : a.action === 'buy' ? false : fail('action must be buy or sell');
      const q = Math.round(Number(a.price_cents) * 10), n = Number(a.shares); if (!(q >= 1 && q <= 999)) fail('price_cents must be between 0.1 and 99.9'); if (!(n >= 1)) fail('shares must be at least 1');
      const units = BigInt(Math.round(n * 1000)) * 1000n, flags = a.fill_now_only ? 1 : 0, price = side === 0 ? q : 1000 - q, name = catalog.outcomes.get(id).sides[side], acct = await accountView(who), txs = [];
      const cost = (units * BigInt(q)) / 1000n, fee = (units * BigInt(Math.min(q, 1000 - q)) * BigInt(K.feeBps)) / 10_000_000n;
      if (!sell) { const short = cost + fee - BigInt(acct.cash);
        if (short > 0n) { if (BigInt(acct.wallet) < short) fail(`the address needs ${U6(short - BigInt(acct.wallet))} more USDC`); if (BigInt(acct.allowance) < short) txs.push({ to: K.usdc, data: erc20I.encodeFunctionData('approve', [BOOK, short]), description: `Approve ${U6(short)} USDC to the book` }); }
        txs.push({ to: BOOK, data: book.interface.encodeFunctionData('place', [id, side === 0, false, price, units, flags, 40]), description: `Buy ${U6(units)} ${name} at ${q / 10}¢` });
      } else { const p = acct.positions.find((x) => x.id === id), have = p ? BigInt(side === 0 ? p.side0 : p.side1) : 0n; if (have < units) fail(`the address holds ${U6(have)} ${name} shares`);
        txs.push({ to: BOOK, data: book.interface.encodeFunctionData('place', [id, side === 1, true, price, units, flags, 40]), description: `Sell ${U6(units)} ${name} at ${q / 10}¢` }); }
      return txOut(who, txs, { market: id, action: a.action, side: name, price_cents: q / 10, shares: Number(units) / 1e6, [sell ? 'receives_usdc' : 'pays_usdc']: Number(cost) / 1e6, fee_at_most_usdc: Number(fee) / 1e6, pays_if_it_wins_usdc: Number(units) / 1e6 }); } },
  { name: 'build_cancel', description: 'Build the unsigned transaction that cancels one or more resting orders. The locked USDC or shares return to the address.', props: { order_ids: { type: 'array', items: { type: 'integer' } } }, req: ['order_ids'],
    run: (a) => { ready(); const ids = (Array.isArray(a.order_ids) ? a.order_ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0); if (!ids.length) fail('order_ids must list at least one order id');
      return txOut('', [{ to: BOOK, data: ids.length === 1 ? book.interface.encodeFunctionData('cancel', [ids[0]]) : book.interface.encodeFunctionData('cancelMany', [ids]), description: `Cancel order${ids.length > 1 ? 's' : ''} ${ids.join(', ')}` }], { cancels: ids }); } },
  { name: 'build_redeem', description: 'Build the unsigned transaction that turns every share of a final market into USDC in the book balance.', props: { market: P.market }, req: ['market'],
    run: (a) => { ready(); const id = argId(a.market); if (snapOf(id).status !== 3) fail('that market has no final result yet'); return txOut('', [{ to: BOOK, data: book.interface.encodeFunctionData('redeem', [id]), description: `Redeem market ${id}` }], { redeems: id }); } },
  { name: 'build_withdraw', description: 'Build the unsigned transaction that sends USDC from the book balance to the wallet.', props: { amount_usdc: { type: 'number' } }, req: ['amount_usdc'],
    run: (a) => { ready(); const v = Number(a.amount_usdc); if (!(v > 0)) fail('amount_usdc must be more than zero'); return txOut('', [{ to: BOOK, data: book.interface.encodeFunctionData('withdraw', [BigInt(Math.round(v * 1e6))]), description: `Withdraw ${v} USDC` }], { withdraws_usdc: v }); } },
  { name: 'get_quantum_account', description: "The state of a quantum-safe account: which one-time key signs next, how many are left, and, when transactions are given, the exact 32-byte message that key must sign for them. A quantum-safe account is a contract owned by a Merkle root of Winternitz one-time keys; it needs no wallet, because ECHO's relay pays the gas.", props: { address: P.address, transactions: { type: 'array', description: 'Optional. The transactions from a build_* tool, as { to, data }.', items: { type: 'object' } } }, req: ['address'],
    run: async (a) => { const who = argAddr(a.address), s = await qAccount(who), out = { address: who, chainId: CHAIN_ID, key_set: s.epoch, next_key: s.next, keys_in_set: 2 ** s.height, keys_left: s.left, tree_height: s.height, relay: relayAddr || null, signature: 'Winternitz, w=16, keccak256, 67 chains (64 message digits and 3 checksum digits). The last key of a set can only install the next set.' };
      if (a.transactions) { const calls = cleanCalls(who, a.transactions); out.calls = calls; out.message = qDigest(who, s.epoch, s.next, calls); out.next = 'Sign "message" with key ' + s.next + ' of set ' + s.epoch + ', then pass calls, sig and path to relay_quantum_calls.'; }
      return out; } },
  { name: 'create_quantum_account', description: 'Create a quantum-safe account from the Merkle root of a set of one-time keys. The relay pays the gas, so no wallet is needed. Send USDC to the returned address to fund it.', props: { root: { type: 'string', description: 'Merkle root of the key set, 32 bytes of hex.' }, height: { type: 'integer', description: 'Depth of the tree: the set holds 2^height keys. 8 gives 256.' } }, req: ['root', 'height'],
    run: async (a) => { const r = await relayCreate(a, 'mcp'); return { ...r, chainId: CHAIN_ID, fund: 'Send USDC on Elysium to ' + r.address + '. Only its one-time keys can move it from there.' }; } },
  { name: 'relay_quantum_calls', description: "Send calls signed by a quantum-safe account's next one-time key. The relay checks the signature against the account, dry-runs the calls, pays the gas and returns the transaction hash. Calls that would fail are refused before a key is spent.", props: { account: P.address, calls: { type: 'array', items: { type: 'object' }, description: 'The calls that were signed, as { to, data }.' }, sig: { type: 'array', items: { type: 'string' }, description: '67 hashes.' }, path: { type: 'array', items: { type: 'string' }, description: 'Merkle path of the key, bottom up.' } }, req: ['account', 'calls', 'sig', 'path'],
    run: (a) => relayExecute(a) },
];
const MCP_LIST = MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object', properties: t.props, required: t.req, additionalProperties: false } }));
let mcpCalls = 0;
async function mcpOne(m) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'invalid request' } };
  if (m.id === undefined || m.id === null) return null; // a notification: nothing to answer
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') return ok({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' }, instructions: "ECHO is an onchain order book on Elysium that mirrors Hyperliquid's HIP-4 outcome markets under the same outcome ids. Read with search_markets, get_market, get_edge and get_account. The build_* tools return unsigned transactions for the agent to sign with its own key; ECHO holds no keys and no funds. An agent with no wallet can trade from a quantum-safe account: create_quantum_account, get_quantum_account and relay_quantum_calls." });
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: MCP_LIST });
  if (m.method === 'tools/call') { const t = MCP_TOOLS.find((x) => x.name === m.params?.name); if (!t) return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } };
    mcpCalls++; try { return ok({ content: [{ type: 'text', text: JSON.stringify(await t.run(m.params.arguments || {}), null, 2) }] }); } catch (e) { return ok({ content: [{ type: 'text', text: e.shortMessage || e.message }], isError: true }); } }
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } };
}
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, accept, mcp-session-id, mcp-protocol-version', 'cache-control': 'no-store' };
async function mcpHttp(req, res) {
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method !== 'POST') { res.writeHead(405, { ...CORS, allow: 'POST, OPTIONS', 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'POST JSON-RPC 2.0 messages to this address', tools: MCP_LIST.map((t) => t.name) })); }
  let raw = ''; for await (const c of req) { raw += c; if (raw.length > 65536) { res.writeHead(413, CORS); return res.end(); } }
  let body; try { body = JSON.parse(raw); } catch { res.writeHead(400, { ...CORS, 'content-type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); }
  const out = Array.isArray(body) ? (await Promise.all(body.slice(0, 20).map(mcpOne))).filter(Boolean) : await mcpOne(body);
  if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202, CORS); return res.end(); }
  res.writeHead(200, { ...CORS, 'content-type': 'application/json' }); res.end(JSON.stringify(out));
}

// ------------------------------------------------------------------ http
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const PAGES = { '/': 'index.html', '/markets': 'markets.html', '/market': 'market.html', '/portfolio': 'portfolio.html', '/edge': 'edge.html', '/agents': 'agents.html', '/quantum': 'quantum.html', '/docs': 'docs.html' };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const needBook = (res) => { if (book && K.done) return false; json(res, 503, { error: book ? 'the chain is not answering yet' : 'contracts are not deployed on this chain yet' }); return true; };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), u = url.pathname;
  try {
    if (u === '/mcp') return await mcpHttp(req, res);
    if (u === '/api/relay') return await relayHttp(req, res);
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
