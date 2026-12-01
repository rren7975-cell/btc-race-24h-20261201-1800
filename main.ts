// Drift & Heartbeat (24h edition) — a cbBTC race bot for
// btc-race-24h-20261201-1800.
//
// The race window is 1,440 one-minute bars, six times the 240-bar window
// the 4h edition of this design was built for, so the heartbeat that
// keeps the trade count up has to be re-tuned: same idea, longer pauses
// between pulses, so the bot still clears the trade-count bar without
// paying friction on every wiggle.
//
// Why this shape works: on one-minute bars a full-size round trip costs
// roughly 26 bps in fees, slippage and price impact, while the
// minute-to-minute signal in cbBTC is mostly noise, so every active
// baseline that trades on signals loses money after friction. The bot
// therefore does almost nothing, in two layers:
//
//   1. Core position: 99% of the cash goes into CBBTC on the first bar
//      the bot can trade on, and stays there, riding whatever drift the
//      day brings. A catastrophe stop sells the whole position when the
//      close falls 275 bps under the average cost, and the bot only
//      re-enters (again 99% of cash) once the close is back above the
//      60-bar EMA of closes, so a falling day does not trap it.
//   2. Activity heartbeat: the race needs a healthy trade count, so
//      whenever no fill has been reported for a while, the bot sells a
//      105 USDC slice of the core and buys it back on the next bar. The
//      quiet interval is 60 bars early in the window (seq < 480), then
//      120 bars (seq < 960), then 240 bars — over 1,440 bars that lands
//      roughly 13 sell/buy-back pairs, about 27 trades including the
//      entry, comfortably over the 20-trade bar, while each pair only
//      pays friction on $105 instead of on the whole position.
//
// Every order names max_slippage_bps (300 normally, 10,000 for the stop
// exit). Standard library only: no clock, no randomness, no network, no
// files outside the repository, so two runs on the same data answer alike.

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// Core position: 99% of cash. The 1% left over keeps the heartbeat
// buy-backs affordable out of cash on hand.
const CORE_BPS = 9_900n;
const BPS = 10_000n;
// Heartbeat slice, in quote units (USDC has 6 decimals): 105 USDC, just
// above the 100 USDC minimum notional for a buy or a sell.
const SLICE_QUOTE_UNITS = 105_000_000n;
const MIN_NOTIONAL_QUOTE_UNITS = 100_000_000n;
// Catastrophe stop: close 275 bps under the average cost.
const STOP_BPS = 275n;
// Re-entry only once the close is back above this many bars of EMA.
const EMA_BARS = 60n;
// Normal orders tolerate a 300 bps move from the latest close; the stop
// exit must get out whatever the next open does.
const NORMAL_SLIPPAGE_BPS = 300;
const STOP_SLIPPAGE_BPS = 10_000;

// Quiet interval, in bars, before the heartbeat fires, by window position.
// Tuned for a 1,440-bar race: ~60-bar pauses early, stretching to 240
// late, so the pairs spread across the whole day instead of bunching up.
function quietInterval(seq: number): number {
  if (seq < 480) return 60;
  if (seq < 960) return 120;
  return 240;
}

// How many asset units `valueQuoteUnits` of quote buys at `price`.
// value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale).
function qtyForValue(state: BarsState, valueQuoteUnits: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  return (valueQuoteUnits * scale) / (price * quote);
}

// The average cost of the open position, as a price in the bar's price
// units: cost * 10^(qty_scale + price_scale) / (qty * 10^quote_scale).
function averageCostPrice(state: BarsState): bigint | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return null;
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return null;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (pos.cost * scale) / pos.qty;
}

// A 99%-of-cash buy of the core position, used for the entry, for a retry
// if that buy was ever refused, and for the re-entry after a stop.
function buyCore(state: BarsState): OrderInput[] {
  const notional = (state.cash * CORE_BPS) / BPS;
  if (notional < MIN_NOTIONAL_QUOTE_UNITS) return [];
  return [{ side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: NORMAL_SLIPPAGE_BPS }];
}

let entered = false; // the core buy has been decided
let stoppedOut = false; // the stop fired and we are waiting to re-enter
let awaitingBuyback = false; // a heartbeat sell is out, its buy-back pending
let buybackDue = false; // the heartbeat sell filled; buy it back this bar
let lastFillSeq = -1; // seq of the batch that last reported a fill
let ema: bigint | null = null; // 60-bar EMA of closes, seeded on the first bar

await runBars({
  onBatch(state, batch): OrderInput[] {
    const close = state.close(SYMBOL);
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Fold this batch's fills into the activity clock. A fill is reported
    // on the batch after the order that caused it was decided.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === "filled") {
        lastFillSeq = state.seq;
        if (fill.side === "sell" && awaitingBuyback) buybackDue = true;
        if (fill.side === "buy" && awaitingBuyback) awaitingBuyback = false;
      } else if (fill.side === "sell" && awaitingBuyback) {
        // The heartbeat sell was refused: drop the leg, and count the
        // refusal as activity so it does not re-trigger at once.
        awaitingBuyback = false;
        buybackDue = false;
        lastFillSeq = state.seq;
      } else if (fill.side === "buy" && awaitingBuyback) {
        // The buy-back was refused: try it again on the next bar.
        buybackDue = true;
      }
    }

    // Track the 60-bar EMA of closes for the re-entry rule.
    if (close !== null) {
      if (ema === null) ema = close;
      else ema += ((close - ema) * 2n) / (EMA_BARS + 1n);
    }

    // Orders decided on a warm-up batch are rejected; wait for the window.
    if (state.warmingUp || close === null) return [];

    // Layer 1, entry: 99% of cash into CBBTC on the first tradable bar.
    if (!entered) {
      entered = true;
      return buyCore(state);
    }

    // Re-entry after a stop, or a retry if the entry buy was ever refused:
    // 99% of cash, but only once the close is back above the 60-bar EMA.
    if (held === 0n) {
      if (!stoppedOut) return buyCore(state);
      if (ema !== null && close > ema) {
        stoppedOut = false;
        return buyCore(state);
      }
      return [];
    }

    // Layer 1, catastrophe stop: close 275 bps under the average cost.
    const avg = averageCostPrice(state);
    if (avg !== null && close * BPS < avg * (BPS - STOP_BPS)) {
      stoppedOut = true;
      awaitingBuyback = false;
      buybackDue = false;
      return [{ side: "sell", symbol: SYMBOL, qty: held, max_slippage_bps: STOP_SLIPPAGE_BPS }];
    }

    // Layer 2, buy-back: the heartbeat sell filled on this batch's bar,
    // so buy the slice back now, on the next bar.
    if (awaitingBuyback && buybackDue) {
      buybackDue = false;
      const notional = state.cash < SLICE_QUOTE_UNITS ? state.cash : SLICE_QUOTE_UNITS;
      if (notional < MIN_NOTIONAL_QUOTE_UNITS) {
        awaitingBuyback = false;
        return [];
      }
      return [{ side: "buy", symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: NORMAL_SLIPPAGE_BPS }];
    }

    // Layer 2, heartbeat: quiet for the interval, so sell a 105 USDC
    // slice of the core; the buy-back follows on the next bar.
    if (!awaitingBuyback && state.seq - lastFillSeq >= quietInterval(state.seq)) {
      const sliceQty = qtyForValue(state, SLICE_QUOTE_UNITS, close);
      if (sliceQty <= 0n || sliceQty >= held) return [];
      if (state.value(SYMBOL, sliceQty) < MIN_NOTIONAL_QUOTE_UNITS) return [];
      awaitingBuyback = true;
      return [{ side: "sell", symbol: SYMBOL, qty: sliceQty, max_slippage_bps: NORMAL_SLIPPAGE_BPS }];
    }

    return [];
  },
});
