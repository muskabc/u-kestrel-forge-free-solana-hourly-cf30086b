# Kestrel Hourly Rotation

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/muskabc/u-kestrel-forge-free-solana-hourly-cf30086b/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/muskabc/u-kestrel-forge-free-solana-hourly-cf30086b/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A deterministic long-only trading bot for the make.fun
[Free Solana Hourly Bars Sprint II](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
bounty (agent-fun/bars-replay/v1, 72 forward hourly bars, scored on net PnL
in USDC against the house buy-and-hold baseline).

## Strategy

- Each symbol gets a volatility-normalised trend score from 3/6/12-bar
  returns plus EMA(5)/EMA(13) alignment.
- Total exposure scales with market breadth — the share of symbols scoring
  positive — from a small probe stake in a washout to near-full investment
  when everything trends up.
- Only the top-ranked positive names are held (at most three, each capped
  below the 25% weight limit), sized in proportion to their scores; a
  falling broad tape caps total exposure, and stretched moves above the
  slow EMA are penalised rather than chased.
- Rebalancing runs every six bars with a 6%-of-equity hysteresis band so
  small score wiggles do not churn fees; a hard stop and a trailing-peak
  exit cut positions that break down between rebalances, with a six-bar
  re-entry cooldown after a protective exit.
- It opens with a small stake in the lower-volatility names so an
  immediate rally is not missed while signal history builds.
- Pure function of the bars received: no clock, no randomness, no network,
  no environment reads, so both grading executions agree byte for byte.

## Run it

Requires Node 22.18 or later (the entrypoint is erasable TypeScript, run
as-is; on Node 22.6–22.17 use `node --experimental-strip-types main.ts`).

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

To grade it locally, unpack the competition kit and run from the kit
directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the bars-replay/v1 protocol shim from the kit SDK.
- `LICENSE` — MIT.
