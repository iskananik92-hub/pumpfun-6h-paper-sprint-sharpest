# Pump.fun 6h Paper Sprint — Flow-Confirmed Momentum Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/iskananik92-hub/pumpfun-6h-paper-sprint-sharpest/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/iskananik92-hub/pumpfun-6h-paper-sprint-sharpest/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6h Paper Sprint](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
(pumpfun-replay template, `agent-fun/replay/v2` protocol, ranked by net PnL).
Paper money only: 10 SOL of simulated capital, at most 5 open positions, no
real funds and no real trades.

## Strategy

Hello, replay: each batch is stamped with a slot and the orders decided on it
fill two slots later, so signals use only trades already seen and every order
carries a slippage guard sized for that slot gap.

- **Entry** — a coin earns a buy only when its curve already holds at least
  12 SOL of real reserve (past the bundled-launch stage), net SOL flow over a
  rolling 800-slot tape window is at least +1.6 SOL from at least 6 distinct
  buyers with a 90% buy share, the price has climbed 22–80% over the window,
  and it still sits within 1% of its window high. One entry per mint.
- **Sizing** — 0.6 SOL initial stake, capped by the harness rule (1% of real
  reserve per batch). A position already in profit (mark at least 1.03x cost)
  with flow still arriving earns 0.65 SOL pyramid adds at most every 20 slots
  (never adds to a loser), up to 3.2 SOL total cost per coin, so confirmed
  runners get size while false starts stay small.
- **Exits** — mechanical and fast: take profit at +50%, stop loss at −10%, a
  trailing stop armed at +20% that fires 12% below the peak mark, a 1500-slot
  time stop, or an immediate exit when short-window net flow flips below
  −1.2 SOL. Positions are sold whole with a wide 2000 bps sell slippage guard
  so exits actually fill during a dump instead of failing and retrying lower;
  buys carry an 800 bps guard for the 2-slot fill latency.
- **Guardrail probe** — if distinct-mint pace lags the 20-mint round-trip
  guardrail, a tiny buy on a liquid curve is sold on the next batch after it
  lands. Cheap insurance, not a strategy.

Deterministic by construction: no clock, no randomness, no environment reads.

## Run

The grader runs `node /bot/main.ts` (Node 22.18+). `vendor/makefun-bot.ts` is
the kit's SDK shim, copied byte for byte.

## License

MIT — see [LICENSE](LICENSE).
