/**
 * Polar Night — a quiet rotation bot for hourly bars.
 *
 * Idea in one breath: follow strength, cut losers fast, and never let a
 * single batch spend cash it has not accounted for. Everything below is a
 * pure function of the bars and account state handed to us — no clocks,
 * no randomness, no environment lookups — so a replay always produces the
 * exact same orders.
 */

import { runBars } from './vendor/makefun-bars.ts';

/* ------------------------------------------------------------------ */
/* Tunables                                                            */
/* ------------------------------------------------------------------ */

// Three momentum horizons, fastest first. The weights favour recent
// strength while the 48-bar leg keeps one noisy bar from dominating.
const HORIZONS: ReadonlyArray<readonly [number, number]> = [
  [12, 0.5],
  [24, 0.3],
  [48, 0.2],
];

// A symbol needs one close beyond the longest horizon before it can be
// scored, and its 24-bar drift must clear a small positive hurdle.
const HISTORY_NEEDED = 49;
const DRIFT_FLOOR = 0.005;

// Portfolio shape: at most three names, sized as a share of equity.
const SLOT_PCT: readonly bigint[] = [25n, 20n, 15n];

// A holding marked below 92% of what it cost is exited immediately.
const STOP_NUMERATOR = 92n;
const STOP_DENOMINATOR = 100n;

// Keep a 5% cash cushion inside every batch of buys.
const CASH_USE_NUMERATOR = 95n;
const CASH_USE_DENOMINATOR = 100n;

const SLIPPAGE_CAP_BPS = 300;
const REBALANCE_EVERY = 12;

/* ------------------------------------------------------------------ */
/* Price memory                                                        */
/* ------------------------------------------------------------------ */

// symbol -> closes in arrival order (converted from u64 strings).
const tape = new Map<string, number[]>();

function ingest(bars: readonly any[]): void {
  for (const bar of bars) {
    const series = tape.get(bar.symbol) ?? [];
    series.push(Number(BigInt(bar.c)));
    tape.set(bar.symbol, series);
  }
}

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

// Returns the blended score, or undefined when the symbol is ineligible:
// too little history, a non-positive reference close, or 24-bar drift at
// or below the floor.
function scoreOf(symbol: string): number | undefined {
  const series = tape.get(symbol);
  if (series === undefined || series.length < HISTORY_NEEDED) return undefined;

  const tip = series.length - 1;
  const latest = series[tip];
  if (!(latest > 0)) return undefined;

  let blended = 0;
  for (const [lookback, weight] of HORIZONS) {
    const anchor = series[tip - lookback];
    if (!(anchor > 0)) return undefined;
    const change = latest / anchor - 1;
    if (lookback === 24 && !(change > DRIFT_FLOOR)) return undefined;
    blended += weight * change;
  }
  return blended;
}

// Strongest first; alphabetical order breaks exact score ties so the
// ranking never depends on map iteration order.
function leaderboard(): string[] {
  const entries: Array<[string, number]> = [];
  for (const symbol of tape.keys()) {
    const score = scoreOf(symbol);
    if (score !== undefined) entries.push([symbol, score]);
  }
  entries.sort((left, right) => {
    const byScore = right[1] - left[1];
    if (byScore !== 0) return byScore;
    if (left[0] < right[0]) return -1;
    if (left[0] > right[0]) return 1;
    return 0;
  });
  return entries.map(([symbol]) => symbol);
}

/* ------------------------------------------------------------------ */
/* Order builders                                                      */
/* ------------------------------------------------------------------ */

function sellEverything(symbol: string, qty: bigint): any {
  return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_CAP_BPS };
}

function buyNotional(symbol: string, notional: bigint): any {
  return {
    side: 'buy',
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: SLIPPAGE_CAP_BPS,
  };
}

function smallestOf(values: bigint[]): bigint {
  let result = values[0];
  for (const value of values) {
    if (value < result) result = value;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Batch handling                                                      */
/* ------------------------------------------------------------------ */

function decide(state: any, batch: any): any[] {
  ingest(batch.bars);
  if (state.warmingUp) return [];

  const orderCap: number = state.hello.caps.max_orders_per_bar;
  const queue: any[] = [];

  // Phase one — protect capital. Stops run on every batch, rebalance or
  // not, and a stopped symbol is barred from re-entry until a later batch.
  const stoppedOut = new Set<string>();
  for (const [symbol, holding] of state.positions) {
    const marked = state.value(symbol, holding.qty);
    if (marked * STOP_DENOMINATOR < holding.cost * STOP_NUMERATOR) {
      stoppedOut.add(symbol);
      queue.push(sellEverything(symbol, holding.qty));
    }
  }

  // Phase two — decide whether this batch also rotates the book. The
  // regular rhythm is every twelfth bar; an empty book after warmup
  // rotates immediately instead of waiting for the next slot.
  const bookIsEmpty = state.positions.size === 0;
  const rotationDue =
    state.seq % REBALANCE_EVERY === 0 ||
    (bookIsEmpty && state.seq > state.warmupBars);
  if (!rotationDue) return queue.slice(0, orderCap);

  const slotCount = Math.min(
    SLOT_PCT.length,
    state.hello.caps.max_open_positions,
  );
  const chosen = leaderboard().slice(0, slotCount);
  const chosenSet = new Set(chosen);

  // Phase three — clear out anything that no longer earns a slot. Names
  // already stopped in phase one are skipped to avoid a duplicate sell.
  for (const symbol of [...state.positions.keys()].sort()) {
    if (chosenSet.has(symbol) || stoppedOut.has(symbol)) continue;
    queue.push(sellEverything(symbol, state.positions.get(symbol).qty));
  }

  // Phase four — fund the chosen names up to their target weights. Each
  // buy is the smallest of the shortfall, the allowed weight room, and
  // what remains of the 95%-of-cash budget for this batch; dust below
  // the venue minimum is left alone.
  const minimumTicket = BigInt(state.hello.fees.min_notional_quote_units);
  let spendable = (state.cash * CASH_USE_NUMERATOR) / CASH_USE_DENOMINATOR;

  chosen.forEach((symbol, slot) => {
    if (stoppedOut.has(symbol)) return;

    const goal = (state.equity * SLOT_PCT[slot]) / 100n;
    const holding = state.positions.get(symbol);
    const alreadyThere = holding ? state.value(symbol, holding.qty) : 0n;
    const gap = goal - alreadyThere;
    if (gap <= 0n) return;

    const ticket = smallestOf([gap, state.weightRoom(symbol), spendable]);
    if (ticket <= 0n || ticket < minimumTicket) return;

    spendable -= ticket;
    queue.push(buyNotional(symbol, ticket));
  });

  // Stops were queued first, then exits, then buys; trimming to the cap
  // therefore sacrifices buys before it ever sacrifices protection.
  return queue.slice(0, orderCap);
}

await runBars({
  onBatch(state: any, batch: any) {
    return decide(state, batch);
  },
});
