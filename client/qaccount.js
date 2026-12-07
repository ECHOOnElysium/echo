// A quantum-safe account in the browser: where its key lives and how a batch of calls gets signed and sent.
// The seed never leaves this browser. The connected wallet only carries the transaction and pays its gas.
import { ACCOUNT_ABI } from '/abi.js';
import { makeQ, HEIGHT, CHAINS } from '/quantum.js';
const E = () => window.ethers; let Q; export const q = () => (Q ||= makeQ(E()));
export { HEIGHT, CHAINS };
const KEY = (chainId) => 'echo_q_' + chainId, PEND = (c) => 'echo_qp_' + c.chainId + '_' + c.address;
/** { seed, address, on } for this chain, or null */
export const stored = (chainId) => { try { const v = JSON.parse(localStorage.getItem(KEY(chainId))); return v && /^0x[0-9a-f]{64}$/.test(v.seed) && v.address ? v : null; } catch { return null; } };
export const save = (chainId, v) => localStorage.setItem(KEY(chainId), JSON.stringify(v));
export const forget = (chainId) => localStorage.removeItem(KEY(chainId));
/** The key tree of one key set. Deriving 256 keys takes a few seconds, so the tree (public values only) is kept. */
export async function treeFor(seed, epoch, height, tick) {
  const id = 'echo_qt_' + E().keccak256(E().concat([seed, E().toBeHex(epoch, 4), E().toBeHex(height, 4)])).slice(2, 26);
  try { const c = localStorage.getItem(id); if (c) return q().unpack(c); } catch {}
  const levels = await q().tree(E().getBytes(seed), epoch, height, tick);
  try { localStorage.setItem(id, q().pack(levels)); } catch {}
  return levels;
}
/** the most recent signature this browser made, for display */
export let last = null;
/**
 * Sign `calls` with the account's next one-time key and send them through the connected wallet.
 * ctx = { courier, chainId, address, seed }. Resolves to something with wait(), like a transaction.
 */
export async function exec(ctx, calls, tick) {
  const acct = new (E().Contract)(ctx.address, ACCOUNT_ABI, ctx.courier), prov = ctx.courier.provider;
  let [next, epoch, height] = (await Promise.all([acct.next(), acct.epoch(), acct.height()])).map(Number);
  // a signature that was sent but never mined is sent again as it is: a one-time key must never sign twice
  let pend = null; try { pend = JSON.parse(localStorage.getItem(PEND(ctx)) || 'null'); } catch {}
  if (pend && pend.epoch === epoch && pend.index === next) { await (await acct.execute(pend.calls, pend.sig, pend.path, { gasLimit: BigInt(pend.gas) })).wait(); next++; }
  localStorage.removeItem(PEND(ctx));
  const rotating = calls.length === 1 && calls[0].to.toLowerCase() === ctx.address.toLowerCase();
  if (next >= 2 ** height - (rotating ? 0 : 1)) throw new Error(rotating ? 'This key set has no keys left.' : 'This key set is used up. Install a new one on the Quantum page.');
  // dry-run the calls as the account, so a batch that would fail is caught here and never spends a key
  let inner = 0n; for (const c of calls) inner += await prov.estimateGas({ from: ctx.address, to: c.to, data: c.data });
  const gas = 470000n + BigInt(height) * 9000n + (inner * 14n) / 10n + 90000n;
  const levels = await treeFor(ctx.seed, epoch, height, tick), d = q().digest(ctx.chainId, ctx.address, epoch, next, calls);
  const sig = q().sign(E().getBytes(ctx.seed), epoch, next, d), path = q().path(levels, next);
  const tx = await acct.execute(calls, sig, path, { gasLimit: gas });
  localStorage.setItem(PEND(ctx), JSON.stringify({ epoch, index: next, calls, sig, path, gas: gas.toString() }));
  last = { index: next, epoch, size: 2 ** height, bytes: CHAINS * 32, hash: tx.hash, digest: d };
  return { hash: tx.hash, wait: async () => {
    const rc = await tx.wait(); localStorage.removeItem(PEND(ctx));
    for (const l of rc.logs) { let p = null; try { p = acct.interface.parseLog(l); } catch {} if (!p || p.name !== 'Executed' || p.args.ok) continue;
      let reason = 'The call failed inside the account.'; const r = p.args.result; if (r.startsWith('0x08c379a0')) { try { reason = E().AbiCoder.defaultAbiCoder().decode(['string'], '0x' + r.slice(10))[0]; } catch {} }
      throw Object.assign(new Error(reason), { reason }); }
    return rc; } };
}
