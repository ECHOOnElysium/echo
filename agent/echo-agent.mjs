#!/usr/bin/env node
// ECHO agent kit: trade ECHO from a quantum-safe account with no wallet.
// The account is a contract owned by a Merkle root of one-time hash keys. This file makes the keys, signs each
// batch of calls with the next one, and hands the signature to ECHO's relay over MCP. The relay pays the gas.
//
//   node agent/echo-agent.mjs new                         make an account (keys stay in ./echo-agent.json)
//   node agent/echo-agent.mjs status                      balances, positions, orders, keys left
//   node agent/echo-agent.mjs markets [words]             markets with a book
//   node agent/echo-agent.mjs buy  <market> <yes|no> <price in cents> <shares>
//   node agent/echo-agent.mjs sell <market> <yes|no> <price in cents> <shares>
//   node agent/echo-agent.mjs cancel <order id> [more ids]
//   node agent/echo-agent.mjs redeem <market>
//   node agent/echo-agent.mjs withdraw <usdc>             book balance -> the account
//   node agent/echo-agent.mjs send <usdc> <0x address>    the account -> any address
//
// ECHO_URL picks the server (default https://echoelysium.xyz), ECHO_AGENT_FILE the key file.
// As a library: import { Agent } from './echo-agent.mjs'.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ethers } from 'ethers';
import { makeQ } from '../client/quantum.js';

const Q = makeQ(ethers), erc20 = new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Agent {
  /** state = { seed, address, height, chainId, trees: { [epoch]: packed tree } } */
  constructor({ url = process.env.ECHO_URL || 'https://echoelysium.xyz', file = process.env.ECHO_AGENT_FILE || './echo-agent.json', state = null } = {}) {
    this.url = url.replace(/\/$/, ''); this.file = file; this.id = 0;
    this.state = state || (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  }
  get address() { return this.state?.address || ''; }
  save() { if (this.file) writeFileSync(this.file, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 }); }
  /** Call one of ECHO's MCP tools. */
  async tool(name, args = {}) {
    const r = await fetch(this.url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method: 'tools/call', params: { name, arguments: args } }) });
    const j = await r.json(); if (j.error) throw new Error(j.error.message);
    const text = j.result.content[0].text; if (j.result.isError) throw new Error(text); return JSON.parse(text);
  }
  async tree(epoch) {
    const s = this.state; s.trees ||= {};
    if (!s.trees[epoch]) { s.trees[epoch] = Q.pack(await Q.tree(ethers.getBytes(s.seed), epoch, s.height)); this.save(); }
    return Q.unpack(s.trees[epoch]);
  }
  /** Make the keys and the account. Nothing but the Merkle root leaves this machine. */
  async create(height = 8) {
    if (this.state) throw new Error('this key file already holds an account: ' + this.state.address);
    const seed = ethers.hexlify(ethers.randomBytes(32)), levels = await Q.tree(ethers.getBytes(seed), 0, height);
    const out = await this.tool('create_quantum_account', { root: Q.rootOf(levels), height });
    this.state = { seed, address: out.address, height, chainId: out.chainId, trees: { 0: Q.pack(levels) } }; this.save();
    for (let i = 0; i < 60; i++) { try { await this.tool('get_quantum_account', { address: out.address }); break; } catch { await sleep(1500); } }
    return out;
  }
  /** Sign `transactions` ({ to, data }) with the next one-time key and send them through the relay as one batch. */
  async sign(transactions) {
    const a = await this.tool('get_quantum_account', { address: this.address, transactions });
    const mine = Q.digest(a.chainId, this.address, a.key_set, a.next_key, a.calls);
    if (mine !== a.message) throw new Error('the server and this signer disagree on the message; nothing was signed');
    const seed = ethers.getBytes(this.state.seed), levels = await this.tree(a.key_set);
    const sent = await this.tool('relay_quantum_calls', { account: this.address, calls: a.calls, sig: Q.sign(seed, a.key_set, a.next_key, mine), path: Q.path(levels, a.next_key) });
    for (let i = 0; i < 80; i++) { await sleep(1500); const now = await this.tool('get_quantum_account', { address: this.address }); if (now.key_set !== a.key_set || now.next_key > a.next_key) return { ...sent, key: a.next_key, keys_left: now.keys_left }; }
    throw new Error('sent as ' + sent.hash + ' but not confirmed yet');
  }
  status() { return Promise.all([this.tool('get_account', { address: this.address }), this.tool('get_quantum_account', { address: this.address })]).then(([a, q]) => ({ ...a, keys_left: q.keys_left, key_set: q.key_set })); }
  async order(action, market, side, price_cents, shares, fill_now_only = false) {
    const b = await this.tool('build_order', { address: this.address, market: +market, side, action, price_cents: +price_cents, shares: +shares, fill_now_only });
    return { ...(await this.sign(b.transactions.map(({ to, data }) => ({ to, data })))), summary: b.summary };
  }
  buy(market, side, price_cents, shares, now) { return this.order('buy', market, side, price_cents, shares, now); }
  sell(market, side, price_cents, shares, now) { return this.order('sell', market, side, price_cents, shares, now); }
  async built(name, args) { const b = await this.tool(name, args); return { ...(await this.sign(b.transactions.map(({ to, data }) => ({ to, data })))), summary: b.summary }; }
  cancel(ids) { return this.built('build_cancel', { order_ids: ids.map(Number) }); }
  redeem(market) { return this.built('build_redeem', { market: +market }); }
  withdraw(usdc) { return this.built('build_withdraw', { amount_usdc: +usdc }); }
  /** Move USDC out of the account to any address. */
  async send(usdc, to) {
    const cfg = await (await fetch(this.url + '/api/config')).json();
    return this.sign([{ to: cfg.usdc, data: erc20.encodeFunctionData('transfer', [ethers.getAddress(to), BigInt(Math.round(+usdc * 1e6))]) }]);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [cmd, ...a] = process.argv.slice(2), ag = new Agent(), need = () => { if (!ag.state) { console.error('No account yet. Run: node agent/echo-agent.mjs new'); process.exit(1); } };
  const show = (v) => console.log(JSON.stringify(v, null, 2));
  try {
    if (cmd === 'new') { const r = await ag.create(); console.log(`Account ${r.address}\nKeys saved to ${ag.file}. Keep that file: it is the account.\nFund it by sending USDC on Elysium to the address above.`); }
    else if (cmd === 'markets') show(await ag.tool('search_markets', { query: a.join(' '), has_book: true, limit: 20 }));
    else if (cmd === 'status') { need(); show(await ag.status()); }
    else if (cmd === 'buy' || cmd === 'sell') { need(); show(await ag.order(cmd, a[0], a[1], a[2], a[3])); }
    else if (cmd === 'cancel') { need(); show(await ag.cancel(a)); }
    else if (cmd === 'redeem') { need(); show(await ag.redeem(a[0])); }
    else if (cmd === 'withdraw') { need(); show(await ag.withdraw(a[0])); }
    else if (cmd === 'send') { need(); show(await ag.send(a[0], a[1])); }
    else console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  } catch (e) { console.error(e.message); process.exit(1); }
}
