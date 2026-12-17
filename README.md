# Polar Night Dip Rotation

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/marzukymavlogig-cloud/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/marzukymavlogig-cloud/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

Entry for the make.fun bounty
[Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242):
a long-only trading bot for the `solana-bars-1h` interface (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF on hourly bars), scored on net PnL
over a 72-hour forward window. Only bots that beat the house equal-weight
buy-and-hold baseline qualify for a prize.

## Strategy

On the kit's dev window, short-horizon returns in this universe
mean-revert — the worst trailing-24h quartile had the best forward
returns — while the tape as a whole trends for days. So selection buys
washed-out names, but gross exposure is gated by trend:

- **Indicators** per symbol: EMA(4)/EMA(12) on closes (warm-up bars
  included), ATR(10), and 3/6/12/24h returns.
- **Deploy** 49% equally on the first tradable bar, keeping cash so the
  first rotation can buy before its sells settle. With enough warm-up
  history, skip straight to a scored rotation.
- **Rotation** at hour 12, then every 24h: score is a small
  volatility-normalised EMA/momentum term minus twice the
  vol-normalised 24h return (dip-buying), plus an incumbent bonus
  against churn. Hold the top 4 names whose EMA(4) is within 5% of
  EMA(12), tilted 1.15/1.05/0.95/0.85 under the 24% weight cap.
- **Regime gross** from the median symbol: bear (median 12h < −1% and
  at most 3 of 7 positive over 12h) → 0% cash; median 12h negative →
  45%; strong breadth → 96%; otherwise 94%.
- **Hourly guards**: an ATR trailing stop (peak close since entry minus
  7×ATR) or EMA(4) more than 1.5% under EMA(12) exits a name; a crash
  (median −3.2%/3h with 6h median < −1%) exits everything, and re-entry
  then needs a confirmed surge or the next rotation.
- **Drawdown circuit breaker**: 4% drawdown halves the next rotation's
  gross; 7% exits everything with a 12-bar cooldown.
- **Costs**: 3.5%-of-equity no-trade band, a 2-bar chase window to walk
  to target weights (sell proceeds cannot fund same-reply buys),
  slippage caps of 300bps on buys and 500bps on sells.

The bot is deterministic — no clock, environment, or randomness — and
uses only bars seen so far.

## Run

Node 22, no dependencies. The grader runs it as `node /bot/main.ts`,
speaking `agent-fun/bars-replay/v1` via the vendored shim in
`vendor/makefun-bars.ts`:

```sh
node main.ts
```

Local grading against the kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

## Local dev-window result

On the kit's frozen dev window (136 hourly bars, a falling tape),
graded locally with the kit CLI (process driver, two executions
byte-identical, 0 rejected orders):

- **This bot: net PnL −115.12 USDC** (return −1.15%), max drawdown
  2.53%, 33 trades over 7 symbols, fees 50.11 USDC, guardrails met.
- **Buy-and-hold baseline: net PnL −869.34 USDC** (return −8.69%),
  max drawdown 10.92%, 7 trades.
- **Margin over baseline: +754.22 USDC.**

Sensitivity (own simulator, approximate harness): over the 65 rolling
72h windows inside the dev tape the mean margin over buy-and-hold is
+41.6 USDC (median +12.3, ahead in 34/65). The known weak side is a
straight-line rally: on a mirrored (inverted) dev tape the bot trails
buy-and-hold by about 171 USDC, and on dev returns shifted by
+0.15%/hour by about 46 USDC, because regime gating and dip-buying
hold less than full exposure while prices run. On dev returns shifted
by −0.15%/hour it leads by about 2,153 USDC. The final window is a
future 72h tape, so the dev result is evidence about regime behaviour,
not a promise.
