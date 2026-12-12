// Pump.fun 6h paper sprint bot.
// Protocol: agent-fun/replay/v2. The harness sends a hello line, then batch
// messages (each batch carries a slot, events, marks, fills and the account);
// we answer every batch with exactly one reply holding our orders for that
// slot. All decisions are deterministic functions of the batch stream: no
// wall clock, no randomness, only slot arithmetic.
//
// Strategy, in one paragraph: most Pump.fun coins die, and chasing short
// momentum buys other people's exits. The coins that keep going share a
// shape early on: the real SOL reserve climbs fast (several SOL within
// ~100 slots), almost nobody has sold yet, and the buyer count is still
// small — a coordinated push rather than a crowded top. We buy only that
// shape, in size (the per-reply cap is 1% of real reserve, so we add on
// following slots while the push stays clean), cut losers at -9%, trail
// winners, and take half off after a large gain. A second, tiny sleeve
// takes small early entries only when we are behind the pace needed for
// the 20-coin round-trip guardrail; it exists for qualification, not PnL.
import * as readline from "node:readline";

const SOL = 1e9;

const CORE = {
  minReal: 21, // SOL of real reserve: the push is already proven
  maxReal: 70,
  maxAgeSlots: 900,
  growthWindow: 100, // slots
  growthMin: 6, // SOL of real-reserve growth inside the window
  sellShareMax: 0.18, // cumulative sell volume / total volume
  buyersMax: 16, // distinct buyers so far
  posCap: 3.2 * SOL, // max cost per core position
  addSellShareMax: 0.12, // only add while sells stay this quiet
  stopLoss: -0.09,
  trailArm: 0.3,
  trailDrop: 0.22,
  takeProfit: 0.7, // sell half at +70%
  timeStopSlots: 1200,
  timeStopGain: 0.05,
  hardHoldSlots: 6000,
  staleSlots: 300,
  staleGain: 0.2,
  buySlipBps: 1000, // do not chase more than +10% over the decision slot
  sellSlipBps: 10000, // exits always go through
};

const FILLER = {
  minReal: 6,
  maxReal: 35,
  maxAgeSlots: 2,
  sellShareMax: 0.05,
  buyersMin: 7,
  size: 0.04 * SOL,
  stopLoss: -0.06,
  trailArm: 0.2,
  trailDrop: 0.14,
  takeProfit: 0.35,
  timeStopSlots: 450,
  hardHoldSlots: 1500,
  buySlipBps: 0, // limit order: fill only if price has not run away
  sellSlipBps: 10000,
  // Guardrail pace: 20 round trips per 6h window (~54000 slots). Only
  // trade the filler sleeve when behind that pace.
  paceMints: 22,
  paceSlots: 54000,
};

type Coin = {
  mint: string;
  firstSlot: number;
  lastTradeSlot: number;
  price: number;
  real: number; // SOL
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  hist: { slot: number; real: number }[];
  enteredCore: boolean;
  enteredFiller: boolean;
  complete: boolean;
};

type Pos = {
  core: boolean;
  entrySlot: number;
  peakPrice: number;
  tpDone: boolean;
  bought: number;
};

const coins = new Map<string, Coin>();
const posState = new Map<string, Pos>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const roundTripMints = new Set<string>();
let cash = 10 * SOL;
let orderSeq = 0;
let curSlot = 0;
let startSlot = -1;

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, lastTradeSlot: slot, price: 0, real: 0,
      buyVol: 0, sellVol: 0, buyers: new Set(), hist: [],
      enteredCore: false, enteredFiller: false, complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function sellShare(c: Coin): number {
  const tot = c.buyVol + c.sellVol;
  return tot > 0 ? c.sellVol / tot : 0;
}

function realGrowth(c: Coin, window: number): number {
  const target = curSlot - window;
  let ago = c.hist.length ? c.hist[0].real : c.real;
  for (const h of c.hist) {
    if (h.slot <= target) ago = h.real;
    else break;
  }
  return c.real - ago;
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side && curSlot - p.slot < 8) return true;
  }
  return false;
}

function decide(account: any): any[] {
  const orders: any[] = [];
  cash = Number(account?.cash_lamports ?? cash);
  const positions: any[] = account?.positions ?? [];
  const held = new Map<string, any>();
  for (const p of positions) {
    held.set(p.mint, p);
    if (!posState.has(p.mint)) {
      const c = coins.get(p.mint);
      posState.set(p.mint, {
        core: true, entrySlot: curSlot, peakPrice: c?.price ?? 0,
        tpDone: false, bought: Number(p.cost_lamports),
      });
    }
  }
  for (const mint of [...posState.keys()]) {
    if (!held.has(mint) && !hasPending(mint, "buy")) posState.delete(mint);
  }

  const push = (o: any) => {
    if (orders.length >= 16) return;
    o.client_id = `o${orderSeq++}`;
    orders.push(o);
    pending.set(o.client_id, { mint: o.mint, side: o.side, slot: curSlot });
  };
  const buyCap = (c: Coin) => (c.real * SOL * 99) / 10000; // 99 of 100 bps

  // ---- Exits. ----
  let openCount = positions.length;
  for (const p of positions) {
    const c = coins.get(p.mint);
    const st = posState.get(p.mint);
    if (!c || !st || c.price <= 0) continue;
    if (c.price > st.peakPrice) st.peakPrice = c.price;
    const tokens = Number(p.token_amount);
    const cost = Number(p.cost_lamports);
    if (tokens <= 0 || cost <= 0) continue;
    const ret = (tokens * c.price) / cost - 1;
    const peakRet = st.peakPrice / (cost / tokens) - 1;
    const drop = st.peakPrice > 0 ? 1 - c.price / st.peakPrice : 0;
    const age = curSlot - st.entrySlot;
    const cfg = st.core ? CORE : FILLER;
    let sellFrac = 0;
    if (c.complete) sellFrac = 1;
    else if (ret <= cfg.stopLoss) sellFrac = 1;
    else if (peakRet >= cfg.trailArm && drop >= cfg.trailDrop) sellFrac = 1;
    else if (age >= cfg.hardHoldSlots) sellFrac = 1;
    else if (st.core && curSlot - c.lastTradeSlot >= CORE.staleSlots && ret < CORE.staleGain) sellFrac = 1;
    else if (age >= cfg.timeStopSlots && ret < (st.core ? CORE.timeStopGain : 0.03)) sellFrac = 1;
    else if (!st.tpDone && ret >= cfg.takeProfit) { sellFrac = 0.5; st.tpDone = true; }
    if (sellFrac > 0 && !hasPending(p.mint, "sell")) {
      const amt = sellFrac >= 1 ? tokens : Math.floor(tokens * sellFrac);
      if (amt > 0) {
        push({
          side: "sell", mint: p.mint, token_amount: String(amt),
          max_slippage_bps: cfg.sellSlipBps,
        });
        if (sellFrac >= 1) openCount--;
      }
    }
  }

  // ---- Core adds: build the position while the push stays clean. ----
  for (const p of positions) {
    const c = coins.get(p.mint);
    const st = posState.get(p.mint);
    if (!c || !st || c.complete || c.price <= 0) continue;
    if (!st.core) {
      // Upgrade a filler position if the core shape appears on it.
      if (curSlot - c.firstSlot <= CORE.maxAgeSlots && c.real >= CORE.minReal &&
          c.real <= CORE.maxReal && sellShare(c) <= CORE.sellShareMax &&
          c.buyers.size <= CORE.buyersMax &&
          realGrowth(c, CORE.growthWindow) >= CORE.growthMin) {
        st.core = true; c.enteredCore = true;
      } else continue;
    }
    const cost = Number(p.cost_lamports);
    if (cost >= CORE.posCap) continue;
    if (sellShare(c) > CORE.addSellShareMax) continue;
    if (c.real > CORE.maxReal + 12) continue;
    if (hasPending(p.mint, "buy")) continue;
    const want = Math.min(buyCap(c), CORE.posCap - cost, cash * 0.6);
    if (want >= 0.02 * SOL) {
      push({
        side: "buy", mint: p.mint, quote_lamports: String(Math.floor(want)),
        max_slippage_bps: CORE.buySlipBps,
      });
      cash -= want;
    }
  }

  // ---- Core entries. ----
  if (openCount < 5) {
    const cands: Coin[] = [];
    for (const c of coins.values()) {
      if (held.has(c.mint) || c.complete || c.enteredCore || c.price <= 0) continue;
      if (curSlot - c.firstSlot > CORE.maxAgeSlots) continue;
      if (curSlot - c.lastTradeSlot > 10) continue;
      if (c.real < CORE.minReal || c.real > CORE.maxReal) continue;
      if (sellShare(c) > CORE.sellShareMax) continue;
      if (c.buyers.size > CORE.buyersMax) continue;
      if (realGrowth(c, CORE.growthWindow) < CORE.growthMin) continue;
      if (hasPending(c.mint, "buy")) continue;
      cands.push(c);
    }
    cands.sort((a, b) => b.real - a.real || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (openCount >= 5) break;
      const want = Math.min(buyCap(c), CORE.posCap, cash * 0.9);
      if (want < 0.02 * SOL) continue;
      push({
        side: "buy", mint: c.mint, quote_lamports: String(Math.floor(want)),
        max_slippage_bps: CORE.buySlipBps,
      });
      c.enteredCore = true;
      posState.set(c.mint, {
        core: true, entrySlot: curSlot, peakPrice: c.price,
        tpDone: false, bought: want,
      });
      cash -= want;
      openCount++;
    }
  }

  // ---- Filler entries, only when behind guardrail pace. ----
  const elapsed = startSlot >= 0 ? curSlot - startSlot : 0;
  const paceNeeded = Math.min(FILLER.paceMints, Math.floor((elapsed / FILLER.paceSlots) * FILLER.paceMints));
  const have = roundTripMints.size + openCount;
  if (openCount <= 2 && have < paceNeeded) {
    const cands: Coin[] = [];
    for (const c of coins.values()) {
      if (held.has(c.mint) || c.complete || c.enteredFiller || c.price <= 0) continue;
      if (curSlot - c.firstSlot > FILLER.maxAgeSlots) continue;
      if (c.real < FILLER.minReal || c.real > FILLER.maxReal) continue;
      if (sellShare(c) > FILLER.sellShareMax) continue;
      if (c.buyers.size < FILLER.buyersMin) continue;
      if (hasPending(c.mint, "buy")) continue;
      cands.push(c);
    }
    cands.sort((a, b) => b.buyers.size - a.buyers.size || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (openCount > 2) break;
      const want = Math.min(buyCap(c), FILLER.size, cash * 0.2);
      if (want < 0.015 * SOL) continue;
      push({
        side: "buy", mint: c.mint, quote_lamports: String(Math.floor(want)),
        max_slippage_bps: FILLER.buySlipBps,
      });
      c.enteredFiller = true;
      posState.set(c.mint, {
        core: false, entrySlot: curSlot, peakPrice: c.price,
        tpDone: false, bought: want,
      });
      cash -= want;
      openCount++;
    }
  }
  return orders;
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    cash = Number(msg.capital?.lamports ?? cash);
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  curSlot = msg.slot;
  if (startSlot < 0) startSlot = curSlot;
  for (const f of msg.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "buy" && Number(f.quote_lamports) >= 0.01 * SOL) {
      roundTripMints.add(f.mint);
    }
    // A rejected core/filler buy may be retried while the shape lasts.
    if (f.status === "rejected" && f.side === "buy") {
      const c = coins.get(f.mint);
      if (c && !posState.has(f.mint)) { c.enteredCore = false; c.enteredFiller = false; }
    }
  }
  for (const ev of msg.events ?? []) {
    const c = getCoin(ev.mint, ev.slot ?? curSlot);
    if (ev.event === "CreateEvent") {
      c.firstSlot = ev.slot ?? curSlot;
      const vs = Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves);
      const vt = Number(ev.virtual_token_reserves);
      c.price = vt > 0 ? vs / vt : 0;
      c.real = 0;
    } else if (ev.event === "TradeEvent") {
      const vs = Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves);
      const vt = Number(ev.virtual_token_reserves);
      c.price = vt > 0 ? vs / vt : c.price;
      c.real = Number(ev.real_quote_reserves ?? ev.real_sol_reserves) / SOL;
      c.lastTradeSlot = ev.slot ?? curSlot;
      if (ev.is_buy) {
        c.buyVol += Number(ev.sol_amount);
        c.buyers.add(ev.user);
      } else {
        c.sellVol += Number(ev.sol_amount);
      }
      const last = c.hist[c.hist.length - 1];
      if (!last || last.slot !== curSlot) c.hist.push({ slot: curSlot, real: c.real });
      else last.real = c.real;
      while (c.hist.length && c.hist[0].slot < curSlot - 400) c.hist.shift();
    } else if (ev.event === "CompleteEvent") {
      c.complete = true;
    }
  }
  for (const m of msg.marks ?? []) {
    const c = getCoin(m.mint, m.slot ?? curSlot);
    const vs = Number(m.virtual_quote_reserves);
    const vt = Number(m.virtual_token_reserves);
    if (vt > 0) c.price = vs / vt;
    c.real = Number(m.real_quote_reserves) / SOL;
  }
  if (msg.seq % 4000 === 3999) {
    for (const [mint, c] of coins) {
      if (curSlot - c.lastTradeSlot > 20000 && !posState.has(mint)) coins.delete(mint);
    }
  }
  const orders = decide(msg.account);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
