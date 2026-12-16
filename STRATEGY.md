# Strategy

Polar Night is a deterministic momentum-rotation bot for hourly bars. It
holds a small book of the currently strongest symbols, re-checks risk on
every batch, and never spends cash it has not accounted for.

## Signal: blended momentum

For every symbol the bot records the closing price of each bar it sees.
A symbol becomes scoreable once at least 49 closes are available. Its
score blends three lookback returns:

| Lookback | Weight |
| -------- | ------ |
| 12 bars  | 0.5    |
| 24 bars  | 0.3    |
| 48 bars  | 0.2    |

The blend leans on recent strength while the longer legs keep a single
noisy bar from dominating the ranking.

## Eligibility filter

A symbol is excluded from the ranking when any of the following holds:

- fewer than 49 closes of history,
- a non-positive latest close or reference close at any lookback, or
- a 24-bar return at or below +0.5% — the bot only rotates into names
  with a clearly positive medium-term drift.

Eligible symbols are ranked by score, strongest first, with the symbol
name as the tie-break so equal scores always resolve the same way.

## Portfolio: top-3 rotation

Rebalancing runs every 12 bars, and also immediately when the book is
empty after warmup so capital does not sit idle. The target book is the
top three ranked symbols (further limited by the venue's
`max_open_positions` cap), weighted by equity:

- 1st ranked: 25% of equity
- 2nd ranked: 20% of equity
- 3rd ranked: 15% of equity

Holdings that fall out of the target set are sold in full. Targets below
their weight are topped up toward it; targets already at or above their
weight are left untouched.

## Stop-loss

Risk is checked on every batch, not just on rebalance bars. Any position
marked below 92% of its cost basis (`value * 100 < cost * 92`) is sold
in full immediately, and that symbol cannot be bought again in the same
batch, even if it still ranks in the top three.

## Guardrails

- **Cash budget:** total buys in one batch are capped at 95% of the cash
  balance, tracked as buys are committed so later orders in the same
  batch cannot reuse money already spoken for.
- **Weight room:** each buy is also capped by the venue-reported
  `weightRoom` for that symbol.
- **Minimum ticket:** buys below the venue minimum notional
  (`min_notional_quote_units`) are skipped rather than sent as dust.
- **Order caps:** orders are queued stops first, then exits, then buys,
  and the batch is trimmed to `max_orders_per_bar` — trimming therefore
  sacrifices buys before it ever sacrifices protection.
- **Slippage:** every order carries a 300 bps maximum slippage bound.
- **Warmup:** no orders are placed while the environment reports it is
  still warming up; closes are still recorded so history is ready.

## Determinism

The bot reads no clock, uses no randomness, and consults no environment
variables. Given the same sequence of bars and account states it always
emits the same orders, which makes replays exactly reproducible.
