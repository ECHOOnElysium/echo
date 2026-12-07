// Quantum-safe accounts, end to end on a local chain with Hyperliquid's live data: the JavaScript signer against
// the contract's verifier, then a real trade on the book from an account that only a hash signature can move.
//   node test/quantum.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { makeQ } from '../client/quantum.js';
import { ACCOUNT_ABI, QFACTORY_ABI, ERC20_ABI, BOOK_ABI } from '../client/abi.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), PORT = process.env.PORT || '8502', BASE = 'http://localhost:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), get = (p) => fetch(BASE + p).then((r) => r.json());
let n = 0; const ok = (c, m) => { if (!c) throw new Error('FAILED: ' + m); n++; };
const fails = async (fn) => { try { await fn(); return false; } catch { return true; } };
const Q = makeQ(ethers), H = 3;

const stack = spawn(process.execPath, [path.join(ROOT, '_dev', 'dev.mjs')], { env: { ...process.env, PORT }, stdio: 'ignore' });
try {
  let market = null;
  for (let i = 0; i < 120 && !market; i++) { await sleep(2000); try { const d = await get('/api/markets'); market = d.groups.flatMap((g) => g.outcomes.map((o) => ({ ...o, expiry: g.expiry }))).find((o) => o.bid && o.ask && o.ask > 100 && o.ask < 900 && o.expiry > Date.now() + 3600e3) || null; } catch {} }
  ok(market, 'a market with a two-sided book came up');
  const cfg = await get('/api/config'); ok(ethers.isAddress(cfg.qfactory), 'the server names the account factory');
  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl, cfg.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const courier = new ethers.NonceManager(new ethers.Wallet(cfg.devKey, provider)), eoa = await courier.getAddress();
  const factory = new ethers.Contract(cfg.qfactory, QFACTORY_ABI, courier), usdc = new ethers.Contract(cfg.usdc, ERC20_ABI, courier);
  const bookI = new ethers.Interface(BOOK_ABI), ercI = new ethers.Interface(ERC20_ABI), accI = new ethers.Interface(ACCOUNT_ABI);

  // the account: its address is fixed by its first key set
  const seed = ethers.randomBytes(32); let epoch = 0, levels = await Q.tree(seed, 0, H), root = Q.rootOf(levels);
  const addr = await factory.addressOf(root, H);
  await (await factory.create(root, H)).wait();
  ok((await provider.getCode(addr)) !== '0x', 'the account is deployed at the predicted address');
  const acct = new ethers.Contract(addr, ACCOUNT_ABI, courier);
  ok((await acct.root()) === root && Number(await acct.keysLeft()) === 8, 'it holds the root and eight keys');
  await (await usdc.transfer(addr, 1000_000000n)).wait();

  const run = async (calls, opt = {}) => {
    const next = Number(await acct.next()), d = Q.digest(cfg.chainId, addr, epoch, next, calls);
    if (!opt.skipCheck) ok((await acct.digest(calls)) === d, 'the signer and the contract agree on the message');
    const sig = Q.sign(opt.seed || seed, epoch, next, d), rc = await (await acct.execute(calls, sig, Q.path(opt.levels || levels, next), { gasLimit: 3_000_000n })).wait();
    const ev = rc.logs.map((l) => { try { return accI.parseLog(l); } catch { return null; } }).find((p) => p && p.name === 'Executed');
    return { ok: ev.args.ok, gas: Number(rc.gasUsed), index: Number(ev.args.index) };
  };

  // one signature: approve the book and buy 100 Yes at the best offer
  const cost = (100_000000n * BigInt(market.ask)) / 1000n, fee = (100_000000n * BigInt(Math.min(market.ask, 1000 - market.ask)) * BigInt(cfg.feeBps)) / 10_000_000n;
  const buy = await run([{ to: cfg.usdc, data: ercI.encodeFunctionData('approve', [cfg.book, cost + fee]) }, { to: cfg.book, data: bookI.encodeFunctionData('place', [market.id, true, false, market.ask, 100_000000n, 1, 40]) }]);
  ok(buy.ok && buy.index === 0 && buy.gas < 1_500_000, `the account bought on the book (gas ${buy.gas})`);
  await sleep(2500);
  let a = await get('/api/account/' + addr), pos = a.positions.find((p) => p.id === market.id);
  ok(pos && pos.side0 === '100000000', 'the account holds 100 shares');
  ok((await get('/api/account/' + eoa)).positions.length === 0, 'the courier holds nothing');

  // what cannot move it
  ok(await fails(() => acct.run.staticCall?.([]) ?? Promise.reject()), 'run is closed to the courier');
  const steal = [{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [eoa, 1_000000n]) }];
  ok(await fails(() => run(steal, { seed: ethers.randomBytes(32), skipCheck: true })), 'a signature from another seed is refused');
  ok(Number(await acct.next()) === 1, 'and it spent no key');
  const bad = Q.sign(seed, epoch, 1, Q.digest(cfg.chainId, addr, epoch, 1, steal)); bad[5] = ethers.hexlify(ethers.randomBytes(32));
  ok(await fails(async () => (await acct.execute(steal, bad, Q.path(levels, 1), { gasLimit: 3_000_000n })).wait()), 'a damaged signature is refused');
  ok(await fails(async () => (await acct.execute(steal, Q.sign(seed, epoch, 0, Q.digest(cfg.chainId, addr, epoch, 0, steal)), Q.path(levels, 0), { gasLimit: 3_000_000n })).wait()), 'a spent key cannot sign again');

  // a batch that fails spends its key and moves nothing
  const before = await usdc.balanceOf(addr), fail = await run([{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [eoa, 10n ** 12n]) }]);
  ok(!fail.ok && fail.index === 1 && (await usdc.balanceOf(addr)) === before && Number(await acct.next()) === 2, 'a failed batch spends the key and nothing else');

  // sell, withdraw from the book, send the dollars out
  const sell = await run([{ to: cfg.book, data: bookI.encodeFunctionData('place', [market.id, false, true, 1, 100_000000n, 1, 40]) }]);
  ok(sell.ok, 'the account sold its shares');
  await sleep(2500); a = await get('/api/account/' + addr);
  ok(!a.positions.length && BigInt(a.cash) > 0n, 'the proceeds are in its book balance');
  const out = await run([{ to: cfg.book, data: bookI.encodeFunctionData('withdraw', [BigInt(a.cash)]) }, { to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [eoa, 50_000000n]) }]);
  ok(out.ok && (await usdc.balanceOf(addr)) === before + BigInt(a.cash) - 50_000000n, 'withdrawn from the book and 50 USDC sent out');

  // spend down to the last key: it can only install a new set
  for (let i = 0; i < 3; i++) ok((await run([{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [eoa, 1_000000n]) }])).ok, 'a small transfer');
  ok(Number(await acct.keysLeft()) === 1, 'one key left');
  ok(await fails(() => run(steal, { skipCheck: true })), 'the last key refuses anything but a new key set');
  const levels2 = await Q.tree(seed, 1, H), root2 = Q.rootOf(levels2);
  ok((await run([{ to: addr, data: accI.encodeFunctionData('rotate', [root2, H]) }])).ok, 'the last key installs the next set');
  ok(Number(await acct.epoch()) === 1 && Number(await acct.keysLeft()) === 8 && (await acct.root()) === root2, 'key set 1 is in place');
  epoch = 1; levels = levels2;
  ok((await run([{ to: cfg.usdc, data: ercI.encodeFunctionData('transfer', [eoa, 1_000000n]) }])).ok, 'the new set signs');
  console.log(`quantum: ${n} checks passed`);
} finally { stack.kill(); }
process.exit(0);
