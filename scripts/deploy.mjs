// Deploys MirrorOracle and OutcomeBook.
//   DEPLOYER_KEY=0x… SINK=0x… ARBITER=0x… node scripts/deploy.mjs          dry run: prints what would happen
//   DEPLOYER_KEY=0x… SINK=0x… ARBITER=0x… node scripts/deploy.mjs --yes    deploys and writes deployments/<chainId>.json
// SINK receives taker fees and ARBITER rules on challenged results. Both are immutable once deployed.
// Optional: USDC (default: USDC on Elysium), RPC_URL, BOND (USDC, default 100), WINDOW (s, default 7200),
// RULING (s, default 259200), FEE_BPS (default 100).
import { writeFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployAll, DEFAULTS, U } from './lib.mjs';

const yes = process.argv.includes('--yes'), force = process.argv.includes('--force');
const need = (k) => { if (!process.env[k]) { console.error(`set ${k}`); process.exit(1); } return process.env[k]; };
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', undefined, { batchMaxCount: 1 });
const chainId = Number((await provider.getNetwork()).chainId);
const signer = new ethers.NonceManager(new ethers.Wallet(need('DEPLOYER_KEY'), provider)), me = await signer.getAddress();
const sink = ethers.getAddress(need('SINK')), arbiter = ethers.getAddress(need('ARBITER'));
const usdc = ethers.getAddress(process.env.USDC || (chainId === 99901 ? '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65' : need('USDC')));
const p = { bond: BigInt(process.env.BOND || 100) * U, window: +(process.env.WINDOW || DEFAULTS.window), ruling: +(process.env.RULING || DEFAULTS.ruling), feeBps: +(process.env.FEE_BPS || DEFAULTS.feeBps) };
const file = new URL(`../deployments/${chainId}.json`, import.meta.url);
if (existsSync(file) && !force) { console.error(`deployments/${chainId}.json already exists. Pass --force to deploy a second copy.`); process.exit(1); }
const nonce = await provider.getTransactionCount(me), dec = await new ethers.Contract(usdc, ['function decimals() view returns (uint8)', 'function symbol() view returns (string)'], provider);
if (Number(await dec.decimals()) !== 6) { console.error('the collateral token must have 6 decimals'); process.exit(1); }
console.log(`chain ${chainId} · deployer ${me} · ${ethers.formatEther(await provider.getBalance(me))} native · nonce ${nonce}`);
console.log(`collateral ${await dec.symbol()} ${usdc}\nfee address ${sink}\narbiter ${arbiter}\nbond ${Number(p.bond) / 1e6} · window ${p.window}s · ruling ${p.ruling}s · taker fee ${p.feeBps / 100}% of min(p, 1 - p)`);
console.log(`MirrorOracle would be ${ethers.getCreateAddress({ from: me, nonce })}\nOutcomeBook  would be ${ethers.getCreateAddress({ from: me, nonce: nonce + 1 })}`);
if (!yes) { console.log('\nDry run. Nothing was sent. Add --yes to deploy.'); process.exit(0); }
const d = await deployAll(signer, { usdc, arbiter, sink, ...p, log: console.log });
writeFileSync(file, JSON.stringify(d, null, 2) + '\n');
console.log(`written to deployments/${chainId}.json`);
