// Agent path, end to end on a local chain with Hyperliquid's live data: an MCP client lists the tools, finds a market
// with a book, asks for an order, signs the returned transactions with its own key and reads the position back.
//   node test/agent.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), PORT = process.env.PORT || '8492', BASE = 'http://localhost:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; const ok = (c, m) => { if (!c) throw new Error('FAILED: ' + m); n++; };
let rid = 0;
const post = (body) => fetch(BASE + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const rpc = async (method, params) => (await post({ jsonrpc: '2.0', id: ++rid, method, params })).json();
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return { err: !!r.result.isError, text: r.result.content[0].text, json: r.result.isError ? null : JSON.parse(r.result.content[0].text) }; };

const stack = spawn(process.execPath, [path.join(ROOT, '_dev', 'dev.mjs')], { env: { ...process.env, PORT }, stdio: 'ignore' });
try {
  let market = null;
  for (let i = 0; i < 120 && !market; i++) { await sleep(2000); try { const r = await call('search_markets', { has_book: true, limit: 50 }); market = r.json.markets.find((m) => m.best_offer_cents && m.best_bid_cents && m.best_offer_cents > 10 && m.best_offer_cents < 90 && new Date(m.ends) > Date.now() + 3600e3) || null; } catch {} }
  ok(market, 'a market with a two-sided book came up');

  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  ok(init.result.serverInfo.name === 'echo' && init.result.capabilities.tools, 'initialize answers');
  ok((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status === 202, 'a notification gets 202');
  const list = (await rpc('tools/list')).result.tools;
  ok(list.length === 11 && list.every((t) => t.inputSchema.type === 'object' && t.description.length > 20), 'eleven described tools');
  ok((await rpc('nope')).error.code === -32601, 'unknown method is refused');
  ok((await rpc('tools/call', { name: 'nope' })).error.code === -32602, 'unknown tool is refused');
  ok((await (await post([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }])).json()).length === 2, 'a batch is answered');
  ok((await fetch(BASE + '/mcp')).status === 405, 'GET is refused');

  const cfg = await (await fetch(BASE + '/api/config')).json(), provider = new ethers.JsonRpcProvider(cfg.rpcUrl, cfg.chainId, { staticNetwork: true });
  const agent = new ethers.NonceManager(new ethers.Wallet(cfg.devKey, provider)), who = await agent.getAddress();

  const mk = await call('get_market', { market: market.id });
  ok(mk.json.book.offers.length && mk.json.sides.length === 2, 'get_market returns the book');
  const edge = await call('get_edge', { limit: 5 });
  ok(edge.json.sides.length && 'gap_after_fee_cents' in edge.json.sides[0], 'get_edge ranks sides');
  const before = await call('get_account', { address: who });
  ok(before.json.usdc_in_wallet === 25000 && !before.json.positions.length, 'the agent starts with 25,000 USDC and no shares');

  ok((await call('build_order', { address: who, market: market.id, side: 'maybe', action: 'buy', price_cents: 50, shares: 10 })).err, 'a bad side is refused');
  ok((await call('build_order', { address: who, market: market.id, side: 'yes', action: 'buy', price_cents: 100, shares: 10 })).err, 'a bad price is refused');
  ok((await call('build_order', { address: who, market: market.id, side: 'yes', action: 'sell', price_cents: 50, shares: 10 })).err, 'selling shares it does not hold is refused');
  ok((await call('build_order', { address: who, market: market.id, side: 'yes', action: 'buy', price_cents: 99, shares: 1e7 })).err, 'an order it cannot pay for is refused');

  const px = mk.json.book.offers[0].price_cents, order = await call('build_order', { address: who, market: market.id, side: 'yes', action: 'buy', price_cents: px, shares: 100 });
  ok(!order.err && order.json.transactions.length === 2 && order.json.transactions[1].to === cfg.book, 'buy returns an approval and the order');
  for (const t of order.json.transactions) await (await agent.sendTransaction({ to: t.to, data: t.data })).wait();
  await sleep(2500);
  const after = await call('get_account', { address: who }), pos = after.json.positions.find((p) => p.market === market.id);
  ok(pos && pos[mk.json.sides[0]] === 100, 'the agent holds 100 shares after signing');

  const rest = await call('build_order', { address: who, market: market.id, side: 'yes', action: 'buy', price_cents: 1, shares: 50 });
  for (const t of rest.json.transactions) await (await agent.sendTransaction({ to: t.to, data: t.data })).wait();
  await sleep(2500);
  const open = (await call('get_account', { address: who })).json.orders;
  ok(open.length === 1 && open[0].price_cents === 1 && open[0].shares === 50 && open[0].action === 'buy', 'a resting bid shows in get_account');
  const cancel = await call('build_cancel', { order_ids: [open[0].order_id] });
  await (await agent.sendTransaction({ to: cancel.json.transactions[0].to, data: cancel.json.transactions[0].data })).wait();
  await sleep(2500);
  ok(!(await call('get_account', { address: who })).json.orders.length, 'the cancel went through');

  const sell = await call('build_order', { address: who, market: market.id, side: 'yes', action: 'sell', price_cents: 0.1, shares: 100, fill_now_only: true });
  ok(!sell.err && sell.json.transactions.length === 1, 'sell returns one transaction');
  for (const t of sell.json.transactions) await (await agent.sendTransaction({ to: t.to, data: t.data })).wait();
  await sleep(2500);
  const end = await call('get_account', { address: who });
  ok(!end.json.positions.find((p) => p.market === market.id) && end.json.usdc_in_book > 0, 'the shares were sold into the book for USDC');
  const wd = await call('build_withdraw', { amount_usdc: end.json.usdc_in_book });
  await (await agent.sendTransaction({ to: wd.json.transactions[0].to, data: wd.json.transactions[0].data })).wait();
  await sleep(2500);
  ok((await call('get_account', { address: who })).json.usdc_in_book === 0, 'the balance was withdrawn');
  ok((await call('build_redeem', { market: market.id })).err, 'redeem is refused before a final result');
  console.log(`agent: ${n} checks passed`);
} finally { stack.kill(); }
process.exit(0);
