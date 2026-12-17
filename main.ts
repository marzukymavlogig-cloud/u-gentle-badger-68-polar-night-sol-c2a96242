// Polar Night Dip Rotation — long-only hourly bars bot for solana-bars-1h
// (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL over a
// 72-hour forward window; only bots beating equal-weight buy-and-hold qualify.
//
// Design, from the kit's dev window (136 hourly bars): short-horizon returns
// in this universe mean-revert — the worst trailing-24h quartile had the best
// forward returns — while the tape as a whole trends for days. So selection
// buys washed-out names, but gross exposure is gated by trend:
//
//   - Indicators per symbol: EMA(4)/EMA(12) on closes (seeded at the first
//     close, warm-up bars included), ATR(10) as an exponential mean of true
//     range, and 3/6/12/24h close-to-close returns.
//   - Deploy 49% equally on the first tradable bar (participate at once,
//     keep cash so the first rotation can buy before its sells settle —
//     sell proceeds never fund buys in the same reply). With >=13 warm-up
//     bars of history, skip straight to a scored rotation.
//   - Rotation at hour 12, then every 24h: score = 0.5 * (EMA gap and 6h
//     return, volatility-normalised) - 2 * (24h return, vol-normalised)
//     + 1.0 incumbent bonus; hold the top 4 names whose EMA(4) is within 5%
//     of EMA(12), tilted 1.15/1.05/0.95/0.85 under the 24% weight cap.
//   - Regime gross from the median symbol: bear (median 12h < -1% and at
//     most 3 of 7 positive over 12h) -> 0% cash; median 12h negative ->
//     45%; breadth >= 5 with a positive median EMA gap -> 96%; else 94%.
//   - Hourly guards: ATR trailing stop (close below peak close since entry
//     minus 7xATR) or EMA(4) more than 1.5% under EMA(12) exits a name;
//     a crash (median -3.2%/3h with median 6h < -1%) exits everything and
//     re-entry then needs a confirmed surge (median +1.2%/3h, 6h positive,
//     breadth >= 4) or the next rotation.
//   - Drawdown circuit breaker: at 4% drawdown from peak equity the next
//     rotation's gross is halved; at 7% everything exits with a 12-bar
//     cooldown (lifted early if breadth reaches 5).
//   - Costs: 3.5%-of-equity no-trade band, rotations walk to target over a
//     2-bar chase window, slippage caps 300bps buys / 500bps sells.
//
// Deterministic: no clock, environment, or randomness; orders depend only
// on bars seen so far (no lookahead).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 4, SLOW = 12, ATR_N = 10;
const INIT_GROSS = 0.49, FIRST_ROTATION = 12, ROTATION_EVERY = 24, TOP_K = 4;
const CAP_W = 0.24, BAND = 0.035, CHASE_BARS = 2;
const GROSS_BULL = 0.96, GROSS_MID = 0.94, GROSS_WEAK = 0.45;
const TRAIL_ATR = 7, EMA_EXIT = 0.985;
const CRASH_3H = -0.032, CRASH_6H = -0.01;
const DD_HALVE = 0.04, DD_FLAT = 0.07, COOLDOWN = 12;
const BUY_SLIP_BPS = 300, SELL_SLIP_BPS = 500;
const TILTS = [1.15, 1.05, 0.95, 0.85];

interface Series {
  closes: number[];
  emaF: number; emaS: number; atr: number; peak: number;
}
const series = new Map<string, Series>();
let targets: Map<string, number> | null = null;
let chaseUntil = -1;
let peakEquity = 0;
let coolUntil = -1;
let crashed = false;
let deployed = false;

function pushBar(symbol: string, o: number, h: number, l: number, c: number): void {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaF: c, emaS: c, atr: h - l, peak: c };
    series.set(symbol, s);
  }
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : c;
  const tr = Math.max(h - l, Math.abs(h - prev), Math.abs(l - prev));
  s.atr += (tr - s.atr) / ATR_N;
  s.emaF += (2 / (FAST + 1)) * (c - s.emaF);
  s.emaS += (2 / (SLOW + 1)) * (c - s.emaS);
  s.closes.push(c);
  void o;
}
function ret(s: Series, k: number): number {
  const n = s.closes.length;
  return n > k ? s.closes[n - 1] / s.closes[n - 1 - k] - 1 : 0;
}
function median(xs: number[]): number {
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Orders walking current positions toward target weights (band-filtered). */
function towardTargets(state: BarsState, equityUsd: number): (SellInput | BuyInput)[] {
  if (targets === null) return [];
  const sells: SellInput[] = [];
  const buys: { symbol: string; usd: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const curUsd = held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
    const tgtUsd = (targets.get(symbol) ?? 0) * equityUsd;
    if (held && curUsd - tgtUsd > BAND * equityUsd && curUsd > 0) {
      const fracBps = BigInt(Math.min(10000, Math.floor(((curUsd - tgtUsd) / curUsd) * 10000)));
      const qty = (held.qty * fracBps) / 10000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP_BPS });
    } else if (tgtUsd - curUsd > BAND * equityUsd) {
      buys.push({ symbol, usd: tgtUsd - curUsd });
    }
  }
  const orders: (SellInput | BuyInput)[] = [...sells];
  let cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const b of buys) {
    let notional = BigInt(Math.floor(b.usd * 1e6));
    const room = state.weightRoom(b.symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional < minNotional || notional <= 0n) continue;
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIP_BPS });
    cash -= notional;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function sellAll(state: BarsState): SellInput[] {
  const out: SellInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    if (held && held.qty > 0n) out.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS });
  }
  return out;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      pushBar(bar.symbol, Number(bar.o), Number(bar.h), Number(bar.l), Number(bar.c));
      const s = series.get(bar.symbol)!;
      const c = s.closes[s.closes.length - 1];
      // Peak tracks closes since entry: reset while flat so a stale high
      // from before entry cannot trigger the trailing stop at once.
      s.peak = state.positions.has(bar.symbol) ? Math.max(s.peak, c) : c;
    }
    if (state.warmingUp) return [];
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => series.has(s));
    if (symbols.length === 0) return [];
    const bar = state.seq - state.warmupBars;
    const equityUsd = Number(state.equity) / 1e6;
    if (peakEquity === 0) peakEquity = equityUsd;
    peakEquity = Math.max(peakEquity, equityUsd);
    const dd = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;

    const gaps = symbols.map((s) => series.get(s)!.emaF / series.get(s)!.emaS - 1);
    const breadth = gaps.filter((g) => g > 0).length;
    const medGap = median(gaps);
    const med3 = median(symbols.map((s) => ret(series.get(s)!, 3)));
    const med6 = median(symbols.map((s) => ret(series.get(s)!, 6)));
    const anyHeld = symbols.some((s) => state.positions.has(s));

    // Drawdown circuit breaker: flat + cooldown.
    if (dd >= DD_FLAT && anyHeld) {
      coolUntil = bar + COOLDOWN;
      crashed = true;
      targets = new Map(symbols.map((s) => [s, 0]));
      return sellAll(state);
    }
    if (bar < coolUntil && breadth < 5) return [];
    // Crash exit.
    if (bar >= 3 && med3 < CRASH_3H && med6 < CRASH_6H && anyHeld) {
      crashed = true;
      targets = new Map(symbols.map((s) => [s, 0]));
      return sellAll(state);
    }
    // Hourly per-name exits: ATR trailing stop / EMA trend break.
    const exits: SellInput[] = [];
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (!held) continue;
      const s = series.get(symbol)!;
      const c = s.closes[s.closes.length - 1];
      if (c < s.peak - TRAIL_ATR * s.atr || s.emaF < s.emaS * EMA_EXIT) {
        exits.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS });
      }
    }
    if (exits.length > 0) return exits;

    const histBars = Math.min(...symbols.map((s) => series.get(s)!.closes.length));
    const firstRotation = histBars >= 13 && !deployed ? 0 : FIRST_ROTATION;
    // Initial deployment (skipped when warm-up history allows scoring now).
    if (!deployed && bar === 0 && firstRotation !== 0) {
      deployed = true;
      const per = BigInt(Math.floor((INIT_GROSS * equityUsd * 1e6) / symbols.length));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (per < minNotional) return [];
      return symbols.map((symbol): BuyInput => ({
        side: 'buy', symbol, notional_quote_units: per, max_slippage_bps: BUY_SLIP_BPS,
      }));
    }

    const cashUsd = Number(state.cash) / 1e6;
    const surge = crashed && cashUsd > 0.7 * equityUsd && med3 > 0.012 && med6 > 0 && breadth >= 4;
    const isRotation = bar >= firstRotation && ((bar - firstRotation) % ROTATION_EVERY === 0 || surge);
    if (!isRotation) {
      if (targets !== null && bar <= chaseUntil && bar >= firstRotation) return towardTargets(state, equityUsd);
      return [];
    }

    // Rotation: regime gross, dip-buying selection, tilted top-4 targets.
    deployed = true;
    crashed = false;
    const med12 = median(symbols.map((s) => ret(series.get(s)!, 12)));
    const breadth12 = symbols.filter((s) => ret(series.get(s)!, 12) > 0).length;
    let gross: number;
    if (med12 < -0.01 && breadth12 <= 3) gross = 0;
    else if (med12 < 0) gross = GROSS_WEAK;
    else if (breadth >= 5 && medGap > 0) gross = GROSS_BULL;
    else gross = GROSS_MID;
    if (dd >= DD_HALVE) gross *= 0.5;

    const scored = symbols.map((symbol) => {
      const s = series.get(symbol)!;
      const c = s.closes[s.closes.length - 1];
      const vol = Math.max(s.atr / c, 0.002);
      const score =
        0.5 * ((s.emaF / s.emaS - 1) / vol + (0.5 * ret(s, 6)) / (vol * 2.45)) -
        (2 * ret(s, 24)) / (vol * 4.9) +
        (state.positions.has(symbol) ? 1.0 : 0);
      return { symbol, score, qualifies: s.emaF > s.emaS * 0.95 };
    });
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const qual = scored.filter((x) => x.qualifies).slice(0, TOP_K);
    targets = new Map(symbols.map((s) => [s, 0]));
    if (qual.length > 0 && gross > 0) {
      const tilts = TILTS.slice(0, qual.length);
      const tot = tilts.reduce((a, x) => a + x, 0);
      qual.forEach((q, i) => targets!.set(q.symbol, Math.min(CAP_W, (gross * tilts[i]) / tot)));
    }
    chaseUntil = bar + CHASE_BARS;
    return towardTargets(state, equityUsd);
  },
});
