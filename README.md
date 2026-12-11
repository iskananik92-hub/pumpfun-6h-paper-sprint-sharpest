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

- **Entry** — a coin earns a buy only when its curve already holds real SOL
  (past the bundled-launch stage), net SOL flow over a rolling slot window is
  strongly positive from several distinct buyers, the price has climbed over
  the window, and it still sits near its window high. One entry per mint.
- **Sizing** — capped by the harness rule (1% of real reserve per batch) and a
  fixed stake. A position already in profit with flow still arriving earns
  pyramid adds on later slots (never adds to a loser), up to a per-coin cap,
  so runners get size while false starts stay small.
- **Exits** — mechanical: take profit, stop loss, a trailing stop once a
  position has run, a time stop, or an immediate exit when the tape flips to
  heavy net selling. Positions are sold whole.
- **Guardrail probe** — if distinct-mint pace lags the 20-mint round-trip
  guardrail, a tiny buy on a liquid curve is sold on the next batch after it
  lands. Cheap insurance, not a strategy.

Deterministic by construction: no clock, no randomness, no environment reads.

## Run

The grader runs `node /bot/main.ts` (Node 22.18+). `vendor/makefun-bot.ts` is
the kit's SDK shim, copied byte for byte.

## License

MIT — see [LICENSE](LICENSE).
