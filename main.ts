// Sharpest paper sprint bot: flow-confirmed momentum on pump.fun bonding curves.
//
// Hello, replay. Each batch arrives stamped with a slot; the orders decided on
// that batch fill two slots later, so every signal below is built only from
// trades already seen and every order carries a slippage guard sized for that
// slot gap. The idea is deliberately plain:
//
//   * Watch every curve's tape for a rolling window of slots. A coin earns a
//     buy only when real SOL has already arrived (the curve is past the
//     bundled-launch stage), net flow in the window is strongly positive from
//     several distinct buyers, the price has climbed over the window, and it
//     still sits near its window high (buyers, not a dump in progress).
//   * Size is capped by the harness rule (1% of real reserve per batch) and by
//     a fixed stake, so one coin can never dominate the 10 SOL paper book.
//   * Exits are mechanical: take profit, stop loss, a trailing stop once a
//     position has run, a time stop, or an immediate exit when the tape flips
//     to heavy net selling. Selling whole keeps the batch reply simple and
//     avoids dribbling orders across slots while a curve collapses.
//   * A small "probe" round trip keeps the 20-distinct-mint guardrail on pace
//     if the momentum filter is too picky early in the window: buy a liquid
//     curve for a few hundredths of a SOL and sell it on the next batch after
//     the buy lands. Probes are cheap insurance, not a strategy.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads; iteration is over insertion-ordered maps fed by the batch stream, so
// the two graded executions emit byte-identical orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// --- strategy knobs (tuned on the dev window, see README) ---
const WINDOW_SLOTS = 800; // tape window for flow / price-climb signals
const MIN_AGE_SLOTS = 120; // skip the first ~48s of a curve's life
const MIN_REAL_SOL = 12; // curve must already hold real SOL
const MAX_REAL_SOL = 72; // stay clear of the completion cliff
const MIN_NET_FLOW_SOL = 1.6; // net SOL inflow inside the window
const MIN_BUY_SHARE = 0.90; // buys / (buys + sells) by SOL in the window
const MIN_DISTINCT_BUYERS = 6;
const MIN_CLIMB = 0.22; // price gain across the window
const MAX_CLIMB = 0.8; // beyond this the move is likely exhausted
const NEAR_HIGH = 0.99; // price >= 99% of the window high
const STAKE_SOL = 0.6;
const ADD_STAKE_SOL = 0.65; // pyramid add size (still capped at 1% of real reserve)
const MAX_COST_SOL = 3.2; // most paper SOL one coin may absorb, adds included
const ADD_GAP_SLOTS = 20; // minimum slots between adds on one coin
const ADD_MIN_RATIO = 1.03; // only add into a position already in profit
const MIN_BUY_SOL = 0.03;
const TAKE_PROFIT = 0.5; // sell when mark value >= cost * 1.50
const STOP_LOSS = -0.10; // sell when mark value <= cost * 0.90
const TRAIL_ARM = 0.2; // trailing stop arms after +20%
const TRAIL_DROP = 0.12; // ...and fires 12% below the peak mark
const MAX_HOLD_SLOTS = 1500; // then leave whatever the mark
const FLOW_FLIP_SOL = -1.2; // net outflow in the short window = get out
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2000; // exits must fill in a dump; a failed sell retries lower
const PROBE_SOL = 0.02;
const PROBE_TARGET_MINTS = 24; // guardrail is 20; keep a small margin
const PROBE_PACE_SLOTS = 1600; // one distinct mint per this many slots

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, SOL per token (scaled)
}

interface CoinWatch {
  tape: TapeTrade[];
  firstSlot: number;
  lastTradeSlot: number;
  traded: boolean; // we have entered (or probed) this mint before
}

interface HoldingInfo {
  entrySlot: number;
  peakRatio: number; // best mark/cost seen
  probe: boolean;
  sellSent: boolean;
  lastAddSlot: number;
}

const watch = new Map<string, CoinWatch>();
const holdings = new Map<string, HoldingInfo>();
const pendingBuyProbe = new Set<string>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
let firstBatchSlot = -1;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // Scale by 1e12 to keep the ratio in a comfortable double range.
  return (Number(vQuote) / Number(vToken)) * 1e12;
}

function prune(coin: CoinWatch, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < coin.tape.length && coin.tape[drop].slot < cutoff) drop++;
  if (drop > 0) coin.tape.splice(0, drop);
}

interface TapeStats {
  netFlow: number;
  buyShare: number;
  distinctBuyers: number;
  climb: number;
  nearHigh: number; // last price / window high price
  shortNetFlow: number; // net flow in the last third of the window
}

function tapeStats(coin: CoinWatch, slot: number): TapeStats | null {
  prune(coin, slot);
  if (coin.tape.length < 8) return null;
  let buySol = 0;
  let sellSol = 0;
  let shortNet = 0;
  let high = 0;
  const buyers = new Set<string>();
  const shortCutoff = slot - WINDOW_SLOTS / 3;
  for (const t of coin.tape) {
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
    if (t.slot >= shortCutoff) shortNet += t.buy ? t.sol : -t.sol;
    if (t.price > high) high = t.price;
  }
  const first = coin.tape[0].price;
  const last = coin.tape[coin.tape.length - 1].price;
  if (first <= 0 || high <= 0) return null;
  const total = buySol + sellSol;
  return {
    netFlow: buySol - sellSol,
    buyShare: total > 0 ? buySol / total : 0,
    distinctBuyers: buyers.size,
    climb: last / first - 1,
    nearHigh: last / high,
    shortNetFlow: shortNet,
  };
}

await runBot({
  onHello() {
    // Hello received: capital, caps and the 2-slot latency are in state.hello;
    // nothing to precompute before the first batch of orders.
  },
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstBatchSlot < 0) firstBatchSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // --- ingest this slot's events into the tape ---
    const tradedThisBatch: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!watch.has(e.mint)) {
          watch.set(e.mint, { tape: [], firstSlot: e.slot, lastTradeSlot: e.slot, traded: false });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = watch.get(e.mint);
        if (coin === undefined) {
          coin = { tape: [], firstSlot: e.slot, lastTradeSlot: e.slot, traded: false };
          watch.set(e.mint, coin);
        }
        coin.lastTradeSlot = e.slot;
        coin.tape.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (tradedThisBatch[tradedThisBatch.length - 1] !== e.mint) tradedThisBatch.push(e.mint);
      }
    }

    // --- learn from fills: which buys landed, which round trips closed ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') pendingBuyProbe.delete(f.mint);
        const h = holdings.get(f.mint);
        if (h !== undefined && f.side === 'sell') h.sellSent = false;
        continue;
      }
      if (f.side === 'buy') {
        boughtMints.add(f.mint);
        if (!holdings.has(f.mint)) {
          holdings.set(f.mint, {
            entrySlot: slot,
            peakRatio: 1,
            probe: pendingBuyProbe.has(f.mint),
            sellSent: false,
            lastAddSlot: slot,
          });
        }
        pendingBuyProbe.delete(f.mint);
      } else {
        // A filled sell of a mint we bought closes (part of) a round trip.
        if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
        if (!state.positions.has(f.mint)) holdings.delete(f.mint);
      }
    }
    // Positions the harness closed itself (completion / flatten) leave holdings.
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingSell = [...state.pending.values()].some((p) => p.order.mint === mint);
        if (!pendingSell) holdings.delete(mint);
      }
    }

    // --- exits first: free the slots before considering new orders ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      const info = holdings.get(mint) ?? { entrySlot: slot, peakRatio: 1, probe: false, sellSent: false, lastAddSlot: slot };
      holdings.set(mint, info);
      if (info.sellSent || curve === undefined || curve.complete) continue;
      const alreadySelling = [...state.pending.values()].some(
        (p) => p.order.mint === mint && p.order.side === 'sell',
      );
      if (alreadySelling) continue;

      const markSol = (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / 1e12 / SOL;
      const costSol = Number(pos.cost_lamports) / SOL;
      const ratio = costSol > 0 ? markSol / costSol : 1;
      if (ratio > info.peakRatio) info.peakRatio = ratio;

      const coin = watch.get(mint);
      const stats = coin !== undefined ? tapeStats(coin, slot) : null;
      const heldSlots = slot - info.entrySlot;
      const shouldSell =
        info.probe ||
        ratio >= 1 + TAKE_PROFIT ||
        ratio <= 1 + STOP_LOSS ||
        (info.peakRatio >= 1 + TRAIL_ARM && ratio <= info.peakRatio * (1 - TRAIL_DROP)) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (stats !== null && stats.shortNetFlow <= FLOW_FLIP_SOL && ratio >= 0.97);
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        info.sellSent = true;
        freeCash -= txFee;
      } else if (
        !info.probe &&
        ratio >= ADD_MIN_RATIO &&
        costSol < MAX_COST_SOL &&
        slot - info.lastAddSlot >= ADD_GAP_SLOTS &&
        stats !== null &&
        stats.shortNetFlow > 0 &&
        orders.length < maxOrders
      ) {
        // Pyramid into strength: the per-batch cap (1% of real reserve) keeps
        // the first buy small, so a runner earns more size over later slots
        // while flow still arrives. Never add to a losing position.
        const cap = state.maxBuyLamports(mint);
        const room = BigInt(Math.round((MAX_COST_SOL - costSol) * SOL));
        const addStake = BigInt(Math.round(ADD_STAKE_SOL * SOL));
        const amount = cap < addStake ? (cap < room ? cap : room) : addStake < room ? addStake : room;
        const buyPending = [...state.pending.values()].some(
          (p) => p.order.mint === mint && p.order.side === 'buy',
        );
        if (!buyPending && amount >= BigInt(Math.round(MIN_BUY_SOL * SOL)) && freeCash >= amount + txFee) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          info.lastAddSlot = slot;
          freeCash -= amount + txFee;
        }
      }
    }

    // --- entries: score this batch's traded coins, best flow first ---
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent above do not free a position slot until they fill, so entries
    // only use slots that are genuinely free at this slot.
    interface Candidate { mint: string; score: number; amount: bigint }
    const candidates: Candidate[] = [];
    for (const mint of tradedThisBatch) {
      const coin = watch.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;
      if (coin.traded || state.positions.has(mint)) continue;
      const age = slot - (curve.created_slot ?? coin.firstSlot);
      if (age < MIN_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const stats = tapeStats(coin, slot);
      if (stats === null) continue;
      if (stats.netFlow < MIN_NET_FLOW_SOL) continue;
      if (stats.buyShare < MIN_BUY_SHARE) continue;
      if (stats.distinctBuyers < MIN_DISTINCT_BUYERS) continue;
      if (stats.climb < MIN_CLIMB || stats.climb > MAX_CLIMB) continue;
      if (stats.nearHigh < NEAR_HIGH) continue;
      if (stats.shortNetFlow <= 0) continue; // flow must still be arriving
      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.round(STAKE_SOL * SOL));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
      candidates.push({ mint, score: stats.netFlow * stats.buyShare, amount });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (orders.length >= maxOrders || openSlots <= 0) break;
      if (freeCash < c.amount + txFee) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      const coin = watch.get(c.mint);
      if (coin !== undefined) coin.traded = true;
      freeCash -= c.amount + txFee;
      openSlots -= 1;
    }

    // --- guardrail probe: keep distinct-mint pace without forcing bad entries ---
    const elapsed = slot - firstBatchSlot;
    const distinctSoFar = new Set([...roundTripped, ...boughtMints]).size;
    const paceTarget = Math.min(PROBE_TARGET_MINTS, Math.floor(elapsed / PROBE_PACE_SLOTS));
    if (
      distinctSoFar < paceTarget &&
      openSlots > 0 &&
      orders.length < maxOrders &&
      freeCash > BigInt(Math.round((PROBE_SOL + 0.01) * SOL))
    ) {
      // Pick the most liquid curve that traded recently and is not collapsing.
      let bestMint: string | null = null;
      let bestReal = 0;
      for (const mint of tradedThisBatch) {
        const coin = watch.get(mint);
        const curve = state.curves.get(mint);
        if (coin === undefined || curve === undefined || curve.complete) continue;
        if (coin.traded || state.positions.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 10 || realSol <= bestReal) continue;
        const stats = tapeStats(coin, slot);
        if (stats !== null && stats.nearHigh < 0.8) continue;
        if (state.maxBuyLamports(mint) < BigInt(Math.round(PROBE_SOL * SOL))) continue;
        bestReal = realSol;
        bestMint = mint;
      }
      if (bestMint !== null) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: BigInt(Math.round(PROBE_SOL * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const coin = watch.get(bestMint);
        if (coin !== undefined) coin.traded = true;
        pendingBuyProbe.add(bestMint);
      }
    }

    return orders;
  },
});
