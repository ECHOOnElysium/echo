// shared pill nav, footer, wallet, toasts, formatting
import { BOOK_ABI, ERC20_ABI, ORACLE_ABI } from '/abi.js';
import { stored as qStored, exec as qExec } from '/qaccount.js';
export const NAME = 'echo', TICKER = '$ECHO';
export const $ = (id) => document.getElementById(id), api = (p) => fetch(p).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || 'request failed'); return j; });
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const usd = (v, dp = 2) => (Number(v) / 1e6).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
export const big = (v) => { const n = Number(v) / 1e6; return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'K' : n.toLocaleString('en-US', { maximumFractionDigits: n < 100 ? 2 : 0 }); };
export const sh = (v) => (Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 3 });
/** book price in thousandths -> "58.7¢" */
export const cents = (t) => (t ? (t / 10).toFixed(1) + '¢' : '–');
/** Hyperliquid mid (0..1) -> "58.7¢" */
export const hlc = (m) => (m === null || m === undefined ? '–' : (m * 100).toFixed(1) + '¢');
export const short = (h, n = 6) => (h ? h.slice(0, n) + '…' + h.slice(-4) : '');
export function until(ms) { if (!ms) return ''; const d = ms - Date.now(), a = Math.abs(d), s = a < 3600e3 ? Math.max(1, Math.round(a / 60e3)) + 'm' : a < 48 * 3600e3 ? Math.round(a / 3600e3) + 'h' : Math.round(a / 86400e3) + 'd'; return d >= 0 ? 'in ' + s : s + ' ago'; }
export const when = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', hour12: false }) + ' UTC' : '');
export function toast(m, err) { const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = m; document.body.appendChild(t); setTimeout(() => t.remove(), err ? 6500 : 4200); return t; }
export const copy = (v, what) => navigator.clipboard.writeText(v).then(() => toast((what || 'copied') + ' copied'));
// the mark: one coin cut down the middle, the halves slipped apart. Two sides of one outcome.
let gid = 0;
export const MARK = (s = 22, flat) => { const id = 'sg' + gid++; return `<svg width="${s}" height="${s}" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f2fffb"/><stop offset=".55" stop-color="#50e3c2"/><stop offset="1" stop-color="#97fce4"/></linearGradient></defs><g fill="${flat || `url(#${id})`}"><path d="M11 1.2a9.3 9.3 0 0 0 0 18.6Z"/><path d="M13 4.2a9.3 9.3 0 0 1 0 18.6Z"/></g></svg>`; };
// rotating ring of text around the mark
export const BADGE = (s = 120, txt = 'EVERY OUTCOME · MIRRORED ONCHAIN · ') => { const id = 'bdg' + gid++; return `<span class="badge" style="width:${s}px;height:${s}px"><svg class="spin" width="${s}" height="${s}" viewBox="0 0 100 100"><defs><path id="${id}" d="M50 50m-40 0a40 40 0 1 1 80 0a40 40 0 1 1-80 0"/></defs><text font-family="Geist Mono,monospace" font-size="7.6" letter-spacing="1.5" fill="currentColor"><textPath href="#${id}">${txt}</textPath></text></svg><span class="mk">${MARK(Math.round(s * 0.36))}</span></span>`; };
export const LANDING = [['/markets', 'Markets'], ['/#lifecycle', 'How it works'], ['/#mirror', 'The mirror'], ['/#contracts', 'Contracts'], ['/#faq', 'FAQ'], ['/docs', 'Docs']];
export const APP = [['/', 'Home'], ['/markets', 'Markets'], ['/edge', 'Edge'], ['/agents', 'Agents'], ['/quantum', 'Quantum'], ['/portfolio', 'Portfolio'], ['/docs', 'Docs']];
export const GH_ICO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M12 .5a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .5Z"/></svg>';
export const X_ICO = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M18.9 1.2h3.7l-8 9.2 9.4 12.4h-7.4l-5.8-7.6-6.6 7.6H.5l8.6-9.8L.1 1.2h7.6l5.2 6.9 6-6.9Zm-1.3 19.4h2L6.5 3.3H4.3l13.3 17.3Z"/></svg>';
let cfgP; export const config = () => (cfgP ||= api('/api/config').catch(() => ({})));

/** Builds the nav and footer. With `app: true` the right-hand button is the wallet. */
export function chrome(links = APP, cta = ['/markets', 'Open markets'], { app = false } = {}) {
  const h = document.createElement('header'); h.className = 'nav';
  h.innerHTML = `<a class="logo" href="/">${MARK(24)}<span>${NAME}</span></a><nav>${links.map(([u, t]) => `<a href="${u}" class="${location.pathname === u ? 'on' : ''}">${t}</a>`).join('')}</nav><span class="soclinks"></span>${app ? '<button class="pbtn" id="wbtn">Connect wallet</button>' : `<a class="pbtn" href="${cta[0]}">${cta[1]}</a>`}<button class="pbtn burger" aria-label="menu">Menu</button>`;
  document.body.prepend(h); h.querySelector('.burger').onclick = () => h.classList.toggle('open'); h.querySelectorAll('nav a').forEach((a) => (a.onclick = () => h.classList.remove('open')));
  const f = document.createElement('footer'); f.className = 'foot';
  f.innerHTML = `<div class="card"><div style="color:var(--fog)">${BADGE(132)}</div><div><a class="logo" href="/" style="font-size:30px">${MARK(32)}<span>${NAME}</span></a>
    <div class="cols"><div><a href="/markets">Markets</a><a href="/edge">Edge</a><a href="/agents">Agents</a><a href="/quantum">Quantum accounts</a><a href="/portfolio">Portfolio</a><a href="/portfolio#cash">Deposit USDC</a></div><div><a href="/#lifecycle">How it works</a><a href="/#mirror">The mirror</a><a href="/#contracts">Contracts</a><a href="/#faq">FAQ</a></div><div><a href="/docs">Documentation</a><a href="/docs#oracle">Settlement</a><a href="/docs#api">API</a><a href="/docs#risks">Risks</a></div><div class="extl"></div></div>
    <p class="fine">ECHO is two contracts on Elysium: an order book that holds every dollar and every share, and an oracle that carries Hyperliquid's settlements across. Neither has an owner. Markets, names and reference prices are read from Hyperliquid's public API. ECHO is an independent project and is not run by Hyperliquid or Elysium. Open source under MIT.</p></div></div>`;
  document.body.appendChild(f);
  config().then((c) => { const s = h.querySelector('.soclinks'), e = f.querySelector('.extl'); let a = '', b = '';
    if (c.gh) { a += `<a class="pbtn xbtn" href="${c.gh}" target="_blank" rel="noopener" aria-label="Source on GitHub">${GH_ICO}</a>`; b += `<a href="${c.gh}" target="_blank" rel="noopener">GitHub</a>`; }
    if (c.x) { a += `<a class="pbtn xbtn" href="${c.x}" target="_blank" rel="noopener" aria-label="ECHO on X">${X_ICO}</a>`; b += `<a href="${c.x}" target="_blank" rel="noopener">X</a>`; }
    if (c.book && c.explorer) b += `<a href="${c.explorer}/address/${c.book}" target="_blank" rel="noopener">Book on explorer</a><a href="${c.explorer}/address/${c.oracle}" target="_blank" rel="noopener">Oracle on explorer</a>`;
    s.innerHTML = a; e.innerHTML = b; });
  if (app) { $('wbtn').onclick = () => (wallet.account ? (location.pathname === '/portfolio' ? wallet.disconnect() : (location.href = '/portfolio')) : wallet.connect().catch((e) => { toast(why(e), !e.goQuantum); if (e.goQuantum && location.pathname !== '/quantum') setTimeout(() => (location.href = '/quantum'), 1400); })); wallet.onChange(paintWallet); wallet.restore(); }
  return h;
}
function paintWallet() { const b = $('wbtn'); if (!b) return; b.textContent = wallet.account ? (wallet.quantum ? 'Q · ' : '') + short(wallet.account) + (location.pathname === '/portfolio' ? ' · disconnect' : '') : 'Connect wallet'; b.title = wallet.account ? (location.pathname === '/portfolio' ? 'Disconnect' : 'Open your portfolio') : ''; }
export function caBar(el, mint) { if (!el) return; el.innerHTML = `<span class="cap">${TICKER}</span><code>${mint || 'launching on Elysium'}</code>`; el.title = mint ? `Copy the ${TICKER} contract address (Elysium)` : ''; el.onclick = () => mint && copy(mint, TICKER + ' address'); }

// ------------------------------------------------------------------ wallet
const E = () => window.ethers;
const subs = [];
export const wallet = {
  account: '', signer: null, book: null, usdc: null, oracle: null, dev: false, eoa: '', courier: null, quantum: false, walletless: false,
  onChange(fn) { subs.push(fn); },
  async restore() { const how = localStorage.getItem('echo_wallet'); if (!how) return; if (how === 'quantum' && !qStored((await config()).chainId)) return localStorage.removeItem('echo_wallet'); try { await this.connect(how, true); } catch {} },
  async connect(how, quiet) {
    const cfg = await config(); if (!cfg.book) throw new Error('The contracts are not deployed on this chain yet.');
    if (!E()) throw new Error('The wallet library did not load. Reload the page.');
    const qa = qStored(cfg.chainId), free = !!(qa && cfg.relay && cfg.qfactory); let reader = null;
    how ||= window.ethereum ? 'injected' : cfg.devKey ? 'dev' : free ? 'quantum' : '';
    // no wallet at all: the quantum-safe account signs, ECHO's relay carries the transaction
    if (how === 'quantum') { if (!free) { if (quiet) return; throw new Error('Create a quantum-safe account first.'); } reader = new (E().JsonRpcProvider)(cfg.rpcUrl, cfg.chainId, { staticNetwork: true, batchMaxCount: 1 }); this.signer = null; this.dev = false; }
    else if (how === 'dev' && cfg.devKey) { this.signer = new (E().NonceManager)(new (E().Wallet)(cfg.devKey, new (E().JsonRpcProvider)(cfg.rpcUrl, cfg.chainId, { staticNetwork: true, cacheTimeout: -1 }))); this.dev = true; }
    else if (window.ethereum) {
      if (quiet) { const accts = await window.ethereum.request({ method: 'eth_accounts' }); if (!accts.length) return; } else await window.ethereum.request({ method: 'eth_requestAccounts' });
      try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: cfg.chainHex }] }); }
      catch (e) { if (e.code === 4902 || /unrecognized|not been added/i.test(e.message || '')) await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [{ chainId: cfg.chainHex, chainName: cfg.network, nativeCurrency: { name: cfg.gas, symbol: cfg.gas, decimals: 18 }, rpcUrls: [cfg.rpcUrl], blockExplorerUrls: cfg.explorer ? [cfg.explorer] : [] }] }); else throw e; }
      this.signer = await new (E().BrowserProvider)(window.ethereum).getSigner(); this.dev = false; how = 'injected';
      if (!this._hooked) { this._hooked = true; window.ethereum.on?.('accountsChanged', () => location.reload()); window.ethereum.on?.('chainChanged', () => location.reload()); }
    } else throw Object.assign(new Error(cfg.relay && cfg.qfactory ? 'No wallet found. You do not need one: opening Quantum accounts.' : 'No wallet found. Install a wallet such as MetaMask or Rabby, then reload.'), { goQuantum: !!(cfg.relay && cfg.qfactory) });
    this.walletless = how === 'quantum'; this.quantum = false;
    if (this.walletless) { this.eoa = ''; this.courier = null; }
    else { this.account = await this.signer.getAddress();
      this.book = new (E().Contract)(cfg.book, BOOK_ABI, this.signer); this.usdc = new (E().Contract)(cfg.usdc, ERC20_ABI, this.signer); this.oracle = new (E().Contract)(cfg.oracle, ORACLE_ABI, this.signer);
      this.eoa = this.account; this.courier = this.signer; }
    // trading from a quantum-safe account: every call is signed by a one-time hash key and carried by the wallet above
    if (qa && (qa.on || this.walletless) && cfg.qfactory) {
      const ctx = { courier: this.courier, provider: reader || this.courier.provider, chainId: cfg.chainId, address: qa.address, seed: qa.seed };
      const via = (addr, abi) => { const I = new (E().Interface)(abi); return new Proxy({ target: addr }, { get: (t, p) => (p in t ? t[p] : typeof p !== 'string' || p === 'then' ? undefined : (...a) => qExec(ctx, [{ to: addr, data: I.encodeFunctionData(p, a) }])) }); };
      this.account = qa.address; this.quantum = true; this.book = via(cfg.book, BOOK_ABI); this.usdc = via(cfg.usdc, ERC20_ABI); this.oracle = via(cfg.oracle, ORACLE_ABI);
      this.signer = { provider: ctx.provider, getAddress: async () => qa.address, reset: () => ctx.courier?.reset?.(), sendTransaction: (t) => qExec(ctx, [{ to: t.to, data: t.data }]) };
    }
    localStorage.setItem('echo_wallet', how); subs.forEach((f) => f());
  },
  disconnect() { localStorage.removeItem('echo_wallet'); this.account = this.eoa = ''; this.quantum = this.walletless = false; this.signer = this.courier = this.book = this.usdc = this.oracle = null; subs.forEach((f) => f()); },
  account$() { return this.account ? api('/api/account/' + this.account) : Promise.resolve(null); },
};
const REASONS = { settling: 'This market is settling: a result has been reported, so trading is closed.', 'would trade': 'A post-only order cannot trade on entry. Move the price away from the other side.', amount: 'The amount is not valid. The minimum is 1 share, in steps of 0.001.', price: 'The price must be between 0.1¢ and 99.9¢.', 'transfer failed': 'The USDC transfer failed. Check your balance and allowance.', 'not your order': 'That order belongs to another address.', 'not final': 'This market has no final result yet.', 'no shares': 'You hold no shares in this market.', 'nothing owed': 'There is nothing to collect.' };
/** A readable reason for a failed transaction. */
export function why(e) {
  const r = e?.reason || e?.revert?.args?.[0] || e?.info?.error?.data?.message || '';
  if (REASONS[r]) return REASONS[r];
  if (e?.code === 'ACTION_REJECTED' || e?.code === 4001) return 'You rejected the request in your wallet.';
  if (e?.code === 'INSUFFICIENT_FUNDS') return 'Not enough HYPE to pay for gas.';
  if (/Panic|0x11|underflow/i.test(e?.shortMessage || e?.message || '')) return 'Not enough balance for that.';
  return e?.shortMessage || e?.message || 'Something went wrong.';
}
/** Run a transaction with progress toasts. Returns the receipt, or null if it failed. */
export async function send(label, fn) {
  const t = toast(label + (wallet.quantum ? ': signing with a one-time key…' : ': confirm in your wallet…')); t.style.animation = 'none';
  try { const tx = await fn(); t.textContent = label + ': waiting for the chain…'; const rc = await tx.wait(); t.remove(); toast(label + ': done'); return rc; }
  catch (e) { t.remove(); wallet.signer?.reset?.(); toast(label + ' failed. ' + why(e), true); return null; }
}
/** Make sure the book may pull `need` USDC (base units) beyond what the account already holds inside it. */
export async function fund(need) {
  const a = await wallet.account$(), cash = BigInt(a.cash); need = BigInt(need);
  if (cash >= need) return true;
  const short_ = need - cash;
  if (BigInt(a.wallet) < short_) { toast(`You need ${usd(short_)} more USDC in your wallet for this.`, true); return false; }
  if (BigInt(a.allowance) >= short_) return true;
  return !!(await send('Approve ' + usd(short_) + ' USDC', () => wallet.usdc.approve(wallet.book.target, short_)));
}
/** An order in the words a trader uses: which side it buys or sells, and at what price for that side. */
export function orderText(o) {
  const side = o.shares ? (o.isBid ? 1 : 0) : o.isBid ? 0 : 1, price = side === 0 ? o.price : 1000 - o.price;
  return { verb: o.shares ? 'Sell' : 'Buy', side, name: o.sides[side], price, text: `${o.shares ? 'Sell' : 'Buy'} ${sh(o.amount)} ${o.sides[side]} at ${cents(price)}` };
}
