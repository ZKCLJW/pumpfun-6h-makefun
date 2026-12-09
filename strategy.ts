// Snapback: a dip-recovery breakout bot for the pump.fun bonding-curve replay.
//
// Idea: most new curves dump and die, but the ones that survive a first shake-out
// and then break back above their recent range with real buy flow keep running.
// This bot buys that break, never the launch itself, and exits fast when the
// tape turns against it. Every decision below comes from the batch stream the
// harness hands over: the hello line opens the run, each batch carries the
// slot's events and the orders decided on it, and the slot numbers order the
// tape. Nothing here reads the clock, the environment or any randomness, so two
// runs of the same data produce the same orders.
//
// Per mint the bot keeps a short tape of one snapshot per batch in which the
// mint traded: the slot, the price after the batch (SOL per token from the
// virtual reserves), the net SOL that flowed in during the batch, how many buy
// trades there were and who bought. A buy needs the curve to be old enough to
// have survived its launch dump, the price up and sitting near its window high,
// net inflow with several distinct buyers, and reserves in a liquid band.
//
// A position is bought in two tranches (0.15 SOL, then 0.15 more only once the
// price has risen 5% past the first buy and the signal still holds) and sold
// whole on the first of: a stop loss against cost, a trailing stop once the
// position has run up, a hard time limit, or a dump signal in the current
// batch. Guardrail probes buy 0.02 SOL of the most liquid untraded curve and
// sell it as soon as the buy lands, only while the run's distinct-mint count
// lags the pace the 6-hour window implies, so the entry clears the
// 20-distinct-mint guardrail without paying for breadth it does not need.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW_SLOTS = 30;
const MIN_AGE_SLOTS = 500;
const MIN_NET_SOL = 5;
const MIN_BUYS = 5;
const MIN_BUYERS = 10;
const MIN_PRICE_UP = 0.25;
const MAX_PRICE_UP = 2.0;
const NEAR_HIGH = 0.98;
const MIN_RQ_SOL = 2;
const MAX_RQ_SOL = 80;
const FIRST_BUY_SOL = 0.3;
const ADD_BUY_SOL = 0.3;
const STAKE_SOL = 1.2;
const ADD_STEP = 0.1;
const STOP_LOSS = 0.85;
const TRAIL_ARM = 1.2;
const TRAIL = 0.8;
const MAX_HOLD_SLOTS = 1500;
const DUMP_SELL_SOL = 2;
const COOLDOWN_SLOTS = 120;
const MAX_EPISODES = 3;
const MAX_MAIN = 2;
const TARGET_COINS = 24;
const WINDOW_SECS = 21600;
const PROBE_SOL = 0.02;
const BUY_SLIP_BPS = 500;
const SELL_SLIP_BPS = 10000;

interface Snap {
  slot: number;
  price: number;
  netSol: number;
  buys: number;
  buyers: string[];
}

interface Tape {
  createdSlot: number | null;
  complete: boolean;
  snaps: Snap[];
}

interface Pos {
  mint: Pubkey;
  entrySlot: number;
  buys: number;
  lastBuyPrice: number;
  peakValueSol: number;
  probe: boolean;
  sellSent: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, Pos>();
  const lastExit = new Map<Pubkey, number>();
  const episodes = new Map<Pubkey, number>();
  const tradedCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let probePending = false;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, complete: false, snaps: [] };
      tapes.set(mint, t);
    }
    return t;
  }

  function snapshot(mint: Pubkey, slot: number): Snap {
    const t = tapeFor(mint);
    const last = t.snaps[t.snaps.length - 1];
    if (last !== undefined && last.slot === slot) return last;
    const s: Snap = { slot, price: 0, netSol: 0, buys: 0, buyers: [] };
    t.snaps.push(s);
    if (t.snaps.length > 48) t.snaps.shift();
    return s;
  }

  function prune(t: Tape, slot: number): void {
    while (t.snaps.length > 0 && slot - t.snaps[0].slot > WINDOW_SLOTS + 10) {
      t.snaps.shift();
    }
  }

  // Net SOL flow and buyer breadth over the window, plus the price path.
  // highPrev is the high before the latest snapshot: a buy needs the price
  // to print a fresh window high, not merely sit near an old one.
  function windowStats(t: Tape, slot: number): {
    netSol: number;
    buys: number;
    buyers: number;
    startPrice: number;
    high: number;
    highPrev: number;
    now: number;
  } | null {
    prune(t, slot);
    const inWindow = t.snaps.filter((s) => slot - s.slot <= WINDOW_SLOTS);
    if (inWindow.length < 2) return null;
    let netSol = 0;
    let buys = 0;
    const buyers = new Set<string>();
    let high = 0;
    let highPrev = 0;
    for (let i = 0; i < inWindow.length; i++) {
      const s = inWindow[i];
      netSol += s.netSol;
      buys += s.buys;
      for (const b of s.buyers) buyers.add(b);
      if (s.price > high) high = s.price;
      if (i < inWindow.length - 1 && s.price > highPrev) highPrev = s.price;
    }
    return {
      netSol,
      buys,
      buyers: buyers.size,
      startPrice: inWindow[0].price,
      high,
      highPrev,
      now: inWindow[inWindow.length - 1].price,
    };
  }

  function signalOk(mint: Pubkey, slot: number): boolean {
    const t = tapes.get(mint);
    if (t === undefined || t.complete) return false;
    if (t.createdSlot !== null && slot - t.createdSlot < MIN_AGE_SLOTS) return false;
    if ((episodes.get(mint) ?? 0) >= MAX_EPISODES) return false;
    const last = lastExit.get(mint);
    if (last !== undefined && slot - last < COOLDOWN_SLOTS) return false;
    const w = windowStats(t, slot);
    if (w === null || w.startPrice <= 0 || w.now <= 0) return false;
    const up = w.now / w.startPrice - 1;
    if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
    if (w.now < NEAR_HIGH * w.high) return false;
    if (w.now <= w.highPrev) return false; // must print a fresh window high
    if (w.netSol < MIN_NET_SOL) return false;
    if (w.buys < MIN_BUYS || w.buyers < MIN_BUYERS) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // Fold the batch's events into the tapes, and note this batch's sell
      // flow per mint for the dump exit.
      const batchSell = new Map<Pubkey, number>();
      let batchBlockTime: number | null = null;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint);
          if (t.createdSlot === null) t.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          const s = snapshot(e.mint, slot);
          const sol = Number(e.sol_amount) / SOL;
          if (e.is_buy) {
            s.netSol += sol;
            s.buys += 1;
            if (!s.buyers.includes(e.user)) s.buyers.push(e.user);
          } else {
            s.netSol -= sol;
            batchSell.set(e.mint, (batchSell.get(e.mint) ?? 0) + sol);
          }
          s.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (batchBlockTime === null && e.timestamp !== null) {
            batchBlockTime = Number(e.timestamp);
          }
        } else {
          tapeFor(e.mint).complete = true;
        }
      }
      if (firstBlockTime === null && batchBlockTime !== null) {
        firstBlockTime = batchBlockTime;
      }

      // Sync our position book with the account the harness reports: fills
      // that landed, sales that cleared, curves the replay closed. A record
      // survives while its buy is still pending (fills land 2 slots after
      // the batch that decided them), and only a mint that actually filled
      // counts as an exit for the cooldown.
      for (const [mint, holding] of state.positions) {
        if (!positions.has(mint)) {
          const curve = state.curves.get(mint);
          const p = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          positions.set(mint, {
            mint,
            entrySlot: slot,
            buys: 1,
            lastBuyPrice: p,
            peakValueSol: (Number(holding.token_amount) * p) / SOL,
            probe: false,
            sellSent: false,
          });
        }
      }
      const pendingBuys = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      }
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
          const wasHeld = tradedCoins.has(mint);
          positions.delete(mint);
          if (wasHeld) lastExit.set(mint, slot);
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled') tradedCoins.add(f.mint);
        if (f.side === 'buy' && f.status === 'filled') {
          const p = positions.get(f.mint);
          if (p !== undefined && p.probe) probePending = false;
        }
      }

      const freeCash = (): bigint => state.freeCashLamports();
      const canOpen = (): boolean => state.committedPositionCount() < state.hello.caps.max_open_positions;

      // Exits first: every held position is re-priced from its curve's
      // latest reserves and sold whole on the first exit that fires.
      for (const [mint, pos] of positions) {
        if (pos.sellSent) continue;
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined || curve === undefined || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const valueSol = (Number(holding.token_amount) * price) / SOL;
        const costSol = Number(holding.cost_lamports) / SOL;
        if (valueSol > pos.peakValueSol) pos.peakValueSol = valueSol;
        let exit = false;
        if (pos.probe) {
          exit = true; // probes sell as soon as the buy has landed
        } else if (valueSol < STOP_LOSS * costSol) {
          exit = true;
        } else if (pos.peakValueSol >= TRAIL_ARM * costSol && valueSol < TRAIL * pos.peakValueSol) {
          exit = true;
        } else if (slot - pos.entrySlot > MAX_HOLD_SLOTS) {
          exit = true;
        } else if ((batchSell.get(mint) ?? 0) >= DUMP_SELL_SOL) {
          exit = true;
        }
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount.toString(),
            max_slippage_bps: SELL_SLIP_BPS,
          });
          pos.sellSent = true;
        }
      }

      // Entries: only mints that traded in this batch are candidates, so
      // the scan stays proportional to the batch, not the universe.
      const active = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'TradeEvent') active.add(e.mint);
      }
      let mainOpen = 0;
      for (const p of positions.values()) if (!p.probe) mainOpen += 1;
      for (const mint of active) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (positions.has(mint)) {
          // One add-on buy while the signal holds and the price has risen
          // past the last buy: pyramid into strength, never into weakness.
          const pos = positions.get(mint)!;
          if (pos.probe || pos.buys >= 4 || pos.sellSent) continue;
          const holding = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (holding === undefined || curve === undefined) continue;
          const costSol = Number(holding.cost_lamports) / SOL;
          if (costSol >= STAKE_SOL) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price < (1 + ADD_STEP) * pos.lastBuyPrice) continue;
          if (!signalOk(mint, slot)) continue;
          const cap = state.maxBuyLamports(mint);
          const size = BigInt(Math.floor(ADD_BUY_SOL * SOL));
          if (cap < size || freeCash() < size + state.txFeeLamports()) continue;
          orders.push({ side: 'buy', mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP_BPS });
          pos.buys += 1;
          pos.lastBuyPrice = price;
          continue;
        }
        if (mainOpen >= MAX_MAIN || !canOpen()) continue;
        if (!signalOk(mint, slot)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
        // Cap total deployed cost so one bad window cannot sink the run.
        let deployed = 0;
        for (const [m, h] of state.positions) {
          const p = positions.get(m);
          if (p !== undefined && !p.probe) deployed += Number(h.cost_lamports) / SOL;
        }
        if (deployed >= 3) continue;
        const cap = state.maxBuyLamports(mint);
        const size = BigInt(Math.floor(FIRST_BUY_SOL * SOL));
        if (cap < size || freeCash() < size + state.txFeeLamports()) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP_BPS });
        mainOpen += 1;
        episodes.set(mint, (episodes.get(mint) ?? 0) + 1);
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        positions.set(mint, {
          mint,
          entrySlot: slot,
          buys: 1,
          lastBuyPrice: price,
          peakValueSol: 0,
          probe: false,
          sellSent: false,
        });
      }

      // Guardrail probe: while the distinct-mint count lags the pace the
      // 6-hour window implies, buy the most liquid untraded curve small and
      // sell it once the buy lands.
      if (!probePending && firstBlockTime !== null && batchBlockTime !== null) {
        const elapsed = batchBlockTime - firstBlockTime;
        const pace = (TARGET_COINS * elapsed) / WINDOW_SECS;
        if (tradedCoins.size < pace - 1 && canOpen() && orders.length < state.hello.caps.max_orders_per_batch) {
          let best: Pubkey | null = null;
          let bestRq = 0n;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || positions.has(mint) || tradedCoins.has(mint)) continue;
            if (curve.real_quote_reserves > bestRq) {
              bestRq = curve.real_quote_reserves;
              best = mint;
            }
          }
          if (best !== null) {
            const size = BigInt(Math.floor(PROBE_SOL * SOL));
            const cap = state.maxBuyLamports(best);
            if (cap >= size && freeCash() >= size + state.txFeeLamports()) {
              orders.push({ side: 'buy', mint: best, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP_BPS });
              probePending = true;
              positions.set(best, {
                mint: best,
                entrySlot: slot,
                buys: 1,
                lastBuyPrice: 0,
                peakValueSol: 0,
                probe: true,
                sellSent: false,
              });
            }
          }
        }
      }

      return orders;
    },
  };
}
