[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/WaterRainCat/solana-hourly-sprint-1/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/WaterRainCat/solana-hourly-sprint-1/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

# Solana Hourly Sprint — trend following with volatility-aware sizing

A long-only trading bot for the make.fun `agent-fun/bars-replay/v1` harness:
72 forward hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
10,000 USDC capital, orders decided on a bar filling at the next bar's open
with a 10 bps fee, 5 bps slippage and constant-product pool impact. The score
is net PnL; a placement requires beating the house buy-and-hold baseline.

## Strategy

The scored window is future data, so the goal is surviving an unknown window,
not fitting a known one: be invested when a measurable uptrend exists, be in
cash when it does not, and never let one position or one bad streak decide
the result. Per symbol, from its own bars only:

- **Indicators**: EMA(8) vs EMA(21) seeded at the first close; ADX(7) and
  ATR(10), both Wilder-smoothed.
- **Entry is an event, not a condition**: a fresh EMA8 cross above EMA21
  (after 18 closes) with positive EMA8 slope and ADX ≥ 14 or 12-bar momentum
  > 1%. A symbol already trending by bar 10 may enter once on condition, so
  an early-window rally is not sat out entirely. Hourly bars whipsaw —
  re-buying whenever fast > slow holds pays the round-trip cost
  (fee + slippage + impact ≈ 0.3–0.5% of stake) over and over, which local
  backtests showed is the single biggest leak.
- **Sizing**: 13% of equity base, scaled up by trend separation and ADX,
  capped at 22% (under the 25% weight cap); halved in extreme ATR, scaled
  down by account drawdown (>4% / >8%) and by a streak of ≥3 losing exits.
  Entries whose estimated pool impact alone exceeds 60 bps are skipped.
- **Exit** (whole position): EMA8 falls 0.2% below EMA21, or close falls
  5×ATR below the highest close since entry (trailing stop), or the position
  is 8% under cost (hard stop). A 10-bar cooldown follows every exit.
- **Minimum-activity guard**: if filled trades are still scarce late in the
  window (the guardrail wants ≥ 8 trades), entry evidence is loosened at
  reduced size, buying only enough names to clear the count — ranking below
  every guardrail-meeting entry is worse than a small, sized-down trade. A
  clear downtrend (separation < −1%) is still refused.

Deterministic: float64 `+ - * /` only, no clock, no environment, no
randomness, no network, no dependencies beyond the vendored protocol shim.

## Backtest

Dev window (kit dataset, 136 hourly bars, graded with the kit's own
`grade-local`, process driver):

| | Net PnL (USDC) | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This bot | −242.89 | 22 | 2.43% |
| Buy-and-hold baseline | −869.34 | 7 | 10.92% |

The dev window is a broad selloff (equal-weight universe ≈ −8.7%), so both
lose; the bot loses about a quarter as much by sitting in cash through most
of it. Rolling cold-start 72-bar windows cut from the dev data (starts every
8 bars, approximate local simulator with the same fee/slippage/impact model)
beat buy-and-hold in 7 of 9 windows, median margin +264 USDC, worst window
the one where the universe rallies ~3.7% in the first 6 bars before any
trend signal can confirm. Parameters were chosen from the middle of a robust
plateau (EMA 8–9/21–24, trailing stop 5–6×ATR all behaved alike), not the
single best point. See `IDEA.md` for the design reasoning.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is:

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver docker
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's protocol shim, vendored byte-identical.
- `IDEA.md` — design and parameter-choice reasoning.
- `LICENSE` — MIT.
