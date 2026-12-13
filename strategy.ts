// Sprint momentum strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The dev window says most curves die: of 1,222 mints, 35 completed and most never held more
// than 20 SOL of real reserve. So the bot is built to lose small and often, and to be sized up
// only on the rare curve that keeps pulling broad inflow:
//
//   * Entries need a tape, not a spike: over the last `window` slots the curve must show net SOL
//     inflow from several distinct buyers, no single wallet dominating the buys, the price up
//     but not vertical, sitting near its window high, with the newer half of the window pulling
//     at least as much net SOL as the older half. The curve must be old enough that a bundled
//     launch has had time to dump, and its real reserve must sit in a band where the 1% order
//     cap still allows a meaningful buy but the run is not already priced in.
//   * The first buy is small. Adds happen only into strength: price above the last buy's
//     decision price by `addStep`, net inflow still positive, position not underwater. Total
//     cost across all positions is capped (`maxExposureSol`) so even a simultaneous gap-through
//     of every stop cannot breach the 50% drawdown guardrail.
//   * Exits are checked every batch against the position's close value (what a sell would net
//     after curve fees and the tx fee, capped at the curve's real reserve): a hard stop, a
//     trailing stop once the trade has paid for its risk, a partial take-profit at `tpMult`,
//     a fade exit when the tape turns to net outflow, an exhaustion exit when buy volume
//     collapses against the prior window (it front-runs the dump the fade exit would chase),
//     and a time stop for trades that go nowhere. A curve whose real reserve passes `rideRqSol` is
//     close to completion, which closes positions at final reserves, so fade and time exits
//     stand down there; the stop and the trail still guard it.
//   * Guardrails need round trips of at least 0.01 SOL on at least 20 coins. The bot counts
//     its own completed round trips and, when they lag a pace set by elapsed block time,
//     runs tiny probe round trips (buy `probeSol`, sell on the next batch) on the most liquid
//     curve it has not counted yet. Probes cost a few ten-thousandths of a SOL in fees.
//   * An equity guard watches cash plus close values against their peak: below 70% of peak
//     new stakes halve, below 60% only probes and exits run.
//
// Deterministic by construction: no clock, no randomness (the hello seed is unused), candidates
// ranked by an explicit score with the mint string as tie-break, all other iteration follows
// the batch stream's own order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Tape window for entry signals, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) required over the window. */
  minNetSol: number;
  /** Buy trades required in the window. */
  minBuys: number;
  /** Distinct buying wallets required in the window. */
  minBuyers: number;
  /** Price rise over the window must sit inside [minPriceUp, maxPriceUp]. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of window buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve band for entries. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the curve was first seen before an entry is allowed. */
  minAge: number;
  /** First buy of a position, SOL. */
  initialSol: number;
  /** Each add-on buy, SOL. */
  addSol: number;
  /** Most SOL of cost in one position. */
  stakeSol: number;
  /** Add only when price is this far above the last buy's decision price. */
  addStep: number;
  /** Add only while close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while window net inflow is at least this, SOL. */
  addNetSol: number;
  /** Slippage tolerance on buys, bps. Sells always go out wide open. */
  buySlipBps: number;
  /** Sell everything when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: sell when close value falls to peak * (1 - trail). */
  trail: number;
  /** The trail arms once close value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Sell tpFrac of the position once close value reaches cost * tpMult (0 disables). */
  tpMult: number;
  tpFrac: number;
  /** Fade exit: net SOL over the last fadeWindow slots below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Time stop after this many slots held, unless up at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Real reserve at which fade/time exits stand down (completion is near). */
  rideRqSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions at once; the remaining slot(s) are for probes. */
  maxMain: number;
  /** Most SOL of cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: completed round trips to reach by paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  /** Probe round-trip size, SOL (must stay above the 0.01 SOL round-trip floor). */
  probeSol: number;
  /** Probes only run on curves holding at least this real SOL. */
  probeMinRqSol: number;
  /** Equity guard: halve stakes below ddHalve of peak equity, entries off below ddOff. */
  ddHalve: number;
  ddOff: number;
  /** Exhaustion exit: sell when buy SOL in the last fadeWindow slots falls below this share
   *  of the prior fadeWindow slots' buy SOL (0 disables). */
  exhaustRatio: number;
  /** Regime filter: when the last regimeTrips closed trips sum negative, stakes scale by
   *  regimeStakeMult and the entry bar rises (minNetSol x regimeBarMult, minBuyers +
   *  regimeBuyerAdd). 0 disables. */
  regimeTrips: number;
  regimeStakeMult: number;
  regimeBarMult: number;
  regimeBuyerAdd: number;
}

// Tuned on the kit's dev window with tools/sweep.ts, preferring flat regions of each grid
// over its single best cell, then re-checked on 6-hour slices of that window (the final
// phase runs a fresh 6 hours). The whale-sell exit, dip entry and signal-scaled sizing
// were all tried and removed: each tested negative against this set. The regime filter
// survives in bar-only form: raising the entry bar after losing trips beat shrinking
// stakes on both the full window and the slices.
export const DEFAULT_PARAMS: Params = {
  window: 90,
  minNetSol: 4,
  minBuys: 6,
  minBuyers: 14,
  minPriceUp: 0.15,
  maxPriceUp: 2.5,
  accel: 1.0,
  nearHigh: 0.9,
  maxBuyerShare: 0.35,
  minRqSol: 10,
  maxRqSol: 40,
  minAge: 400,
  initialSol: 0.15,
  addSol: 0.15,
  stakeSol: 0.6,
  addStep: 0.05,
  addIfUp: 0.0,
  addNetSol: 0.5,
  buySlipBps: 800,
  stopLoss: 0.25,
  trail: 0.22,
  trailArm: 0.2,
  tpMult: 2.0,
  tpFrac: 0.34,
  fadeWindow: 25,
  fadeNetSol: 1.5,
  exhaustRatio: 0.15,
  maxHold: 800,
  holdIfUp: 0.2,
  rideRqSol: 40,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 3.0,
  targetCoins: 24,
  paceSecs: 18000,
  probeSol: 0.02,
  probeMinRqSol: 5,
  ddHalve: 0.7,
  ddOff: 0.6,
  regimeTrips: 6,
  regimeStakeMult: 1,
  regimeBarMult: 1.5,
  regimeBuyerAdd: 4,
};

const SOL = 1e9;
const TAPE_KEEP_SLOTS = 600;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Track {
  tape: TapeTrade[];
  firstSlot: number;
  feeBps: number;
  creatorBps: number;
  entries: number;
  lastExitSlot: number;
  // open-position bookkeeping (reset when flat)
  entrySlot: number;
  peakValue: number;
  lastBuyPrice: number;
  tpDone: boolean;
  probe: boolean;
  // realized-PnL accounting for the current position (lamports, fees included)
  spent: number;
  got: number;
  // guardrail counting
  roundTripBuy: boolean; // current/last position had a filled buy >= 0.01 SOL
  counted: boolean; // a qualifying round trip on this mint already completed
}

interface WindowStats {
  netSol: number;
  buys: number;
  buyers: number;
  priceUp: number;
  nearHighRatio: number;
  accelOk: boolean;
  maxBuyerShare: number;
  priceNow: number;
}

export function createStrategy(p: Params): Bot {
  const tracks = new Map<Pubkey, Track>();
  const pendingBuyPrice = new Map<Pubkey, number>();
  const pendingBuyProbe = new Map<Pubkey, boolean>();
  let orderSeq = 0;
  let firstBlockTime: number | null = null;
  let peakEquity = 0;
  let countedCoins = 0;
  const recentTrips: number[] = [];

  const track = (mint: Pubkey, slot: number): Track => {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        tape: [],
        firstSlot: slot,
        feeBps: 95,
        creatorBps: 30,
        entries: 0,
        lastExitSlot: -1_000_000,
        entrySlot: -1,
        peakValue: 0,
        lastBuyPrice: 0,
        tpDone: false,
        probe: false,
        spent: 0,
        got: 0,
        roundTripBuy: false,
        counted: false,
      };
      tracks.set(mint, t);
    }
    return t;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  /** What selling `tokens` now would net, in lamports (float), after curve fees and the tx fee. */
  const closeValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (c === undefined || tokens <= 0n) return 0;
    const t = track(mint, state.slot);
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    const tk = Number(tokens);
    let q = (tk * vq) / (vt + tk);
    const rq = Number(c.real_quote_reserves);
    if (q > rq) q = rq;
    const proceeds = q * (1 - (t.feeBps + t.creatorBps) / 10_000);
    return proceeds - Number(state.txFeeLamports());
  };

  const windowStats = (t: Track, nowSlot: number, window: number): WindowStats | null => {
    const from = nowSlot - window;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    let high = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    let olderNet = 0;
    let newerNet = 0;
    const mid = nowSlot - window / 2;
    const buyerSol = new Map<string, number>();
    for (const tr of t.tape) {
      if (tr.slot <= from) continue;
      if (firstPrice === 0) firstPrice = tr.price;
      lastPrice = tr.price;
      if (tr.price > high) high = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot <= mid) olderNet += signed;
      else newerNet += signed;
      if (tr.buy) {
        buys += 1;
        buySol += tr.sol;
        buyerSol.set(tr.user, (buyerSol.get(tr.user) ?? 0) + tr.sol);
      }
    }
    if (firstPrice === 0 || lastPrice === 0) return null;
    let maxShare = 0;
    if (buySol > 0) {
      for (const v of buyerSol.values()) if (v / buySol > maxShare) maxShare = v / buySol;
    }
    return {
      netSol: net,
      buys,
      buyers: buyerSol.size,
      priceUp: lastPrice / firstPrice - 1,
      nearHighRatio: high > 0 ? lastPrice / high : 0,
      accelOk: newerNet > 0 && (olderNet <= 0 || newerNet >= p.accel * olderNet),
      maxBuyerShare: maxShare,
      priceNow: lastPrice,
    };
  };

  const netOver = (t: Track, nowSlot: number, window: number): number => {
    let net = 0;
    for (const tr of t.tape) {
      if (tr.slot <= nowSlot - window) continue;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Buy SOL in (nowSlot - 2*window, nowSlot - window] and in (nowSlot - window, nowSlot]. */
  const buySolHalves = (t: Track, nowSlot: number, window: number): { prior: number; recent: number } => {
    let prior = 0;
    let recent = 0;
    for (const tr of t.tape) {
      if (!tr.buy) continue;
      if (tr.slot > nowSlot - window) recent += tr.sol;
      else if (tr.slot > nowSlot - 2 * window) prior += tr.sol;
    }
    return { prior, recent };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = state.slot;
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();

      // ---- fold the batch into tapes and fill bookkeeping
      // Mints whose reserves or tape changed this batch: the only ones whose entry signal or
      // close value can have moved, so the only ones worth re-evaluating.
      const dirty = new Set<Pubkey>();
      for (const m of batch.marks) dirty.add(m.mint);
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          track(e.mint, e.slot);
        } else if (e.event === 'TradeEvent') {
          const t = track(e.mint, e.slot);
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          t.tape.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.sol_amount)) / SOL,
            user: e.user,
            price,
          });
          while (t.tape.length > 0 && t.tape[0]!.slot <= slot - TAPE_KEEP_SLOTS) t.tape.shift();
          const fb = Number(BigInt(e.fee_basis_points));
          if (fb > 0) {
            t.feeBps = fb;
            t.creatorBps = Number(BigInt(e.creator_fee_basis_points));
          }
          dirty.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          const t = track(e.mint, e.slot);
          if (t.roundTripBuy && !t.counted) {
            t.counted = true;
            countedCoins += 1;
          }
          t.entrySlot = -1;
          t.probe = false;
          t.lastExitSlot = e.slot;
        }
      }
      for (const f of batch.fills) {
        const t = track(f.mint, slot);
        if (f.side === 'buy') {
          const wasProbe = pendingBuyProbe.get(f.mint) ?? false;
          if (f.status === 'filled') {
            if (t.entrySlot < 0) {
              t.entrySlot = slot;
              t.peakValue = 0;
              t.tpDone = false;
              t.probe = wasProbe;
              t.entries += 1;
              t.spent = 0;
              t.got = 0;
            }
            t.spent += Number(BigInt(f.quote_lamports) + BigInt(f.fee_lamports) + BigInt(f.tx_fee_lamports));
            t.lastBuyPrice = pendingBuyPrice.get(f.mint) ?? t.lastBuyPrice;
            if (BigInt(f.quote_lamports) >= 10_000_000n) t.roundTripBuy = true;
          }
          pendingBuyPrice.delete(f.mint);
          pendingBuyProbe.delete(f.mint);
        } else if (f.side === 'sell' && f.status === 'filled') {
          t.got += Number(BigInt(f.quote_lamports) - BigInt(f.fee_lamports) - BigInt(f.tx_fee_lamports));
          if (!state.positions.has(f.mint)) {
            if (t.roundTripBuy && !t.counted) {
              t.counted = true;
              countedCoins += 1;
            }
            if (!t.probe && t.spent > 0) {
              recentTrips.push(t.got - t.spent);
              while (recentTrips.length > Math.max(p.regimeTrips, 1)) recentTrips.shift();
            }
            t.spent = 0;
            t.got = 0;
            t.roundTripBuy = false;
            t.entrySlot = -1;
            t.probe = false;
            t.lastExitSlot = slot;
          }
        }
      }

      // ---- equity guard
      let equity = Number(state.cash);
      let exposure = 0;
      for (const [mint, h] of state.positions) {
        equity += Math.max(0, closeValue(state, mint, h.token_amount));
        exposure += Number(h.cost_lamports) / SOL;
      }
      if (equity > peakEquity) peakEquity = equity;
      const eqRatio = peakEquity > 0 ? equity / peakEquity : 1;
      let stakeScale = eqRatio < p.ddOff ? 0 : eqRatio < p.ddHalve ? 0.5 : 1;
      // Regime filter: a run of losing trips means the tape is not paying for momentum;
      // shrink stakes and raise the entry bar until it does again.
      const cold = p.regimeTrips > 0 && recentTrips.length >= p.regimeTrips
        && recentTrips.reduce((a, b) => a + b, 0) < 0;
      if (cold) stakeScale *= p.regimeStakeMult;
      const minNetSol = cold ? p.minNetSol * p.regimeBarMult : p.minNetSol;
      const minBuyers = cold ? p.minBuyers + p.regimeBuyerAdd : p.minBuyers;

      const orders: OrderInput[] = [];
      let free = state.freeCashLamports();
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
        else pendingBuy.add(po.order.mint);
      }
      const sellAll = (mint: Pubkey): boolean => {
        const h = state.positions.get(mint);
        if (h === undefined || pendingSell.has(mint)) return false;
        if (orders.length >= caps.max_orders_per_batch) return false;
        orders.push({
          side: 'sell',
          mint,
          token_amount: h.token_amount,
          max_slippage_bps: 10_000,
          client_id: `s${++orderSeq}`,
        });
        pendingSell.add(mint);
        return true;
      };

      // ---- exits and probes-out
      for (const [mint, h] of state.positions) {
        const t = track(mint, slot);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (t.probe) {
          sellAll(mint);
          continue;
        }
        const cost = Number(h.cost_lamports);
        const value = closeValue(state, mint, h.token_amount);
        if (value > t.peakValue) t.peakValue = value;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        const riding = rqSol >= p.rideRqSol;
        let exit = false;
        if (value <= cost * (1 - p.stopLoss)) exit = true;
        else if (t.peakValue >= cost * (1 + p.trailArm) && value <= t.peakValue * (1 - p.trail)) exit = true;
        else if (!riding && p.exhaustRatio > 0 && t.entrySlot >= 0 && slot - t.entrySlot > p.fadeWindow) {
          const halves = buySolHalves(t, slot, p.fadeWindow);
          if (halves.prior > 0.5 && halves.recent < p.exhaustRatio * halves.prior) exit = true;
        }
        if (!exit && !riding && netOver(t, slot, p.fadeWindow) < -p.fadeNetSol) exit = true;
        else if (!riding && t.entrySlot >= 0 && slot - t.entrySlot > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (exit) {
          sellAll(mint);
          continue;
        }
        if (p.tpMult > 0 && !t.tpDone && value >= cost * p.tpMult && !pendingSell.has(mint)) {
          const sellTokens = (h.token_amount * BigInt(Math.round(p.tpFrac * 1000))) / 1000n;
          if (sellTokens > 0n && orders.length < caps.max_orders_per_batch) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: sellTokens,
              max_slippage_bps: 10_000,
              client_id: `s${++orderSeq}`,
            });
            pendingSell.add(mint);
            t.tpDone = true;
          }
        }
      }

      // ---- pyramiding into strength
      if (stakeScale > 0) {
        for (const [mint, h] of state.positions) {
          const t = track(mint, slot);
          if (t.probe || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const cost = Number(h.cost_lamports) / SOL;
          const stakeCap = p.stakeSol * stakeScale;
          if (cost >= stakeCap) continue;
          const price = priceOf(state, mint);
          if (t.lastBuyPrice <= 0 || price < t.lastBuyPrice * (1 + p.addStep)) continue;
          const value = closeValue(state, mint, h.token_amount);
          if (value < Number(h.cost_lamports) * (1 + p.addIfUp)) continue;
          if (netOver(t, slot, p.window) < p.addNetSol) continue;
          const cap = state.maxBuyLamports(mint);
          let amount = BigInt(Math.round(Math.min(p.addSol * stakeScale, stakeCap - cost) * SOL));
          if (amount > cap) amount = cap;
          if (amount < 10_000_000n) continue;
          if (exposure + Number(amount) / SOL > p.maxExposureSol) continue;
          if (orders.length >= caps.max_orders_per_batch || free < amount + txFee) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlipBps,
            client_id: `b${++orderSeq}`,
          });
          pendingBuyPrice.set(mint, price);
          pendingBuyProbe.set(mint, false);
          pendingBuy.add(mint);
          free -= amount + txFee;
          exposure += Number(amount) / SOL;
        }
      }

      // ---- fresh entries
      let mainOpen = 0;
      for (const [mint] of state.positions) if (!track(mint, slot).probe) mainOpen += 1;
      for (const mint of pendingBuy) if (!(pendingBuyProbe.get(mint) ?? false)) mainOpen += 1;
      if (stakeScale > 0 && mainOpen < p.maxMain) {
        interface Cand { mint: Pubkey; score: number; price: number }
        const cands: Cand[] = [];
        for (const mint of dirty) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const t = track(mint, slot);
          if (t.entries >= p.maxEntries) continue;
          if (slot - t.lastExitSlot < p.cooldown) continue;
          const created = curve.created_slot ?? t.firstSlot;
          if (slot - created < p.minAge) continue;
          const rqSol = Number(curve.real_quote_reserves) / SOL;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          const ws = windowStats(t, slot, p.window);
          if (ws === null) continue;
          if (ws.netSol < minNetSol || ws.buys < p.minBuys || ws.buyers < minBuyers) continue;
          if (ws.priceUp < p.minPriceUp || ws.priceUp > p.maxPriceUp) continue;
          if (!ws.accelOk || ws.nearHighRatio < p.nearHigh) continue;
          if (ws.maxBuyerShare > p.maxBuyerShare) continue;
          cands.push({ mint, score: ws.netSol * Math.sqrt(ws.buyers), price: ws.priceNow });
        }
        cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));
        for (const c of cands) {
          if (mainOpen >= p.maxMain) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
          const cap = state.maxBuyLamports(c.mint);
          let amount = BigInt(Math.round(p.initialSol * stakeScale * SOL));
          if (amount > cap) amount = cap;
          if (amount < 10_000_000n) continue;
          if (exposure + Number(amount) / SOL > p.maxExposureSol) continue;
          if (orders.length >= caps.max_orders_per_batch || free < amount + txFee) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlipBps,
            client_id: `b${++orderSeq}`,
          });
          pendingBuyPrice.set(c.mint, c.price);
          pendingBuyProbe.set(c.mint, false);
          pendingBuy.add(c.mint);
          free -= amount + txFee;
          exposure += Number(amount) / SOL;
          mainOpen += 1;
        }
      }

      // ---- guardrail probes
      const elapsed = firstBlockTime === null ? 0 : Math.max(0, (batch.events.find((e) => e.block_time)?.block_time ?? firstBlockTime) - firstBlockTime);
      const needed = Math.ceil(p.targetCoins * Math.min(1, elapsed / p.paceSecs));
      let probesOpen = 0;
      for (const [mint] of state.positions) if (track(mint, slot).probe) probesOpen += 1;
      for (const mint of pendingBuy) if (pendingBuyProbe.get(mint) ?? false) probesOpen += 1;
      if (countedCoins + probesOpen < needed && probesOpen < 1) {
        const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
        if (committed < caps.max_open_positions && orders.length < caps.max_orders_per_batch) {
          let best: Pubkey | null = null;
          let bestRq = -1;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
            const t = track(mint, slot);
            if (t.counted) continue;
            const rqSol = Number(curve.real_quote_reserves) / SOL;
            if (rqSol < p.probeMinRqSol) continue;
            if (rqSol > bestRq || (rqSol === bestRq && best !== null && mint < best)) {
              best = mint;
              bestRq = rqSol;
            }
          }
          if (best !== null) {
            const cap = state.maxBuyLamports(best);
            let amount = BigInt(Math.round(p.probeSol * SOL));
            if (amount > cap) amount = cap;
            if (amount >= 10_000_000n && free >= amount + txFee) {
              orders.push({
                side: 'buy',
                mint: best,
                quote_lamports: amount,
                max_slippage_bps: 10_000,
                client_id: `b${++orderSeq}`,
              });
              pendingBuyPrice.set(best, priceOf(state, best));
              pendingBuyProbe.set(best, true);
              free -= amount + txFee;
            }
          }
        }
      }

      return orders;
    },
  };
}
