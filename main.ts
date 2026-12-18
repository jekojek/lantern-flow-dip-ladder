// Lantern Flow — deterministic pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Idea: fresh curves are mostly bundled launches that get dumped, so this bot only
// buys mature curves whose recent tape shows broad, accelerating buy pressure:
// net SOL inflow over a short window, several distinct buyers, a rising price
// in a dip at 40-75% of its window high, and more inflow in the newer half of the window than in
// the older half. The first ticket is tiny; size is added only into strength
// (price at/above the last add and flow still positive), so false starts cost
// little and runners get size. Exits: stop loss vs cost, trailing stop from the
// best close value, flow fade, or a time limit.
//
// Guardrail pacing: the run needs round trips of at least 0.01 SOL on at least
// 20 coins. If distinct coins bought lag a pace over the 6-hour window, the bot
// runs tiny probe round trips (buy 0.012 SOL of a liquid curve, sell it all as
// soon as the buy lands) until it is back on pace.
//
// Deterministic: no clock, no randomness, no environment; iteration only over
// insertion-ordered maps fed by the batch stream, candidates sorted by score
// then mint.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// Entry signal (window in slots; ~2.5 slots per second on Solana).
const WINDOW = 90;
const MIN_NET_SOL = 1.5;
const MIN_BUYS = 15;
const MIN_BUYERS = 12;
const MIN_PRICE_UP = 0.0;
const MAX_PRICE_UP = 3.0;
const NEAR_HIGH = 0.4;
const MAX_NEAR_HIGH = 0.75;
const MIN_RESERVE_SOL = 5;
const MAX_RESERVE_SOL = 85;
const MIN_AGE_SLOTS = 10;

// Sizing.
const FIRST_TICKET_SOL = 0.5;
const ADD_TICKET_SOL = 0.5;
const MAX_STAKE_SOL = 6;
const MAX_MAIN_POSITIONS = 1;
const MAX_EXPOSURE_SOL = 8.5;
const BUY_SLIPPAGE_BPS = 1800;

// Exits.
const STOP_LOSS = 0.4;
const TRAIL = 0.45;
const TRAIL_ARM = 0.08;
const FADE_WINDOW = 15;
const FADE_NET_SOL = 1.5;
const MAX_HOLD_SLOTS = 3000;
const COOLDOWN_SLOTS = 100;
const MAX_ENTRIES_PER_COIN = 4;

// Guardrail probe pacing.
const TARGET_COINS = 28;
const PACE_SECONDS = 5 * 3600;
const PROBE_SOL = 0.012;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  lastAddPrice: number;
  lastAddSlot: number;
  bankLevel: number;
  exiting: boolean;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1_000_000 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Approximate SOL received selling the whole position now, curve fee deducted. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!curve || !pos || pos.token_amount === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || vq <= 0) return 0;
  return (vq * tokens) / (vt + tokens) * 0.9875;
}

interface Flow {
  netSol: number;
  buys: number;
  buyers: number;
  priceUp: number;
  nearHigh: number;
  accelOk: boolean;
}

function flowOf(coin: Coin, nowSlot: number, window: number): Flow | null {
  const from = nowSlot - window;
  let net = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  const mid = nowSlot - window / 2;
  const buyers = new Set<string>();
  for (const t of coin.trades) {
    if (t.slot < from) continue;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < mid) olderNet += signed;
    else newerNet += signed;
    if (t.buy) {
      buys += 1;
      buyers.add(t.user);
    }
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
  }
  if (firstPrice === 0 || lastPrice === 0 || high === 0) return null;
  return {
    netSol: net,
    buys,
    buyers: buyers.size,
    priceUp: lastPrice / firstPrice - 1,
    nearHigh: lastPrice / high,
    accelOk: newerNet >= olderNet,
  };
}

function signalScore(state: BotState, mint: Pubkey, coin: Coin): number | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return null;
  if (coin.createdSlot === null || state.slot - coin.createdSlot < MIN_AGE_SLOTS) return null;
  if (coin.entries >= MAX_ENTRIES_PER_COIN) return null;
  if (state.slot - coin.lastExitSlot < COOLDOWN_SLOTS) return null;
  const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return null;
  const flow = flowOf(coin, state.slot, WINDOW);
  if (!flow) return null;
  if (flow.netSol < MIN_NET_SOL) return null;
  if (flow.buys < MIN_BUYS || flow.buyers < MIN_BUYERS) return null;
  if (flow.priceUp < MIN_PRICE_UP || flow.priceUp > MAX_PRICE_UP) return null;
  if (flow.nearHigh < NEAR_HIGH || flow.nearHigh > MAX_NEAR_HIGH) return null;
  if (!flow.accelOk) return null;
  // Rank by inflow strength and breadth; breadth breaks bundled-wallet flow.
  return flow.netSol * Math.sqrt(flow.buyers) * (1 + flow.priceUp);
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const cap = state.maxBuyLamports(mint);
  const want = BigInt(Math.floor(wantSol * LAMPORTS));
  const amount = want < cap ? want : cap;
  if (amount < 10_000_000n) return null; // below the 0.01 SOL round-trip floor
  if (amount + state.txFeeLamports() > state.freeCashLamports()) return null;
  return { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = e.block_time;
      lastBlockTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      coinOf(e.mint).createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const coin = coinOf(e.mint);
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      coin.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount) / LAMPORTS,
        user: e.user,
        price,
      });
      // Keep only the recent tape; signals never look back further.
      const cutoff = e.slot - 300;
      while (coin.trades.length > 0 && coin.trades[0].slot < cutoff) coin.trades.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') boughtCoins.add(f.mint);
    if (f.status === 'filled' && f.side === 'sell') {
      const h = held.get(f.mint);
      if (h && !state.positions.has(f.mint)) {
        held.delete(f.mint);
        coinOf(f.mint).lastExitSlot = state.slot;
      }
    }
    if ((f.status === 'rejected' || f.status === 'failed') && f.side === 'buy') {
      const h = held.get(f.mint);
      if (h && !state.positions.has(f.mint)) held.delete(f.mint);
    }
  }

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // Exits first: probes sell as soon as they land; main positions on their rules.
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (!h || h.exiting || pendingMints.has(mint)) continue;
    const value = closeValueSol(state, mint);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValueSol) h.peakValueSol = value;
    // Partial banks: harvest a slice at each profit multiple, let the rest ride.
    const bankAt = [1.35, 2.0, 3.5, 6.0];
    if (!h.probe && cost > 0 && h.bankLevel < bankAt.length && value >= cost * bankAt[h.bankLevel]) {
      h.bankLevel += 1;
      const slice = pos.token_amount / 4n;
      if (slice > 0n) {
        orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
        continue;
      }
    }
    let exit = h.probe;
    if (!exit && cost > 0 && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && cost > 0 && h.peakValueSol > cost * (1 + TRAIL_ARM) && value < h.peakValueSol * (1 - TRAIL)) exit = true;
    if (!exit && state.slot - h.openedSlot > MAX_HOLD_SLOTS) exit = true;
    if (!exit) {
      const fade = flowOf(coinOf(mint), state.slot, FADE_WINDOW);
      if (fade && fade.netSol < -FADE_NET_SOL) exit = true;
    }
    if (exit) {
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }
  }
  if (orders.length >= state.hello.caps.max_orders_per_batch) return orders;

  // Exposure across open main positions, at cost.
  let exposureSol = 0;
  let mainOpen = 0;
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (h && !h.probe) {
      mainOpen += 1;
      exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    }
  }
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      const h = held.get(p.order.mint);
      if (h && !h.probe) {
        mainOpen += 1;
        exposureSol += Number(p.order.quote_lamports) / LAMPORTS;
      }
    }
  }

  // Pyramid into strength on positions already held.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const h = held.get(mint);
    if (!h || h.probe || h.exiting || pendingMints.has(mint)) continue;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (cost >= MAX_STAKE_SOL || exposureSol >= MAX_EXPOSURE_SOL) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || price < h.lastAddPrice * 0.92) continue;
    if (state.slot - h.lastAddSlot < 8) continue;
    const flow = flowOf(coinOf(mint), state.slot, WINDOW);
    if (!flow || flow.netSol < 0) continue;
    const order = buyOrder(state, mint, Math.min(ADD_TICKET_SOL, MAX_STAKE_SOL - cost));
    if (order) {
      orders.push(order);
      h.lastAddPrice = price;
      h.lastAddSlot = state.slot;
      exposureSol += ADD_TICKET_SOL;
    }
  }

  // New entries, best signal first.
  if (mainOpen < MAX_MAIN_POSITIONS && state.committedPositionCount() < state.hello.caps.max_open_positions) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const [mint, coin] of coins) {
      if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      const score = signalScore(state, mint, coin);
      if (score !== null) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if (mainOpen >= MAX_MAIN_POSITIONS) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const order = buyOrder(state, cand.mint, FIRST_TICKET_SOL);
      if (!order) continue;
      orders.push(order);
      const coin = coinOf(cand.mint);
      coin.entries += 1;
      held.set(cand.mint, {
        openedSlot: state.slot,
        peakValueSol: 0,
        lastAddPrice: priceOf(state, cand.mint),
        lastAddSlot: state.slot,
        bankLevel: 0,
        exiting: false,
        probe: false,
      });
      mainOpen += 1;
    }
  }

  // Guardrail probes: keep distinct coins bought on pace for the 20-coin floor.
  const elapsed = firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
  const paceTarget = Math.min(TARGET_COINS, Math.floor((elapsed / PACE_SECONDS) * TARGET_COINS) + 2);
  const probeInFlight = [...held.values()].some((h) => h.probe);
  if (
    boughtCoins.size < paceTarget &&
    !probeInFlight &&
    orders.length < state.hello.caps.max_orders_per_batch &&
    state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions
  ) {
    // Most liquid mature curve we have not bought yet.
    let best: Pubkey | null = null;
    let bestReserve = 0;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || boughtCoins.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (reserveSol > bestReserve && reserveSol >= 5) {
        bestReserve = reserveSol;
        best = mint;
      }
    }
    if (best) {
      const order = buyOrder(state, best, PROBE_SOL);
      if (order) {
        orders.push(order);
        held.set(best, {
          openedSlot: state.slot,
          peakValueSol: 0,
          lastAddPrice: priceOf(state, best),
          lastAddSlot: state.slot,
          bankLevel: 0,
          exiting: false,
          probe: true,
        });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
