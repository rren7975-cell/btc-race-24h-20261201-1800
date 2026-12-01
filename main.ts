import { runBars } from './vendor/makefun-bars.ts';

// Drift & Heartbeat, 24-hour edition.
//
// A deliberately boring bot for a 24-hour race on 1-minute cbBTC bars.
// Trading every minute costs more in fees, slippage and price impact than
// any 1-minute signal is worth, so the bot holds a big position and only
// stirs for two reasons: to keep its trade count up, and to get out of
// the way of a sharp fall. All arithmetic is integer math on micro-USDC
// and on the bars' raw price units. Nothing here reads the clock, rolls
// dice, touches the network or opens a file, so identical bars always
// produce identical orders.

const SYMBOL = 'CBBTC';

// One USDC is a million micro-USDC; every cash figure is in micro-USDC.
const MICRO_PER_USDC = 1_000_000n;
// Size of the small slice sold and bought back to stay active.
const SLICE_QUOTE = 105n * MICRO_PER_USDC;
// The market turns away orders below this notional.
const MIN_QUOTE = 100n * MICRO_PER_USDC;
// Opening buys deploy 99 of every 100 units of cash.
const DEPLOY_TOP = 99n;
const DEPLOY_BOTTOM = 100n;
// Get flat when the close drops this far below the average entry price.
const BAIL_DROP_BPS = 275n;
const BPS_DENOM = 10_000n;
// Slippage headroom in basis points: roomy for a forced exit, tight else.
const SLIP_TRADE = 300;
const SLIP_BAIL = 10_000;
// Trend average length, in bars, that gates a return after a bail-out.
const TREND_SPAN = 60n;

// The quiet spell that triggers a slice trade grows as the race runs:
// short early, longer in the middle, longest near the end.
function quietWait(seq) {
  if (seq < 480) return 60;
  if (seq < 960) return 120;
  return 240;
}

// --- tracked position, rebuilt from the fills the harness reports ---

let heldQty = 0n; // cbBTC held, in raw quantity units
let heldCost = 0n; // what the holding cost, in micro-USDC
let avgPrice = 0n; // average entry price, in raw price units
let trend = 0n; // 60-bar exponential average of closes, raw price units
let trendSeen = false;
let lastFillSeq = 0; // seq of the batch that last carried one of our fills
let opened = false; // an opening buy has filled at least once
let bailed = false; // flat because the bail-out fired, waiting to return
let rebuyDue = false; // a slice sale has filled; its buy-back is owed
let rebuyQuote = SLICE_QUOTE; // what the buy-back should spend: the sale's own filled size

await runBars({
  onBatch(state, batch) {
    const orders = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return orders;
    const close = BigInt(bar.c);
    const seq = batch.seq;

    // Roll the fills in this batch into the tracked position before
    // deciding anything, so choices see the position the fills left.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      const quote = BigInt(fill.notional_quote_units);
      lastFillSeq = seq;
      if (fill.side === 'buy') {
        if (heldQty === 0n) {
          avgPrice = price;
        } else {
          avgPrice = (avgPrice * heldQty + price * qty) / (heldQty + qty);
        }
        heldQty += qty;
        heldCost += quote;
        if (fill.client_id.startsWith('open-')) {
          opened = true;
          bailed = false;
        }
        if (fill.client_id.startsWith('rebuy-')) rebuyDue = false;
      } else {
        heldQty -= qty;
        heldCost -= quote;
        if (heldQty === 0n) {
          heldCost = 0n;
          avgPrice = 0n;
        }
        if (fill.client_id.startsWith('slice-')) {
          rebuyDue = true;
          rebuyQuote = quote;
        }
      }
    }

    // Keep the trend average current on every bar, warm-up included.
    if (!trendSeen) {
      trend = close;
      trendSeen = true;
    } else {
      trend += ((close - trend) * 2n) / (TREND_SPAN + 1n);
    }

    // Nothing trades during warm-up bars.
    if (state.warmingUp) return orders;

    const cash = BigInt(batch.account.cash_quote_units);

    // Flat: open the position, or return after a bail-out once the close
    // is back above its trend average.
    if (heldQty === 0n) {
      const firstOpen = !opened && !bailed;
      const returnOpen = bailed && trendSeen && close > trend;
      if (firstOpen || returnOpen) {
        const quote = (cash * DEPLOY_TOP) / DEPLOY_BOTTOM;
        if (quote >= MIN_QUOTE) {
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: quote,
            max_slippage_bps: SLIP_TRADE,
            client_id: `open-${seq}`,
          });
        }
      }
      return orders;
    }

    // Holding: bail out of a sharp fall, selling everything at once.
    if (avgPrice > 0n && close * BPS_DENOM < avgPrice * (BPS_DENOM - BAIL_DROP_BPS)) {
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: heldQty,
        max_slippage_bps: SLIP_BAIL,
        client_id: `bail-${seq}`,
      });
      bailed = true;
      return orders;
    }

    // A slice sale has landed: buy the slice back now, spending what
    // the sale itself filled for, so the pair stays exactly matched.
    if (rebuyDue) {
      const quote = cash >= rebuyQuote ? rebuyQuote : cash;
      if (quote >= MIN_QUOTE) {
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: quote,
          max_slippage_bps: SLIP_TRADE,
          client_id: `rebuy-${seq}`,
        });
      }
      return orders;
    }

    // Quiet for long enough: sell the small slice; its buy-back follows
    // on the next bar, once this sale's fill has been seen.
    if (heldCost > 0n && seq - lastFillSeq >= quietWait(seq)) {
      const qty = (heldQty * SLICE_QUOTE) / heldCost;
      if (qty > 0n && qty < heldQty) {
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: SLIP_TRADE,
          client_id: `slice-${seq}`,
        });
      }
    }

    return orders;
  },
});
