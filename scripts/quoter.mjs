// A simple two-sided quoter: for the busiest Hyperliquid outcomes it keeps one bid and one offer in the book,
// centred on Hyperliquid's mid price. It trades with its own wallet and its own USDC, like any other account.
//   QUOTER_KEY=0x… node scripts/quoter.mjs        (reads BOOK_ADDR / RPC_URL / CHAIN_ID like the server)
import { ethers } from 'ethers';
import { BOOK_ABI, ERC20_ABI } from '../client/abi.js';

const S = 1_000_000n;
export async function startQuoter({ signer, bookAddr, usdcAddr, hl, markets = 24, size = 200n, spread = 15, everyMs = 15_000, log = () => {} }) {
  const me = await signer.getAddress(), book = new ethers.Contract(bookAddr, BOOK_ABI, signer), usdc = new ethers.Contract(usdcAddr, ERC20_ABI, signer);
  if ((await usdc.allowance(me, bookAddr)) < 2n ** 200n) await (await usdc.approve(bookAddr, ethers.MaxUint256)).wait();
  const quoted = new Map(); // market -> { bid, ask }
  let busy = false;
  async function round() {
    if (busy) return; busy = true;
    try {
      const [meta, mids] = await Promise.all([hl({ type: 'outcomeMeta' }), hl({ type: 'allMids' })]);
      // outcomes with a real two-sided price on Hyperliquid, most decisive first is least useful: prefer mids away from 0.5 but inside (0.03, 0.97)
      const all = meta.outcomes.map((o) => [o.outcome, Number(mids['#' + o.outcome * 10])]).filter(([, m]) => m > 0.03 && m < 0.97 && m !== 0.5).sort((a, b) => b[0] - a[0]);
      const picks = [...all.slice(0, Math.ceil(markets * 0.7)), ...all.slice(Math.ceil(markets * 0.7)).slice(-Math.floor(markets * 0.3))]; // mostly the newest outcomes, plus some long-dated ones
      const mine = (await book.ordersOf(me)).map(Number), open = new Map();
      for (const id of mine) { const o = await book.orders(id); const k = Number(o.market); (open.get(k) || open.set(k, []).get(k)).push({ id, price: Number(o.price), isBid: o.isBid }); }
      for (const [market, mid] of picks) {
        const c = Math.round(mid * 1000), bid = Math.max(1, Math.min(998, c - spread)), ask = Math.min(999, Math.max(bid + 1, c + spread));
        const cur = open.get(market) || [], cb = cur.find((o) => o.isBid), ca = cur.find((o) => !o.isBid);
        if (cb && ca && cb.price === bid && ca.price === ask && cur.length === 2) continue;
        if (cur.length) await (await book.cancelMany(cur.map((o) => o.id))).wait();
        const amount = size * S, [s0, s1] = await Promise.all([book.sharesOf(market, 0, me), book.sharesOf(market, 1, me)]);
        // sell inventory where there is some, otherwise fund the quote with USDC
        try { await (await book.place(market, true, s1 >= amount, bid, amount, 0, 20)).wait(); await (await book.place(market, false, s0 >= amount, ask, amount, 0, 20)).wait(); quoted.set(market, { bid, ask }); }
        catch (e) { log(`quote on ${market} failed: ${e.shortMessage || e.message}`); }
      }
      // stop quoting what Hyperliquid no longer lists
      const live = new Set(meta.outcomes.map((o) => o.outcome));
      for (const [market, os] of open) if (!live.has(market)) await (await book.cancelMany(os.map((o) => o.id))).wait().catch(() => {});
    } catch (e) { log('quoter round failed: ' + (e.shortMessage || e.message)); }
    busy = false;
  }
  await round(); const t = setInterval(round, everyMs);
  return { address: me, stop: () => clearInterval(t), round };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const { hl } = await import('../server/hl.js');
  if (!process.env.QUOTER_KEY || !process.env.BOOK_ADDR) { console.error('set QUOTER_KEY and BOOK_ADDR'); process.exit(1); }
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', +(process.env.CHAIN_ID || 99901), { staticNetwork: true, batchMaxCount: 1 });
  const signer = new ethers.NonceManager(new ethers.Wallet(process.env.QUOTER_KEY, provider)), usdcAddr = await new ethers.Contract(process.env.BOOK_ADDR, BOOK_ABI, provider).usdc();
  const q = await startQuoter({ signer, bookAddr: process.env.BOOK_ADDR, usdcAddr, hl, markets: +(process.env.QUOTE_MARKETS || 12), size: BigInt(process.env.QUOTE_SIZE || 50), spread: +(process.env.QUOTE_SPREAD || 20), everyMs: +(process.env.QUOTE_MS || 30_000), log: console.log });
  console.log('quoting as', q.address);
}
