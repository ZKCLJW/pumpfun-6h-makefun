# Snapback — Pump.fun 6H Paper Sprint

An entry for the make.fun competition **Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid** (`u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e`): a deterministic paper-trading bot on the `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`).

## The bot

Snapback buys the break, never the launch: a curve becomes a buy only once it has survived its launch dump, the price is up 8%+ over the last 30 slots and sitting near its window high, net SOL is flowing in from at least 4 distinct buyers, and reserves sit in a liquid band. Positions are built in two 0.15 SOL tranches (the second only on further strength) and sold whole on a stop loss, a trailing stop, a time limit, or a dump signal. Tiny 0.02 SOL probe round-trips keep the run above the 20-distinct-mint guardrail. No clock, no randomness, no network — two runs on the same data produce the same orders.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

Node 22+, standard library only (the vendor shim in `vendor/`).

## License

MIT

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/ZKCLJW/pumpfun-6h-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/ZKCLJW/pumpfun-6h-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
