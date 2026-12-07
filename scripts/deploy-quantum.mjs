// Deploys HashAccountFactory, the factory for quantum-safe accounts. It has no owner, no fee and no arguments.
//   DEPLOYER_KEY=0x… node scripts/deploy-quantum.mjs          dry run: prints what would happen
//   DEPLOYER_KEY=0x… node scripts/deploy-quantum.mjs --yes    deploys and adds "qfactory" to deployments/<chainId>.json
// Optional: RPC_URL.
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { ethers } from 'ethers';
import { deployQuantum } from './lib.mjs';

const yes = process.argv.includes('--yes');
if (!process.env.DEPLOYER_KEY) { console.error('set DEPLOYER_KEY'); process.exit(1); }
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz', undefined, { batchMaxCount: 1 });
const chainId = Number((await provider.getNetwork()).chainId);
const signer = new ethers.NonceManager(new ethers.Wallet(process.env.DEPLOYER_KEY, provider)), me = await signer.getAddress();
const file = new URL(`../deployments/${chainId}.json`, import.meta.url), dep = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
if (dep.qfactory && !process.argv.includes('--force')) { console.error(`deployments/${chainId}.json already names a factory: ${dep.qfactory}. Pass --force to deploy another.`); process.exit(1); }
const nonce = await provider.getTransactionCount(me);
console.log(`chain ${chainId} · deployer ${me} · ${ethers.formatEther(await provider.getBalance(me))} native · nonce ${nonce}`);
console.log(`HashAccountFactory would be ${ethers.getCreateAddress({ from: me, nonce })}`);
if (!yes) { console.log('\nDry run. Nothing was sent. Add --yes to deploy.'); process.exit(0); }
dep.qfactory = await deployQuantum(signer, console.log);
writeFileSync(file, JSON.stringify(dep, null, 2) + '\n');
console.log(`written to deployments/${chainId}.json`);
