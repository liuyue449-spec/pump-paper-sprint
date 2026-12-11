// Six-hour paper sprint on pump.fun bonding curves (agent-fun/replay/v2).
//
// What the dev window taught: broad buying loses — fees are ~1.25% a side and
// most launches bleed out. The only entries that paid were young curves with
// heavy, broad, still-accelerating buy flow: many distinct wallets pushing net
// SOL in over the last minute, price near its window high but not yet vertical,
// no single wallet dominating, creator not dumping. So this bot is picky and
// small: a 0.025 SOL first tranche (inside the 1%-of-real-reserve cap), adds
// only into strength up to 0.06 SOL, half off at +60%, a trailing stop on the
// rest, a hard stop, and a time limit. A global loss budget shrinks and then
// stops new entries if the day is going badly, which keeps drawdown far from
// the 50% guardrail.
//
// Guardrail pacing: the final needs round trips of >= 0.01 SOL on >= 20 coins.
// Momentum entries usually cover that; if the coin count lags the slot clock,
// tiny probes on liquid curves (bought, then sold as soon as they land) fill
// the gap at a cost of a few ten-thousandths of a SOL each.
//
// Deterministic: a pure function of the batch stream — no clock, no random,
// no environment, no I/O. Iteration is over insertion-ordered maps and any
// ranking ties break on the mint string.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// --- entry screen (window = last ~60 seconds of tape) ---
const WINDOW_SLOTS = 150;
const AGE_MIN = 25;
const AGE_MAX = 1200;
const NET_IN_MIN = 4.0; // SOL, buys minus sells in window
const BUYS_MIN = 20;
const BUYERS_MIN = 14;
const BUY_SHARE_MIN = 0.7; // buy SOL / gross SOL in window
const RISE_MIN = 0.06; // price vs window start
const RISE_MAX = 0.9;
const NEAR_HIGH_MIN = 0.9; // price / window high
const TOP_BUYER_MAX = 0.5; // largest buyer share of window buy SOL
const BIG_SELL_MAX = 0.3; // largest single sell share of window gross
const REAL_MIN = 4; // real SOL reserve at entry
const REAL_MAX = 70;

// --- sizing ---
const FIRST_TRANCHE = 0.025;
const STAKE_CAP = 0.06;
const SMALLEST_BUY = 0.012;
const ADD_GAP = 12; // slots between buys on one coin
const ADD_MIN_VALUE = 1.05; // only pyramid when value >= this * cost
const BUY_SLIPPAGE_BPS = 2500;

// --- exits ---
const HARD_STOP = 0.82; // value <= 0.82 * cost
const PARTIAL_AT = 1.6; // sell half once value reaches this * cost
const TRAIL_ARM = 1.3;
const TRAIL_KEEP = 0.76; // sell rest when value <= 0.76 * peak value
const HOLD_MAX = 4500; // slots
const STALE_AFTER = 1000; // no trades this long and under water: leave
const COOLDOWN = 2000;

// --- risk budget / guardrail pacing ---
const SHRINK_AT = -0.35; // equity PnL (SOL) where tranches halve
const HALT_AT = -0.6; // equity PnL where new momentum entries stop
const PROBE_SIZE = 0.015;
const PROBE_COINS = 24;
const PROBE_HORIZON = 46000; // slots, ~5.1h
const PROBE_REAL_MIN = 8;
const PROBE_GAP = 400;

type TapePrint = { slot: number; isBuy: boolean; sol: number; user: string; px: number };

type CoinWatch = {
  bornSlot: number | null;
  creator: string | null;
  prints: TapePrint[];
  lastPrintSlot: number;
  creatorDumpSlot: number;
  tried: boolean;
  restUntil: number;
};

type OpenTrade = {
  openedSlot: number;
  lastBuySlot: number;
  committedSol: number;
  peakSol: number;
  tookPartial: boolean;
  isProbe: boolean;
};

const watch = new Map<Pubkey, CoinWatch>();
const open = new Map<Pubkey, OpenTrade>();
const coinsBought = new Set<Pubkey>();
let startSlot = -1;
let startCashSol = 0;
let lastProbeSlot = -PROBE_GAP;

function watchOf(mint: Pubkey): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = {
      bornSlot: null,
      creator: null,
      prints: [],
      lastPrintSlot: -1,
      creatorDumpSlot: -1,
      tried: false,
      restUntil: -1,
    };
    watch.set(mint, w);
  }
  return w;
}

function spotPx(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** SOL a full exit would net right now (curve fees + tx fee deducted). */
function exitValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vTok = Number(curve.virtual_token_reserves);
  const vSol = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || vTok <= 0) return 0;
  const gross = (vSol * tokens) / (vTok + tokens);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  const net = gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
  return Math.max(0, net) / LAMPORTS;
}

type Flow = {
  net: number;
  buySol: number;
  gross: number;
  buys: number;
  buyers: number;
  topBuyerShare: number;
  rise: number;
  nearHigh: number;
  bigSellShare: number;
  accelerating: boolean;
};

function readFlow(w: CoinWatch, now: number, px: number): Flow | null {
  const from = now - WINDOW_SLOTS;
  const mid = now - WINDOW_SLOTS / 2;
  let net = 0;
  let netOld = 0;
  let netNew = 0;
  let buySol = 0;
  let gross = 0;
  let buys = 0;
  let biggestSell = 0;
  let high = 0;
  let firstPx = 0;
  const perBuyer = new Map<string, number>();
  for (const p of w.prints) {
    if (p.slot < from) continue;
    if (firstPx === 0) firstPx = p.px;
    if (p.px > high) high = p.px;
    gross += p.sol;
    const signed = p.isBuy ? p.sol : -p.sol;
    net += signed;
    if (p.slot < mid) netOld += signed;
    else netNew += signed;
    if (p.isBuy) {
      buys += 1;
      buySol += p.sol;
      perBuyer.set(p.user, (perBuyer.get(p.user) ?? 0) + p.sol);
    } else if (p.sol > biggestSell) {
      biggestSell = p.sol;
    }
  }
  if (buys === 0 || firstPx === 0 || high === 0 || px === 0) return null;
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    net,
    buySol,
    gross,
    buys,
    buyers: perBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    rise: px / firstPx - 1,
    nearHigh: px / high,
    bigSellShare: gross > 0 ? biggestSell / gross : 0,
    accelerating: netNew >= netOld,
  };
}

function passesScreen(f: Flow): boolean {
  return (
    f.net >= NET_IN_MIN &&
    f.buys >= BUYS_MIN &&
    f.buyers >= BUYERS_MIN &&
    f.buySol / Math.max(f.gross, 1e-9) >= BUY_SHARE_MIN &&
    f.rise >= RISE_MIN &&
    f.rise <= RISE_MAX &&
    f.nearHigh >= NEAR_HIGH_MIN &&
    f.topBuyerShare <= TOP_BUYER_MAX &&
    f.bigSellShare <= BIG_SELL_MAX &&
    f.accelerating
  );
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (startSlot < 0) {
    startSlot = now;
    startCashSol = Number(state.hello.capital.lamports) / LAMPORTS;
  }
  const caps = state.hello.caps;
  const txSol = Number(state.txFeeLamports()) / LAMPORTS;
  let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  const orders: OrderInput[] = [];
  const touched: Pubkey[] = [];
  const touchedSet = new Set<Pubkey>();

  const pendingSide = new Map<Pubkey, Set<string>>();
  for (const p of state.pending.values()) {
    let sides = pendingSide.get(p.order.mint);
    if (sides === undefined) {
      sides = new Set<string>();
      pendingSide.set(p.order.mint, sides);
    }
    sides.add(p.order.side);
  }

  for (const e of batch.events) {
    if (!touchedSet.has(e.mint)) {
      touchedSet.add(e.mint);
      touched.push(e.mint);
    }
    const w = watchOf(e.mint);
    if (e.event === 'CreateEvent') {
      w.bornSlot = e.slot;
      w.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const vTok = BigInt(e.virtual_token_reserves);
      w.prints.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        px: vTok > 0n ? Number(BigInt(e.virtual_quote_reserves)) / Number(vTok) : 0,
      });
      if (w.prints.length > 800) w.prints.splice(0, w.prints.length - 800);
      w.lastPrintSlot = e.slot;
      if (!e.is_buy && w.creator !== null && e.user === w.creator) w.creatorDumpSlot = e.slot;
    }
  }

  const hasRoom = () => orders.length < caps.max_orders_per_batch;

  // Equity estimate for the loss budget.
  let equitySol = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) equitySol += exitValueSol(state, mint);
  const pnlSol = equitySol - startCashSol;
  const sizeScale = pnlSol <= SHRINK_AT ? 0.5 : 1;
  const halted = pnlSol <= HALT_AT;

  // --- exits ---
  for (const [mint, pos] of state.positions) {
    if (!hasRoom()) break;
    if (pendingSide.get(mint)?.has('sell')) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const trade = open.get(mint);
    const costSol = Number(pos.cost_lamports) / LAMPORTS;
    const value = exitValueSol(state, mint);
    let sellAll = false;
    let sellHalf = false;
    if (trade?.isProbe) {
      sellAll = true;
    } else if (costSol > 0) {
      if (trade !== undefined && value > trade.peakSol) trade.peakSol = value;
      const w = watch.get(mint);
      if (value <= HARD_STOP * costSol) sellAll = true;
      else if (
        trade !== undefined &&
        trade.peakSol >= TRAIL_ARM * costSol &&
        value <= TRAIL_KEEP * trade.peakSol
      )
        sellAll = true;
      else if (trade !== undefined && now - trade.openedSlot >= HOLD_MAX) sellAll = true;
      else if (
        trade !== undefined &&
        w !== undefined &&
        w.creatorDumpSlot > trade.openedSlot &&
        value < 1.05 * costSol
      )
        sellAll = true;
      else if (w !== undefined && now - w.lastPrintSlot >= STALE_AFTER && value < costSol)
        sellAll = true;
      else if (trade !== undefined && !trade.tookPartial && value >= PARTIAL_AT * costSol)
        sellHalf = true;
    }
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      const w = watch.get(mint);
      if (w !== undefined) w.restUntil = now + COOLDOWN;
      open.delete(mint);
      freeSol += value;
    } else if (sellHalf && trade !== undefined) {
      const half = pos.token_amount / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
        trade.tookPartial = true;
        freeSol += value / 2;
      }
    }
  }

  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint) && !pendingSide.get(mint)?.has('buy')) open.delete(mint);
  }

  const committedCount = () => {
    const mints = new Set<Pubkey>(state.positions.keys());
    for (const [mint, sides] of pendingSide) if (sides.has('buy')) mints.add(mint);
    for (const o of orders) {
      if (o.side === 'buy') mints.add(o.mint);
      else mints.delete(o.mint);
    }
    return mints.size;
  };

  const sendBuy = (mint: Pubkey, wantSol: number, isProbe: boolean): boolean => {
    if (!hasRoom()) return false;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const amount = Math.min(wantSol, capSol);
    if (amount < SMALLEST_BUY || freeSol < amount + txSol) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    freeSol -= amount + txSol;
    coinsBought.add(mint);
    const trade = open.get(mint);
    if (trade !== undefined) {
      trade.committedSol += amount;
      trade.lastBuySlot = now;
    } else {
      open.set(mint, {
        openedSlot: now,
        lastBuySlot: now,
        committedSol: amount,
        peakSol: 0,
        tookPartial: false,
        isProbe,
      });
    }
    return true;
  };

  // --- pyramid only into strength ---
  if (!halted) {
    for (const [mint, trade] of open) {
      if (!hasRoom()) break;
      if (trade.isProbe || trade.committedSol >= STAKE_CAP * sizeScale) continue;
      if (now - trade.lastBuySlot < ADD_GAP) continue;
      if (pendingSide.has(mint)) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      if (costSol <= 0 || exitValueSol(state, mint) < ADD_MIN_VALUE * costSol) continue;
      const w = watch.get(mint);
      if (w === undefined) continue;
      const flow = readFlow(w, now, spotPx(state, mint));
      if (flow === null || flow.net <= 0) continue;
      sendBuy(mint, Math.min(FIRST_TRANCHE, STAKE_CAP * sizeScale - trade.committedSol), false);
    }
  }

  // --- fresh entries, strongest flow first ---
  if (!halted && committedCount() < caps.max_open_positions) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      const w = watch.get(mint);
      if (w === undefined || w.tried || now < w.restUntil || w.bornSlot === null) continue;
      if (state.positions.has(mint) || pendingSide.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const age = now - w.bornSlot;
      if (age < AGE_MIN || age > AGE_MAX) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < REAL_MIN || realSol > REAL_MAX) continue;
      if (w.creatorDumpSlot >= 0 && now - w.creatorDumpSlot < WINDOW_SLOTS) continue;
      const flow = readFlow(w, now, spotPx(state, mint));
      if (flow === null || !passesScreen(flow)) continue;
      candidates.push({ mint, score: flow.net * Math.sqrt(flow.buyers) * flow.nearHigh });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const { mint } of candidates) {
      if (!hasRoom() || committedCount() >= caps.max_open_positions) break;
      if (sendBuy(mint, FIRST_TRANCHE * sizeScale, false)) {
        const w = watch.get(mint);
        if (w !== undefined) w.tried = true;
      }
    }
  }

  // --- guardrail pacing probes ---
  const elapsed = now - startSlot;
  const pace = Math.min(PROBE_COINS, Math.floor((elapsed / PROBE_HORIZON) * PROBE_COINS) + 2);
  if (
    coinsBought.size < pace &&
    now - lastProbeSlot >= PROBE_GAP &&
    committedCount() < caps.max_open_positions &&
    hasRoom()
  ) {
    let best: Pubkey | null = null;
    let bestReal = 0;
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingSide.has(mint) || coinsBought.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol >= PROBE_REAL_MIN && realSol > bestReal) {
        bestReal = realSol;
        best = mint;
      }
    }
    if (best !== null && sendBuy(best, PROBE_SIZE, true)) lastProbeSlot = now;
  }

  return orders;
}

await runBot({ onBatch: decide });
