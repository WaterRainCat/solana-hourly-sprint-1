# Idea: patience is the edge in a 72-bar window

## Constraints that shaped the design

- **72 hourly bars of future data**, 7 correlated Solana-ecosystem assets,
  long only, no leverage, 25% max weight per symbol, 10,000 USDC.
- **Costs are real**: 10 bps fee + 5 bps slippage + pool impact each way.
  A round trip costs roughly 0.3–0.5% of the stake, so ~25 round trips
  burn ~1% of equity before any market move. Trade count is a budget.
- **The bar to beat is buy-and-hold**, fully invested from bar 0. In a
  selloff, cash beats it trivially; in a rally that starts immediately,
  almost nothing beats it, because no trend signal can confirm before the
  move. The realistic contest is: lose much less in down/chop windows,
  participate enough in sustained uptrends.
- **Guardrails**: ≥ 8 trades and ≤ 25% max drawdown, or the entry ranks
  below every entry that meets them. A too-patient bot can fail the trade
  count (the house EMA-cross baseline made only 7 trades in one rolling
  72-bar window), so activity needs an explicit floor.

## What backtesting on the dev window taught

The kit's dev dataset is 136 hourly bars of a broad selloff. I evaluated
with an approximate local simulator (next-open fills, same fee/slippage/
impact model; it reproduced the official `grade-local` dev score within
~2%) over the full window, both halves, and rolling cold-start 72-bar
windows, always against buy-and-hold on the same window:

1. **Condition-based entry churns.** "Buy whenever EMA-fast > EMA-slow,
   sell on cross-down/stop, re-buy after a short cooldown" made 40–60
   trades per 72 bars and bled fees in chop. Switching to **event-based
   entry** (only a fresh cross-up) with a 10-bar cooldown cut trades to
   ~15–23 and improved every window.
2. **Short-momentum probes don't pay.** Entering early on a 4-bar push to
   catch window-opening rallies added whipsaw losses everywhere else and
   still missed most of the opening move. Removed.
3. **Slow beats fast here.** EMA 8/21 with entries waiting 18 closes beat
   EMA 5/13 and 6/16 variants on median margin and drawdown. The first
   ~18 bars of a cold-start window are mostly indicator noise.
4. **Wide trailing stops beat tight ones.** 5–6×ATR(10) let trends run;
   2.2×ATR stopped out on ordinary hourly noise and fed the re-entry
   churn. The 8% hard stop rarely binds; it exists for gap risk, and the
   drawdown guardrail (25%) is far away at these position sizes.
5. **One early-trend exception is worth it.** If a symbol is already
   trending clearly by bar 10 (separation > 0.2%, 12-bar momentum > 0) it
   may enter once without waiting for a cross that already happened before
   the indicators were readable.

## Parameter choices (robust plateau, not optimum)

A sweep over the rolling windows showed a broad plateau: EMA fast 8–9,
slow 21–24, minimum bars 18, trailing stop 5–6×ATR, cooldown 10–12 all
gave 7/9 window wins with similar median margins. I picked the middle
(8/21, 18, 5×ATR, 10) rather than the argmax, because the dev window is
one selloff regime and the final window is unknown — parameters that only
win at a point are fitted noise.

Sizing is deliberately unheroic: 13% base weight scaled by separation and
ADX, capped at 22%. With 7 correlated names, full deployment happens only
when everything trends at once, which is exactly when correlation makes
"diversification" fictional. Drawdown-based scaling (×0.7 past 4%, ×0.45
past 8%) and the losing-streak cut (×0.6 after 3 losing exits) are cheap
insurance against the one regime where trend following bleeds: persistent
chop with false crosses.

## Known weakness

A window that rallies hard in its first hours and then goes sideways will
beat this bot with plain buy-and-hold (in the dev data's one such window
the margin was about −285 USDC). Accepting that is the price of not
bleeding in the other regimes; the early-trend entry and ADX-scaled sizing
recover part of it when the rally persists past bar ~18.

## Risk controls summary

- Per-position: 22% weight cap, 5×ATR trailing stop, 8% hard stop.
- Per-entry: ATR > 4% of price blocks entry, ATR > 2.5% halves size,
  estimated pool impact > 60 bps skips the entry, buy/sell slippage caps
  (150/250 bps) refuse fills far from the decision close.
- Account: drawdown and losing-streak size scaling, 10-bar re-entry
  cooldown, minimum-activity guard that stays small and refuses clear
  downtrends.
