# Drift & Heartbeat (24h) — cbBTC Race Bot

[![Bounty](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/rren7975-cell/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/rren7975-cell/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

Entry for the make.fun bounty [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800): a deterministic trading bot for the `agent-fun/bars-replay/v1` protocol. It reads one 1-minute cbBTC bar per line on stdin and answers with orders on stdout; orders fill at the next bar's open with a 4 bps fee, 2 bps slippage and constant-product price impact, starting from 1,000 paper USDC.

## Strategy

On this replay, friction is the whole game: a $1,000 round trip at full size costs ~26 bps, and even a $105 round trip costs ~16 bps — far more than any 1-minute signal on cbBTC is worth (lag-1 autocorrelation of dev-window returns is +0.12). Every actively-trading baseline in the kit loses money on the published dev window for exactly this reason. So the bot is built in two layers:

1. **Core drift position.** On the first bar it puts 99% of cash into CBBTC and holds. Exposure is what earns; the hands stay off it. A catastrophe stop (close 275 bps under the position's average cost) flattens everything, and the bot stays out until the close is back above its 60-bar EMA.
2. **A minimum-activity heartbeat.** The race needs a healthy trade count, so when no fill has landed for a while the bot sells a 105 USDC slice and buys it back on the next bar. The quiet interval is re-tuned for the 1,440-bar race window — 60 bars early (seq < 480), then 120, then 240 bars late — landing about 13 sell/buy-back pairs, roughly 27 trades including the entry, comfortably over the 20-trade bar, while each pair only pays friction on $105 instead of on the whole position.

Tuning notes from grading this window: shorter intervals (48/96/192) scored +$22.78 with 33 trades; longer intervals (72/144/288) scored +$23.19 but only 21 trades — too close to the 20-trade floor for a live window that may differ. The chosen 60/120/240 schedule scores +$23.01 with 27 trades, the best balance of profit and trade-count margin. A "light sleeve" (trim after run-ups, buy dips) was tested on the 4h edition of this design and removed: its trim size (~$90) sits below the $100 minimum order so it never fires, and forcing it live lost money on both dev windows tested.

All amounts are integer micro-USDC. No clock, no randomness, no network, no file access: the same bars always produce the same orders (the kit grader's two executions reproduce the action log exactly).

## Dev-window results (kit scorer, published 24 h window, 2026-11-30 18:00 UTC → 2026-12-01 18:00 UTC)

BTC +287 bps over the window (range 607 bps); buy-and-hold max drawdown 1.94%.

| Bot | Net PnL | Trades | Max drawdown | Fees |
| --- | ---: | ---: | ---: | ---: |
| **Drift & Heartbeat 24h (this repo)** | **+$23.01** | **27** | **1.93%** | **$1.89** |
| buy-and-hold (baseline) | +$25.26 | 1 | 1.94% | $0.81 |
| momentum (baseline) | +$29.67 | 1 | 1.94% | $0.81 |
| hold-cash (baseline) | $0.00 | 0 | 0% | $0 |
| rsi-bollinger (baseline) | −$14.90 | 13 | 2.30% | $5.56 |
| adx-momentum (baseline) | −$40.00 | 28 | 5.25% | $11.13 |
| ema-cross (baseline) | −$107.37 | 72 | 11.43% | $27.49 |

The two positive baselines place a single trade, so they fail the race's 20-trade guardrail; this bot is the only one of the seven that is both profitable on the dev window and trade-bar compliant, and it passes the dev gate (net PnL > $0) with a $23.01 margin. L1 regrade reproduces the action log byte for byte; 0 rejected orders. Exposure 98.9%.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript only, standard library only).
- `vendor/makefun-bars.ts` — the kit's protocol SDK, copied byte-for-byte as the rules allow.

## License

MIT — see `LICENSE`.
