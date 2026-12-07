// Trading with no wallet, end to end on a local chain with Hyperliquid's live data: the agent kit makes a
// quantum-safe account, ECHO's relay carries every signed batch, and the relay can do nothing but carry.
//   node test/relay.mjs
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { Agent } from '../agent/echo-agent.mjs';
import { makeQ } from '../client/quantum.js';
import { ERC20_ABI, ACCOUNT_ABI, ACCOUNT_CODEHASH } from '../client/abi.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), PORT = process.env.PORT || '8512', BASE = 'http://localhost:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), get = (p) => fetch(BASE + p).then((r) => r.json());
const post = async (body) => { const r = await fetch(BASE + '/api/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
let n = 0; const ok = (c, m) => { if (!c) throw new Error('FAILED: ' + m); n++; };
const Q = makeQ(ethers), H = 5, ercI = new ethers.Interface(ERC20_ABI);

const stack = spawn(process.execPath, [path.join(ROOT, '_dev', 'dev.mjs')], { env: { ...process.env, PORT, RELAY_PER_MIN: '9' }, stdio: 'ignore' });
try {
  let market = null;
  for (let i = 0; i < 120 && !market; i++) { await sleep(2000); try { const d = await get('/api/markets'); market = d.groups.flatMap((g) => g.outcomes.map((o) => ({ ...o, expiry: g.expiry }))).find((o) => o.bid && o.ask && o.ask > 100 && o.ask < 900 && o.expiry > Date.now() + 3600e3) || null; } catch {} }
  ok(market, 'a market with a two-sided book came up');
  const cfg = await get('/api/config'); ok(ethers.isAddress(cfg.relay), 'the server runs a relay and names its address');
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl, cfg.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const dev = new ethers.NonceManager(new ethers.Wallet(cfg.devKey, provider)), usdc = new ethers.Contract(cfg.usdc, ERC20_ABI, dev);
  const art = JSON.parse(readFileSync(path.join(ROOT, 'contracts/out/HashAccount.sol/HashAccount.json'), 'utf8'));
  ok(ethers.keccak256(art.deployedBytecode.object) === ACCOUNT_CODEHASH, 'the code hash the relay checks is the built account');

  // an agent with no wallet: keys made here, account created by the relay
  const ag = new Agent({ url: BASE, file: null }), made = await ag.create(H);
  ok(ethers.isAddress(made.address) && made.hash && (await provider.getCode(made.address)) !== '0x', 'the relay created the account');
  ok(ethers.keccak256(await provider.getCode(made.address)) === ACCOUNT_CODEHASH, 'and it runs the account code');
  const again = await post({ op: 'create', root: Q.rootOf(Q.unpack(ag.state.trees[0])), height: H });
  ok(again.code === 200 && again.existed && again.address === made.address, 'creating it twice returns the same account');
  const list = (await (await fetch(BASE + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json()).result.tools.map((t) => t.name);
  ok(['get_quantum_account', 'create_quantum_account', 'relay_quantum_calls'].every((t) => list.includes(t)) && list.length === 11, 'eleven tools, three for accounts with no wallet');
  await (await usdc.transfer(made.address, 1000_000000n)).wait();

  // buy: approval and order in one signature, carried by the relay
  const buy = await ag.buy(market.id, 'yes', market.ask / 10, 100, true);
  ok(buy.hash && buy.key === 0, 'the agent bought through the relay with key 0');
  await sleep(2500);
  let st = await ag.status(), pos = st.positions.find((p) => p.market === market.id);
  ok(pos && Object.values(pos).includes(100), 'the account holds 100 shares');
  ok(st.keys_left === 2 ** H - 1, 'one key spent for the approval and the order together');
  const relayAcct = await get('/api/account/' + cfg.relay); ok(relayAcct.positions.length === 0, 'the relay holds no position');
  const rc = await provider.getTransactionReceipt(buy.hash); ok(rc.from.toLowerCase() === cfg.relay.toLowerCase(), 'the relay paid the gas');

  // what the relay will not carry
  const acct = new ethers.Contract(made.address, ACCOUNT_ABI, provider), seed = ethers.getBytes(ag.state.seed), levels = Q.unpack(ag.state.trees[0]);
  const signed = async (calls, twist) => { const i = Number(await acct.next()), sig = Q.sign(seed, 0, i, Q.digest(cfg.chainId, made.address, 0, i, calls)); if (twist) sig[9] = ethers.hexlify(ethers.randomBytes(32)); return { op: 'execute', account: made.address, calls, sig, path: Q.path(levels, i) }; };
  const out1 = [{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [cfg.relay, 1_000000n]) }];
  let r = await post(await signed(out1, true)); ok(r.code === 400 && /refused/.test(r.error), 'a damaged signature is refused');
  r = await post(await signed([{ to: cfg.relay, data: '0x' }])); ok(r.code === 400 && /only carries/.test(r.error), 'a call to an outside address is refused');
  r = await post(await signed([{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [cfg.relay, 10n ** 13n]) }])); ok(r.code === 400 && /no key was spent/.test(r.error), 'a batch that would fail is not sent');
  ok(Number(await acct.next()) === 1, 'and none of those spent a key');
  const other = { ...(await signed(out1)), account: cfg.book }; r = await post(other); ok(r.code === 400 && /not an ECHO/.test(r.error), 'an address that is not an account is refused');
  r = await post({ op: 'create', root: '0x12', height: 8 }); ok(r.code === 400, 'a bad root is refused');
  // the relay cannot swap the calls: the same signature over other calls fails at the account
  const good = await signed(out1); r = await post({ ...good, calls: [{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [cfg.relay, 999_000000n]) }] });
  ok(r.code === 400 && /refused/.test(r.error), 'a signature does not cover calls it did not sign');

  // sell, withdraw to the account, send the dollars out
  const sell = await ag.sell(market.id, 'yes', 0.1, 100, true); ok(sell.hash, 'the agent sold');
  await sleep(2500); st = await ag.status(); ok(st.usdc_in_book > 0 && !st.positions.find((p) => p.market === market.id && Object.values(p).includes(100)), 'the proceeds are in the book');
  await ag.withdraw(st.usdc_in_book); const to = ethers.Wallet.createRandom().address, bal = await usdc.balanceOf(made.address);
  ok(bal > 900_000000n, 'the dollars are back in the account');
  await ag.send(Number(bal) / 1e6, to); ok((await usdc.balanceOf(to)) === bal && (await usdc.balanceOf(made.address)) === 0n, 'and out to any address, all without a wallet');

  // the relay meters each account
  let limited = false; for (let i = 0; i < 12 && !limited; i++) { r = await post(await signed([{ to: cfg.usdc, data: ercI.encodeFunctionData('approve', [cfg.book, BigInt(i + 1)]) }])); if (r.code === 429) limited = true; else { ok(r.code === 200, 'approve ' + i + ' carried: ' + (r.error || '')); n--; await provider.waitForTransaction(r.hash); } }
  ok(limited, 'an account that sends too fast is told to wait');
  ok((await get('/api/stats')).relayed >= 6, 'the stats count what the relay carried');
  console.log(`relay: ${n} checks passed`);
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { stack.kill(); }
