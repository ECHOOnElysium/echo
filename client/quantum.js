// One-time hash signatures for HashAccount: Winternitz keys (w = 16, keccak256) under a Merkle root.
// The same code runs in the browser and in the tests; pass it the ethers namespace.
export const CHAINS = 67, TOP = 15, HEIGHT = 8;

export function makeQ(E) {
  const k = (b) => E.getBytes(E.keccak256(b));
  const u32 = (n) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const cat = (...p) => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
  /** secret start of chain c of one-time key `leaf` in key set `epoch` */
  const sk = (seed, epoch, leaf, c) => k(cat(seed, u32(epoch), u32(leaf), new Uint8Array([c])));
  /** walk a chain from step `from` to step `to`; each step is tied to its key, chain and position */
  const chain = (v, from, to, leaf, c) => { const buf = new Uint8Array(38); buf.set(u32(leaf), 32); buf[36] = c; for (let s = from; s < to; s++) { buf.set(v, 0); buf[37] = s; v = k(buf); } return v; };
  /** the one-time public key: the hash of all 67 chain ends */
  const leafOf = (seed, epoch, leaf) => { const ends = new Uint8Array(CHAINS * 32); for (let c = 0; c < CHAINS; c++) ends.set(chain(sk(seed, epoch, leaf, c), 0, TOP, leaf, c), c * 32); return k(ends); };
  /** 64 base-16 digits of the message and 3 of the checksum that stops anyone walking a chain further */
  const digits = (d) => { const b = E.getBytes(d), n = []; let sum = 0; for (let i = 0; i < 32; i++) { n.push(b[i] >> 4, b[i] & 15); } for (const x of n) sum += TOP - x; n.push((sum >> 8) & 15, (sum >> 4) & 15, sum & 15); return n; };
  const sign = (seed, epoch, leaf, d) => digits(d).map((n, c) => E.hexlify(chain(sk(seed, epoch, leaf, c), 0, n, leaf, c)));
  /** every level of the tree, leaves first. `tick(done, total)` is called as keys are derived. */
  async function tree(seed, epoch, height, tick) {
    const n = 2 ** height; let level = [];
    for (let i = 0; i < n; i++) { level.push(leafOf(seed, epoch, i)); if (tick && i % 4 === 3) { tick(i + 1, n); await new Promise((r) => setTimeout(r)); } }
    const levels = [level];
    while (level.length > 1) { const up = []; for (let i = 0; i < level.length; i += 2) up.push(k(cat(level[i], level[i + 1]))); levels.push(up); level = up; }
    return levels;
  }
  const rootOf = (levels) => E.hexlify(levels[levels.length - 1][0]);
  const path = (levels, leaf) => { const p = []; let i = leaf; for (let l = 0; l < levels.length - 1; l++) { p.push(E.hexlify(levels[l][i ^ 1])); i >>= 1; } return p; };
  const pack = (levels) => levels.map((l) => l.map((x) => E.hexlify(x).slice(2)).join('')).join('|');
  const unpack = (s) => s.split('|').map((l) => (l.match(/.{64}/g) || []).map((x) => E.getBytes('0x' + x)));
  /** what the next key signs: the chain, the account, its key set, the key index and the calls */
  const digest = (chainId, account, epoch, next, calls) => E.keccak256(E.AbiCoder.defaultAbiCoder().encode(['uint256', 'address', 'uint32', 'uint32', 'tuple(address to, bytes data)[]'], [chainId, account, epoch, next, calls]));
  return { sk, chain, leafOf, digits, sign, tree, rootOf, path, pack, unpack, digest };
}
