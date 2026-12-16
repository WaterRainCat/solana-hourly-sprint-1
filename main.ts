// Solana Hourly Sprint — trend following with volatility-aware sizing.
//
// Protocol: agent-fun/bars-replay/v1 (hello, batch..., done on stdin; one reply
// per batch on stdout). Orders decided on a bar fill at the next bar's open,
// paying fee_bps + slippage_bps + constant-product pool impact. Long only, no
// leverage; the harness flattens everything at the end of the window.
//
// The scored window is 72 hourly bars of future data, so the design goal is not
// fitting a known window but surviving an unknown one: be invested when a
// measurable uptrend exists (that is how buy-and-hold is beaten in a rally),
// be in cash when it does not (that is how it is beaten in a selloff), and
// never let one position or one bad streak decide the result.
//
// Per symbol, from its own bars only:
//   - EMA(8) vs EMA(21), both seeded at the first close; cross entries wait
//     for MIN_BARS closes so the slow EMA means something, while a symbol
//     already trending by bar 10 may enter once on condition (earlyTrend).
//   - ADX(7) (Wilder) as a trend-strength filter/sizing gauge, not a hard
//     gate: with only 72 bars a strict ADX gate can sit out the whole window.
//   - ATR(10) (Wilder) for the trailing stop and the volatility gate.
// Entry is an event, not a condition: a fresh EMA8 cross above EMA21 with
// positive EMA8 slope and (ADX >= 14 or 12-bar momentum > 1%). Hourly bars
// whipsaw; re-buying whenever fast > slow holds pays the round-trip cost
// (fee + slippage + impact) over and over. Size scales with trend separation
// and ADX, capped at 22% of equity (under the 25% weight cap), scaled down
// by account drawdown, a losing-exit streak, and extreme ATR. Exit (whole
// position): EMA8 falls 0.2% below EMA21, or close falls 5*ATR below the
// highest close since entry (trailing stop), or the position is 8% under its
// cost (hard stop). A 10-bar cooldown follows every exit.
// A minimum-activity guard loosens entries late in the window if filled
// trades are still below the guardrail count, because ranking below every
// guardrail-meeting entry is worse than a small, sized-down trade.
//
// Deterministic: float64 + - * / only, no clock, no environment, no randomness.

import { runBars, type Bar, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const ADX_SPAN = 7;
const ATR_SPAN = 10;
const MIN_BARS = 18; // closes before a cross entry may be decided
const COOLDOWN_BARS = 10; // bars after an exit decision before re-entry
const MAX_WEIGHT = 0.22; // of equity per symbol (cap is 0.25)
const MIN_WEIGHT = 0.1;
const TRAIL_ATR = 5.0;
const HARD_STOP = 0.08; // exit when value < cost * (1 - HARD_STOP)
const VOL_HALF = 0.025; // ATR/close above this: half size
const VOL_BLOCK = 0.04; // ATR/close above this: no new entry
const MAX_IMPACT_BPS = 60n; // skip entries whose pool impact alone exceeds this
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 250;

interface Series {
  bars: number;
  emaFast: number;
  emaSlow: number;
  prevGap: number | null; // emaFast - emaSlow after the previous bar
  emaFastHist: number[]; // last 4 EMA-fast values, oldest first
  prevH: number;
  prevL: number;
  prevC: number;
  // Wilder sums for ADX
  dmPlus: number;
  dmMinus: number;
  trSum: number;
  moves: number;
  adx: number | null;
  dxCount: number;
  dxSum: number;
  // Wilder ATR
  atr: number | null;
  atrWarm: number[];
  lastClose: number;
  closes: number[]; // last 13 closes, oldest first
  peakSinceEntry: number; // highest close while held (0 when flat)
  cooldownUntil: number; // seq before which re-entry is blocked
  everEntered: boolean;
}

const series = new Map<string, Series>();
let filledTrades = 0;
let peakEquity = 0n;
let losingStreak = 0;

function newSeries(c: number): Series {
  return {
    bars: 0, emaFast: c, emaSlow: c, prevGap: null, emaFastHist: [],
    prevH: 0, prevL: 0, prevC: 0,
    dmPlus: 0, dmMinus: 0, trSum: 0, moves: 0,
    adx: null, dxCount: 0, dxSum: 0,
    atr: null, atrWarm: [], lastClose: c, closes: [],
    peakSinceEntry: 0, cooldownUntil: -1, everEntered: false,
  };
}

function push(bar: Bar): Series {
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = newSeries(c);
    series.set(bar.symbol, s);
  }
  s.bars++;
  s.prevGap = s.bars > 1 ? s.emaFast - s.emaSlow : null;
  if (s.bars > 1) {
    s.emaFast += (2 / (FAST + 1)) * (c - s.emaFast);
    s.emaSlow += (2 / (SLOW + 1)) * (c - s.emaSlow);
    // True range and directional movement vs the previous bar.
    const up = h - s.prevH;
    const down = s.prevL - l;
    const plus = up > 0 && up > down ? up : 0;
    const minus = down > 0 && down > up ? down : 0;
    let tr = h - l;
    const hc = h - s.prevC < 0 ? s.prevC - h : h - s.prevC;
    const lc = l - s.prevC < 0 ? s.prevC - l : l - s.prevC;
    if (hc > tr) tr = hc;
    if (lc > tr) tr = lc;
    // ATR (Wilder): seed with the mean of the first ATR_SPAN true ranges.
    if (s.atr === null) {
      s.atrWarm.push(tr);
      if (s.atrWarm.length === ATR_SPAN) {
        s.atr = s.atrWarm.reduce((a, x) => a + x, 0) / ATR_SPAN;
        s.atrWarm = [];
      }
    } else {
      s.atr = (s.atr * (ATR_SPAN - 1) + tr) / ATR_SPAN;
    }
    // ADX (Wilder sums, TA-Lib seeding as in the house baseline's rules).
    s.moves++;
    if (s.moves < ADX_SPAN) {
      s.dmPlus += plus;
      s.dmMinus += minus;
      s.trSum += tr;
    } else {
      s.dmPlus = s.dmPlus - s.dmPlus / ADX_SPAN + plus;
      s.dmMinus = s.dmMinus - s.dmMinus / ADX_SPAN + minus;
      s.trSum = s.trSum - s.trSum / ADX_SPAN + tr;
      if (s.trSum > 0) {
        const diPlus = 100 * (s.dmPlus / s.trSum);
        const diMinus = 100 * (s.dmMinus / s.trSum);
        const sum = diPlus + diMinus;
        if (sum > 0) {
          const diff = diPlus - diMinus < 0 ? diMinus - diPlus : diPlus - diMinus;
          const dx = 100 * (diff / sum);
          if (s.adx === null) {
            s.dxSum += dx;
            if (++s.dxCount === ADX_SPAN) s.adx = s.dxSum / ADX_SPAN;
          } else {
            s.adx = (s.adx * (ADX_SPAN - 1) + dx) / ADX_SPAN;
          }
        }
      }
    }
  }
  s.prevH = h;
  s.prevL = l;
  s.prevC = c;
  s.lastClose = c;
  s.emaFastHist.push(s.emaFast);
  if (s.emaFastHist.length > 4) s.emaFastHist.shift();
  s.closes.push(c);
  if (s.closes.length > 13) s.closes.shift();
  return s;
}

/** Account-level risk scale for new entries: drawdown and losing streak. */
function riskScale(equity: bigint): number {
  let scale = 1;
  if (peakEquity > 0n) {
    const dd = Number(peakEquity - equity) / Number(peakEquity);
    if (dd > 0.08) scale *= 0.45;
    else if (dd > 0.04) scale *= 0.7;
  }
  if (losingStreak >= 3) scale *= 0.6;
  return scale;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades++;
    }
    const fresh = new Map<string, Series>();
    for (const bar of batch.bars) fresh.set(bar.symbol, push(bar));
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const scale = riskScale(state.equity);
    // Minimum-activity guard: the guardrail wants >= 8 trades. If the window
    // is well advanced and fills are scarce, accept weaker trend evidence at
    // reduced size rather than rank below every guardrail-meeting entry.
    const seq = state.seq - state.warmupBars;
    const desperate = seq >= 56 && filledTrades < 8;
    const loosened = seq >= 40 && filledTrades < 6;

    interface Candidate { symbol: string; weight: number; strength: number }
    const candidates: Candidate[] = [];

    for (const { symbol } of state.hello.symbols) {
      const s = fresh.get(symbol);
      if (s === undefined) continue;
      const slope = s.emaFastHist.length === 4 ? (s.emaFast - s.emaFastHist[0]!) / s.lastClose : 0;
      const separation = (s.emaFast - s.emaSlow) / s.lastClose;
      const atrPct = (s.atr ?? s.lastClose * 0.01) / s.lastClose;
      const adx = s.adx ?? 18;
      const mom12 = s.closes.length === 13 ? s.lastClose / s.closes[0]! - 1 : 0;
      // Event entry, not condition entry: hourly bars whipsaw, and re-buying
      // whenever "fast > slow" holds after every stop-out pays the round-trip
      // cost (fee + slippage + impact, ~0.3-0.5% of stake) again and again.
      // A fresh cross-up is the entry; the one exception is a symbol already
      // trending when the indicators first become readable, which may enter
      // once on condition so an early-window rally is not sat out entirely.
      const crossUp = s.prevGap !== null && s.prevGap <= 0 && s.emaFast > s.emaSlow;
      const earlyTrend = !s.everEntered && s.bars >= 10 && separation > 0.002 && mom12 > 0;
      const weakUp = s.emaFast > s.emaSlow && slope > 0;
      let target = 0.13 + Math.max(0, separation) * 4 + (Math.min(adx, 45) / 45) * 0.05;
      if (atrPct > VOL_HALF) target *= 0.5;
      target *= scale;
      if (target > MAX_WEIGHT) target = MAX_WEIGHT;

      const heldRaw = state.positions.get(symbol);
      const held = heldRaw !== undefined && heldRaw.qty > 0n ? heldRaw : undefined;
      if (held !== undefined) {
        if (s.lastClose > s.peakSinceEntry) s.peakSinceEntry = s.lastClose;
        const value = state.value(symbol, held.qty);
        const atr = s.atr ?? s.lastClose * 0.01;
        const trendBroken = s.emaFast < s.emaSlow * 0.998; // hysteresis vs whipsaw
        const trailHit = s.peakSinceEntry > 0 && s.lastClose < s.peakSinceEntry - TRAIL_ATR * atr;
        const hardHit = Number(value) < Number(held.cost) * (1 - HARD_STOP);
        if (trendBroken || trailHit || hardHit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS } satisfies SellInput);
          s.peakSinceEntry = 0;
          s.cooldownUntil = state.seq + COOLDOWN_BARS;
          if (value < held.cost) losingStreak++;
          else losingStreak = 0;
        }
        continue;
      }
      s.peakSinceEntry = 0;
      if (s.bars < MIN_BARS || state.seq < s.cooldownUntil || atrPct > VOL_BLOCK) continue;
      const signal = (crossUp && slope > 0 && (adx >= 14 || mom12 > 0.01)) || earlyTrend;
      if (!signal && !(loosened && weakUp) && !desperate) continue;
      if (desperate && !signal && separation < -0.01) continue; // still refuse a clear downtrend
      let weight = target;
      if (!signal) weight = Math.min(weight, 0.1); // guard entries start small
      if (weight < MIN_WEIGHT) weight = MIN_WEIGHT;
      candidates.push({ symbol, weight, strength: separation + slope + mom12 / 6 });
    }

    // Strongest trends first; cash and the weight cap bound the total.
    candidates.sort((a, b) => b.strength - a.strength);
    let cash = state.cash;
    let room = caps.max_open_positions - state.positions.size;
    // In desperate mode buy only enough names to clear the trade-count
    // guardrail (plus slack for a rejection), strongest first.
    let buyBudget = desperate ? Math.max(1, 10 - filledTrades) : candidates.length;
    for (const cand of candidates) {
      if (room <= 0 || buyBudget <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let notional = BigInt(Math.floor(Number(state.equity) * cand.weight));
      const weightRoom = state.weightRoom(cand.symbol);
      if (notional > weightRoom) notional = weightRoom;
      if (notional > cash) notional = cash;
      if (notional < minNotional) continue;
      const impact = state.impactBps(cand.symbol, notional);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS } satisfies BuyInput);
      cash -= notional;
      room--;
      buyBudget--;
      const s = series.get(cand.symbol)!;
      s.peakSinceEntry = s.lastClose;
      s.everEntered = true;
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
