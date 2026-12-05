# ECHO

An onchain order book on Elysium that mirrors Hyperliquid's HIP-4 outcome markets.

Every outcome live on Hyperliquid is a market here under the same id and with the same two sides. Orders, matching, custody and payouts happen in one contract on Elysium. The list of outcomes, the reference price and the settlement value are read from Hyperliquid.

## How it works

- **OutcomeBook** (`contracts/src/OutcomeBook.sol`): a limit order book per outcome id. One share of each side is a pair, always backed by 1 USDC in the contract. Two buyers mint a pair, two sellers burn one, a buyer and a seller swap shares. Price-time priority, fills at the resting price, every cost exact. No owner, no pause, no upgrade.
- **MirrorOracle** (`contracts/src/MirrorOracle.sol`): carries Hyperliquid's settlement across. Anyone reports a result with a bond; anyone can challenge inside the window; an unchallenged report becomes final; a challenged one is ruled by the arbiter, who can only act on challenged reports; if the arbiter is silent the market settles at one half so funds are never stuck.
- **Server** (`server/`): serves the site, reads Hyperliquid's `outcomeMeta`, `allMids`, `l2Book` and `settledOutcome`, reads the contracts through Multicall, and optionally runs the keeper that reports, challenges and finalizes results. It holds no user funds and keeps no ledger.
- **Quoter** (`scripts/quoter.mjs`): an optional bot that quotes both sides around Hyperliquid's mid with its own wallet.

## Run it locally

Needs Node 22+ and [Foundry](https://getfoundry.sh).

```
npm install
npm run build     # compiles the contracts
npm run dev       # local chain + contracts + keeper + quoter + site on http://localhost:8372
npm test          # 13 contract tests (2,000 randomised trading runs), the Hyperliquid reader, 44 end-to-end checks
```

`npm run dev` reads live markets and prices from Hyperliquid's public API and trades them on a local chain with a mock USDC.

## Deploy

```
DEPLOYER_KEY=0x… SINK=0x… ARBITER=0x… npm run deploy            # dry run
DEPLOYER_KEY=0x… SINK=0x… ARBITER=0x… npm run deploy -- --yes   # deploys, writes deployments/<chainId>.json
```

`SINK` receives taker fees and `ARBITER` rules on challenged results. Both are immutable. Defaults: 100 USDC bond, 2 hour challenge window, 3 days for the arbiter, taker fee 1% of `min(p, 1 - p)`.

## Server environment

| variable | meaning |
| --- | --- |
| `PORT` | HTTP port (8080 in Docker) |
| `BOOK_ADDR`, `ORACLE_ADDR` | override `deployments/<chainId>.json` |
| `KEEPER_KEY` | optional: reports, challenges and finalizes results. Needs HYPE for gas and USDC for bonds |
| `ARBITER_KEY` | optional: rules on challenged reports from Hyperliquid's published result |
| `RPC_URL`, `CHAIN_ID`, `EXPLORER` | default to Elysium mainnet (99901) |
| `X_URL`, `GH_URL`, `ECHO_MINT` | links and token address shown on the site |
| `DATA_PATH` | optional file that caches the names of settled outcomes |

## Licence

MIT. ECHO is an independent project and is not operated or endorsed by Hyperliquid or Elysium.
