// Shared by the deploy script, the dev runner and the tests.
import { readFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

export const U = 1_000_000n; // one USDC, and one share
/** Deployment defaults: 100 USDC bond, 2 hour challenge window, 3 days for the arbiter, 1% taker fee on min(p, 1 - p). */
export const DEFAULTS = { bond: 100n * U, window: 7200, ruling: 259200, feeBps: 100 };
const art = (n) => {
  const p = new URL(`../contracts/out/${n}.sol/${n}.json`, import.meta.url);
  if (!existsSync(p)) throw new Error(`contracts are not built: run "npm run build" first (${n})`);
  return JSON.parse(readFileSync(p, 'utf8'));
};

/** Deploys MirrorOracle then OutcomeBook. Pass `usdc: null` to deploy a mock on a local chain. */
export async function deployAll(signer, { usdc, arbiter, sink, bond = DEFAULTS.bond, window = DEFAULTS.window, ruling = DEFAULTS.ruling, feeBps = DEFAULTS.feeBps, log = () => {} }) {
  const d = async (n, args) => {
    const a = art(n), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy(...args);
    await c.waitForDeployment(); log(`${n} deployed at ${await c.getAddress()}`); return c;
  };
  if (!usdc) usdc = await (await d('MockUSDC', [])).getAddress();
  const oracle = await d('MirrorOracle', [usdc, bond, window, ruling, arbiter, sink]);
  const book = await d('OutcomeBook', [usdc, await oracle.getAddress(), sink, feeBps]);
  const block = await signer.provider.getBlockNumber();
  return { usdc, oracle: await oracle.getAddress(), book: await book.getAddress(), arbiter, sink, bond: bond.toString(), window, ruling, feeBps, block };
}

/** Deploys the factory for quantum-safe accounts (HashAccountFactory). It has no constructor arguments and no owner. */
export async function deployQuantum(signer, log = () => {}) {
  const p = new URL('../contracts/out/HashAccount.sol/HashAccountFactory.json', import.meta.url);
  if (!existsSync(p)) throw new Error('contracts are not built: run "npm run build" first (HashAccountFactory)');
  const a = JSON.parse(readFileSync(p, 'utf8')), c = await new ethers.ContractFactory(a.abi, a.bytecode.object, signer).deploy();
  await c.waitForDeployment(); const at = await c.getAddress(); log(`HashAccountFactory deployed at ${at}`); return at;
}

/** Starts a local anvil chain and resolves once it answers. */
export async function startAnvil(port, chainId = 31337) {
  // Foundry installs to ~/.foundry/bin, which is not always on PATH for GUI-launched processes.
  const local = path.join(os.homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  const proc = spawn(existsSync(local) ? local : 'anvil', ['--port', String(port), '--chain-id', String(chainId), '--silent'], { stdio: 'ignore' });
  proc.on('error', () => {});
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if ((await r.json()).result) return { proc, url, stop: () => { try { proc.kill(); } catch {} } };
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('anvil did not start: is Foundry installed?');
}
