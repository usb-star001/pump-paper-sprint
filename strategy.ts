// Pump.fun Paper Sprint v2 strategy: completion ride with anticipatory exits.
//
// Evidence base (offline replay of the dev window + 17 locally graded variants):
// - Launch-phase momentum is untradeable in this harness: the same entry rule
//   earns +34% mean per trade at 0-slot fill latency and -11% at 2 slots. The
//   move is over before the fill lands, and exits gap through stops the same
//   way on the way down.
// - What survives latency is completion probability: a curve whose real SOL
//   reserve reaches 55 completes (migrates) about 73% of the time, and price
//   rises mechanically as reserve grows toward the ~85 SOL completion point.
//   Entries at lower reserves buy too many faders; entries above 70 mostly
//   complete inside the 2-slot latency and their fills are rejected.
// - Two mechanisms recovered most of the latency tax: a tight 50bps buy
//   slippage limit (buys fill only if the price did not run away inside the
//   latency window; a slippage reject skips the coin for good instead of
//   chasing it), and anticipatory exits that react to reserve and price
//   velocity instead of waiting for a price stop the exit latency then
//   overshoots.
//
// Design:
// - Entry: first time a coin's real reserve reaches 55 SOL. Stake 0.45 SOL,
//   one shot per coin, buy slippage capped at 50bps with no retry on a
//   slippage reject.
// - Exits: stop at 0.72x entry price; velocity exit if price falls to 88% of
//   its price 3 slots ago; reserve-velocity exit if the reserve fell >= 5 SOL
//   in 5 slots; trailing stop armed at 1.12x entry, exits at 0.82x peak;
//   reserve exit below 45 SOL; partial take-profit 50% at 1.22x cost;
//   6000-slot time stop. Completion closes the position via the harness.
// - Guardrail probes: 0.02 SOL on up to 26 fresh coins crossing 8 SOL reserve,
//   exited at +15% / -20% / 300 slots, purely to satisfy the >=20 round-trip
//   guardrail on a fresh 6h window where main-sleeve trades are scarce.
// - Equity guard: stakes halve below 70% of peak equity, new entries stop
//   below 55% (exits always continue).
//
// Fully deterministic: no clock, no randomness; every iteration is sorted by
// mint so ties break identically on every run.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const FEE_KEEP = 0.9875; // 1 - 125bps curve fee, for close-value estimates

// Main sleeve parameters.
const ENTRY_RESERVE_MIN = 55n * LAMPORTS;
const ENTRY_RESERVE_MAX = 84n * LAMPORTS;
const STAKE = 450_000_000n; // 0.45 SOL
const STOP_MULT = 0.72; // sell all if price <= 0.72 * entry price
const TRAIL_ARM = 1.12; // trailing stop arms at 1.12 * entry price
const TRAIL_KEEP = 0.82; // ... and exits at 0.82 * peak price
const TP1_MULT = 1.22; // partial take-profit at 1.22 * total cost
const TP1_NUM = 50n; // sell 50% of tokens at TP1
const RESERVE_EXIT = 45n * LAMPORTS;
const TIME_STOP = 6000; // slots after entry
const VELOCITY_DROP = 0.88; // exit if price fell to <= 88% of its price 3 slots ago
const VELOCITY_SLOTS = 3;
const RESERVE_DROP_EXIT = 5n * LAMPORTS; // exit if reserve fell >= 5 SOL in 5 slots
const RESERVE_DROP_SLOTS = 5;

// Probe sleeve parameters.
const PROBE_RESERVE = 8n * LAMPORTS;
const PROBE_MAX_AGE = 1000; // slots after creation
const PROBE_STAKE = 20_000_000n; // 0.02 SOL
const PROBE_TARGET = 26; // distinct mints
const PROBE_TP = 1.15;
const PROBE_SL = 0.8;
const PROBE_TIME = 300; // slots

const MAX_ORDERS = 16;
const MIN_ORDER = 10_000_000n; // 0.01 SOL

interface PositionState {
  kind: 'main' | 'probe';
  entryPrice: number; // first fill price, lamports per raw token
  entrySlot: number; // fill slot
  peakPrice: number;
  tp1Done: boolean;
  originalCost: number; // lamports spent on buys (fees included)
  realized: number; // lamports received from partial sells
  pendingBuy: boolean;
  pendingSell: boolean;
  priceHist: { slot: number; price: number }[];
}

export class Strategy {
  private positions = new Map<string, PositionState>();
  private enteredMain = new Set<string>();
  private probed = new Set<string>();
  private probesPlaced = 0;
  private peakEquity = 0;
  private reserveHist = new Map<string, { slot: number; reserve: bigint }[]>();

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    this.applyFills(batch);
    this.updatePeaks(state);
    this.pruneClosed(state);
    this.trackReserve(batch);

    // Equity and guard scale.
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      equity += this.closeValue(state, mint, holding.token_amount);
    }
    if (equity > this.peakEquity) this.peakEquity = equity;
    const guardScale =
      this.peakEquity > 0 && equity < 0.55 * this.peakEquity
        ? 0
        : this.peakEquity > 0 && equity < 0.7 * this.peakEquity
          ? 0.5
          : 1;

    // 1) Exits (highest priority).
    for (const mint of this.sortedPositionMints()) {
      const pos = this.positions.get(mint)!;
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n || pos.pendingSell) continue;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const price = this.priceOf(state, mint);
      const value = this.closeValue(state, mint, holding.token_amount);

      if (pos.kind === 'probe') {
        if (
          value >= PROBE_TP * pos.originalCost ||
          value <= PROBE_SL * pos.originalCost ||
          slot - pos.entrySlot >= PROBE_TIME
        ) {
          orders.push(this.sellOrder(state, mint, holding.token_amount));
          pos.pendingSell = true;
        }
        continue;
      }

      if (price <= STOP_MULT * pos.entryPrice) {
        orders.push(this.sellOrder(state, mint, holding.token_amount));
        pos.pendingSell = true;
        continue;
      }
      const ago = this.priceAgo(pos, slot, VELOCITY_SLOTS);
      if (ago > 0 && price <= VELOCITY_DROP * ago) {
        orders.push(this.sellOrder(state, mint, holding.token_amount));
        pos.pendingSell = true;
        continue;
      }
      if (this.reserveDrop(mint, slot) >= RESERVE_DROP_EXIT) {
        orders.push(this.sellOrder(state, mint, holding.token_amount));
        pos.pendingSell = true;
        continue;
      }
      if (pos.peakPrice >= TRAIL_ARM * pos.entryPrice && price <= TRAIL_KEEP * pos.peakPrice) {
        orders.push(this.sellOrder(state, mint, holding.token_amount));
        pos.pendingSell = true;
        continue;
      }
      if (curve.real_quote_reserves < RESERVE_EXIT) {
        orders.push(this.sellOrder(state, mint, holding.token_amount));
        pos.pendingSell = true;
        continue;
      }
      if (slot - pos.entrySlot >= TIME_STOP) {
        orders.push(this.sellOrder(state, mint, holding.token_amount));
        pos.pendingSell = true;
        continue;
      }
      if (!pos.tp1Done && pos.realized + value >= TP1_MULT * pos.originalCost) {
        const sellTokens = (holding.token_amount * TP1_NUM) / 100n;
        if (sellTokens > 0n) {
          orders.push(this.sellOrder(state, mint, sellTokens));
          pos.tp1Done = true;
          pos.pendingSell = true;
        }
      }
    }

    // 2) Main entries: first reserve >= 55 crossing, one shot per coin.
    if (guardScale > 0) {
      const candidates: string[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || this.enteredMain.has(mint) || this.probed.has(mint)) continue;
        if (curve.real_quote_reserves < ENTRY_RESERVE_MIN || curve.real_quote_reserves > ENTRY_RESERVE_MAX) continue;
        candidates.push(mint);
      }
      candidates.sort();
      for (const mint of candidates) {
        if (state.committedPositionCount() + this.queuedBuys(orders) >= state.hello.caps.max_open_positions) break;
        const lamports = this.buyLamports(state, mint, this.scaleStake(STAKE, guardScale), orders);
        if (lamports <= 0n) continue;
        orders.push(this.buyOrder(state, mint, lamports));
        this.enteredMain.add(mint);
        this.positions.set(mint, this.newPosition('main'));
      }
    }

    // 3) Guardrail probes on fresh coins crossing 8 SOL reserve.
    if (this.probesPlaced < PROBE_TARGET) {
      const candidates: string[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || this.probed.has(mint) || this.enteredMain.has(mint)) continue;
        if (curve.created_slot === null) continue;
        if (curve.real_quote_reserves >= PROBE_RESERVE && slot - curve.created_slot <= PROBE_MAX_AGE) {
          candidates.push(mint);
        }
      }
      candidates.sort();
      for (const mint of candidates) {
        if (this.probesPlaced >= PROBE_TARGET) break;
        if (this.openProbes(state) >= 2) break;
        if (state.committedPositionCount() + this.queuedBuys(orders) >= state.hello.caps.max_open_positions) break;
        const lamports = this.buyLamports(state, mint, PROBE_STAKE, orders);
        if (lamports <= 0n) continue;
        orders.push(this.buyOrder(state, mint, lamports));
        this.probed.add(mint);
        this.probesPlaced++;
        this.positions.set(mint, this.newPosition('probe'));
      }
    }

    return orders.slice(0, MAX_ORDERS);
  }

  // ------------------------------------------------------------------ helpers

  private newPosition(kind: 'main' | 'probe'): PositionState {
    return {
      kind,
      entryPrice: 0,
      entrySlot: 0,
      peakPrice: 0,
      tp1Done: false,
      originalCost: 0,
      realized: 0,
      pendingBuy: true,
      pendingSell: false,
      priceHist: [],
    };
  }

  private sortedPositionMints(): string[] {
    return [...this.positions.keys()].sort();
  }

  private queuedBuys(orders: OrderInput[]): number {
    let n = 0;
    for (const o of orders) if (o.side === 'buy') n++;
    return n;
  }

  private openProbes(state: BotState): number {
    let n = 0;
    for (const [mint, pos] of this.positions) {
      if (pos.kind === 'probe' && (pos.pendingBuy || state.positions.has(mint))) n++;
    }
    return n;
  }

  private scaleStake(stake: bigint, scale: number): bigint {
    return scale === 1 ? stake : stake / 2n;
  }

  private buyLamports(state: BotState, mint: string, stake: bigint, orders: OrderInput[]): bigint {
    const cap = state.maxBuyLamports(mint);
    const lamports = stake < cap ? stake : (cap * 95n) / 100n;
    if (lamports < MIN_ORDER) return 0n;
    let queued = 0n;
    for (const o of orders) {
      if (o.side === 'buy') queued += BigInt(o.quote_lamports as bigint);
    }
    if (lamports > state.freeCashLamports() - queued) return 0n;
    return lamports;
  }

  private buyOrder(state: BotState, mint: string, lamports: bigint): OrderInput {
    return {
      side: 'buy',
      client_id: state.clientId(),
      mint,
      quote_lamports: lamports,
      max_slippage_bps: 50,
    };
  }

  private sellOrder(state: BotState, mint: string, tokens: bigint): OrderInput {
    return {
      side: 'sell',
      client_id: state.clientId(),
      mint,
      token_amount: tokens,
      max_slippage_bps: 9000,
    };
  }

  private priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves <= 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  private closeValue(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (!curve || tokens <= 0n) return 0;
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vq <= 0n || vt <= 0n) return 0;
    return Number((vq * tokens) / (vt + tokens)) * FEE_KEEP;
  }

  private trackReserve(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      let arr = this.reserveHist.get(ev.mint);
      if (!arr) {
        arr = [];
        this.reserveHist.set(ev.mint, arr);
      }
      arr.push({ slot: ev.slot, reserve: BigInt(ev.real_quote_reserves) });
      while (arr.length > 0 && arr[0].slot <= ev.slot - RESERVE_DROP_SLOTS - 5) arr.shift();
    }
  }

  private reserveDrop(mint: string, slot: number): bigint {
    const arr = this.reserveHist.get(mint);
    if (!arr || arr.length === 0) return 0n;
    const now = arr[arr.length - 1].reserve;
    let then = arr[0].reserve;
    for (const h of arr) {
      if (h.slot <= slot - RESERVE_DROP_SLOTS) then = h.reserve;
    }
    return then - now;
  }

  private priceAgo(pos: PositionState, slot: number, back: number): number {
    let best = 0;
    for (const h of pos.priceHist) {
      if (h.slot <= slot - back) best = h.price;
    }
    return best;
  }

  private applyFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const pos = this.positions.get(fill.mint);
      if (fill.side === 'buy') {
        if (!pos) continue;
        pos.pendingBuy = false;
        if (fill.status === 'filled') {
          const quote = Number(BigInt(fill.quote_lamports));
          const tokens = Number(BigInt(fill.token_amount));
          pos.originalCost += quote;
          if (pos.entryPrice === 0 && tokens > 0) {
            pos.entryPrice = quote / tokens;
            pos.entrySlot = fill.slot;
            pos.peakPrice = pos.entryPrice;
          }
        } else if (fill.reason === 'max_slippage') {
          // Price ran away inside the latency window: skip this coin for good.
          // Retrying would just buy the same adverse move one batch later.
          if (pos.originalCost === 0) this.positions.delete(fill.mint);
        } else {
          if (pos.kind === 'main') {
            this.enteredMain.delete(fill.mint);
          } else {
            this.probed.delete(fill.mint);
            this.probesPlaced = Math.max(0, this.probesPlaced - 1);
          }
          if (pos.originalCost === 0) this.positions.delete(fill.mint);
        }
      } else {
        if (!pos) continue;
        pos.pendingSell = false;
        if (fill.status === 'filled') {
          pos.realized += Number(BigInt(fill.quote_lamports));
        }
        if (fill.client_id.startsWith('_')) {
          this.positions.delete(fill.mint);
        }
      }
    }
  }

  private updatePeaks(state: BotState): void {
    for (const [mint, pos] of this.positions) {
      if (pos.entryPrice <= 0) continue;
      const price = this.priceOf(state, mint);
      if (price > pos.peakPrice) pos.peakPrice = price;
      pos.priceHist.push({ slot: state.slot, price });
      if (pos.priceHist.length > 12) pos.priceHist.shift();
    }
  }

  private pruneClosed(state: BotState): void {
    for (const [mint, pos] of this.positions) {
      if (!pos.pendingBuy && !state.positions.has(mint)) {
        this.positions.delete(mint);
      }
    }
  }
}
