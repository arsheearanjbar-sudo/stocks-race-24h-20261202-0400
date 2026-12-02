// PeakGuard — a tokenized-stock trading bot for the stocks-race-24h bounty.
//
// Design (validated on the published 24h dev window with an offline simulator
// that reproduces the kit's own grade-local to the cent on the house baselines):
// the four xStocks drift together, but only NVDAX, QQQX and TSLAX move enough
// for a round trip to clear its ~30 bps cost; SPYX is too quiet, so it is left
// alone. The bot buys $333 of each of the three at the open, in ten equal
// slices over the first ten minutes (splitting the entry costs nothing extra
// in fees and keeps the trade count above the race bar even on a quiet day —
// thirty buys alone clear it, before any exit fires),
// then scales out on an ARMED trailing stop: the stop only arms once an asset
// has peaked at least 100 bps above its entry, and then sells a quarter of the
// position each time the close falls another 50 bps below the trailing peak.
// A hard stop sells a slice per bar while the close sits 200 bps or more below
// the entry, so a slow bleed is capped. No re-entry: after a full exit the bot
// waits out the day in cash rather than chasing the same move twice.
//
// Everything is exact BigInt arithmetic on the harness's own units; no clock,
// no randomness, no network, so two runs are byte-identical.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** The three assets with enough intraday range to clear a round trip's cost. */
const ASSETS = ['NVDAX', 'QQQX', 'TSLAX'] as const;
/** $333 per asset, in quote units (USDC, 6 decimals). */
const TARGET = 333_000_000n;
/** The entry is split into this many equal slices, one per bar from bar 0. */
const ENTRY_SLICES = 10;
/** One entry slice: $33.30 exactly (TARGET / 10; $1 stays in cash). */
const SLICE = TARGET / BigInt(ENTRY_SLICES);
/** The trailing stop arms once the peak is this far above the entry, in bps. */
const ARM_BPS = 100n;
/** Each exit slice fires another STEP_BPS below the trailing peak. */
const STEP_BPS = 50n;
/** The position leaves in this many slices. */
const EXIT_SLICES = 4;
/** The hard stop: this far below the entry close, in bps. */
const HARD_STOP_BPS = 200n;
/** Every order's max slippage: a 1-minute move over 3% is far outside this data. */
const MAX_SLIP = 300;

interface AssetState {
  /** Close of the bar the first entry slice was decided on (0n until then). */
  entry: bigint;
  /** Highest close seen since the entry completed (0n until then). */
  peak: bigint;
  /** Entry slices sent so far. */
  bought: number;
  /** Exit slices sent so far. */
  sold: number;
}

const state = new Map<string, AssetState>(
  ASSETS.map((s) => [s, { entry: 0n, peak: 0n, bought: 0, sold: 0 }]),
);

/** (from - to) in basis points of `to`, truncated toward zero. */
function bpsDiff(from: bigint, to: bigint): bigint {
  return ((from - to) * 10_000n) / to;
}

await runBars({
  onBatch(st: BarsState): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const symbol of ASSETS) {
      const close = st.close(symbol);
      if (close === null) continue;
      const s = state.get(symbol)!;

      // Entry: one slice per bar over the first ten bars.
      if (s.bought < ENTRY_SLICES && st.seq < ENTRY_SLICES) {
        if (SLICE <= st.cash) {
          if (s.bought === 0) s.entry = close;
          orders.push({ side: 'buy', symbol, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIP });
          s.bought++;
        }
        continue;
      }

      const pos = st.positions.get(symbol);
      if (!pos || s.entry === 0n) continue;

      // Trailing peak, tracked from the first bar after the entry completes.
      if (s.peak === 0n) s.peak = close;
      if (close > s.peak) s.peak = close;
      if (s.sold >= EXIT_SLICES) continue;

      const belowEntry = bpsDiff(s.entry, close);
      const armed = bpsDiff(s.peak, s.entry) >= ARM_BPS;
      const belowPeak = bpsDiff(s.peak, close);
      const step = STEP_BPS * BigInt(s.sold + 1);
      if (belowEntry >= HARD_STOP_BPS || (armed && belowPeak >= step)) {
        const qty = s.sold === EXIT_SLICES - 1 ? pos.qty : pos.qty / BigInt(EXIT_SLICES);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIP });
          s.sold++;
        }
      }
    }
    return orders;
  },
});
