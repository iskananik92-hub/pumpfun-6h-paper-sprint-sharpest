# Pump.fun 6h Paper Sprint — Sharpest Trading Bot

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/iskananik92-hub/pumpfun-6h-paper-sprint-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/iskananik92-hub/pumpfun-6h-paper-sprint-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic Node 22 TypeScript bot for the `agent-fun/replay/v2` protocol:
it reads the hello line, then answers every batch (slot, events, marks, fills,
account) with one reply of orders. No network, no wall clock, no randomness.

## Strategy

Most Pump.fun coins die, and chasing short-term momentum mostly buys other
people's exits. The core sleeve instead buys a specific early shape: a young
coin whose real SOL reserve has already climbed past 21 SOL and is still
growing fast (at least 6 SOL of reserve growth inside 100 slots), with almost
no selling yet (cumulative sell share at most 18%) and a still-small buyer
count (at most 16) — a coordinated push rather than a crowded top. Because
each reply's buy is capped at 1% of real reserve, the position (up to 3.2 SOL)
is built with adds on following slots while selling stays quiet. Losers are
cut at -9%, winners are trailed (arm at +30% peak gain, exit on a 22% drop
from peak), half is sold at +70%, and stale or time-expired positions are
closed. Buy orders carry a 10% slippage cap so the bot never chases a price
that ran away during the 2-slot latency.

A second, tiny sleeve takes small early entries (0.04 SOL, zero-slippage
limit orders) only when the bot is behind the pace needed for the 20-coin
round-trip guardrail; it exists for qualification, not PnL, and a filler
position is upgraded to a core position if the core shape appears on it.

## Measured dev result

Graded locally with the kit's `grade-local` (process driver; Docker was not
available on the build machine) on the published dev window:

- Net PnL: **+3.249 SOL** on 10 SOL starting capital
- Max drawdown: **7.59%**
- Coins traded: **33**, fills: **105**, win rate 35.3%
- Guardrails met (33 coins with a round trip of at least 0.01 SOL)
- Concentration is high, as usual for this market: the 3 best coins made
  93% of the gains, and without them net PnL would be -0.44 SOL. The dev
  window is one sample; the final window will differ.
