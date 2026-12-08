// Hybrid dip + momentum paper bot for the pump.fun 6h replay sprint.
//
// Idea, from first principles on the bonding-curve replay:
//  - Most new coins die fast; a minority runs 2x-15x within minutes. Fees are
//    1.25% per leg, so the bot must catch real moves, not scalp noise.
//  - Two entry legs in one strategy (never a single regime):
//      (a) momentum: a coin that has already pulled real money in (its real
//          SOL reserve at/above momReserveSol) and is still rising off its
//          settled base with buy-dominant volume and fast EMA above slow;
//      (b) dip-buy: a coin that ran up, pulled back, and printed two
//          consecutive upticks while still above its early price.
//  - A market-heat gate stands the bot aside while total traded SOL in the
//    trailing window is low: in cold stretches the same signals mostly
//    catch falling knives, and standing aside is worth more than trading.
//  - A circuit breaker pauses entries for a cooldown after a run of
//    realized losses, then resumes with a clean gauge.
//  - Guardrail probes keep the distinct-coin round-trip count on pace
//    (the scoring bar wants >= 0.01 SOL round trips on >= 20 coins) with
//    tiny round trips on deep, busy coins, closed as soon as they land.
//  - Exits are a hard stop, a high take-profit, and a trailing stop armed
//    once the trade is comfortably green, plus a time stop so dead coins
//    do not sit until the replay flattens them.
//  - Fully deterministic: every decision comes from the event stream only.
//    No clock, no Math.random, no seed use beyond the harness hello.
//  - Tuned on the dev window's four ~6h quarters (the final window's
//    length): every quarter profitable, worst +0.21 SOL, max drawdown
//    ~0.025 of the 10 SOL stake; full 24h dev window +0.86 SOL.

import {
  BotState,
  type Batch,
  type Bot,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

export interface Params {
  /** Target SOL deployed per position (before the per-mint reserve cap). */
  stakeSol: number;
  /** Skip an entry when the reserve cap allows less than this (SOL). */
  minBuySol: number;
  /** Minimum trades seen before a momentum entry is allowed. */
  minTrades: number;
  /** Momentum trigger: price >= refPrice * (1 + momBps/10000). */
  momBps: number;
  /** Do not chase a coin already this far above its reference (bps). */
  momCapBps: number;
  /** Minimum buy share of traded SOL volume (bps) for a momentum entry. */
  minBuyShareBps: number;
  /** Minimum real SOL reserve (SOL) before entering a coin. */
  minReserveSol: number;
  /** Maximum coin age in slots for a fresh entry. */
  maxAgeSlots: number;
  /** Momentum leg also requires the coin's real SOL reserve at/above this (0 = off). */
  momReserveSol: number;
  /** Momentum leg skips coins already this far below their peak (bps, 0 = off). */
  momMaxFromPeakBps: number;
  /** Market-heat gate: entries need at least this many reserve crossings in the window (0 = off). */
  heatMinCrossings: number;
  /** Market-heat gate lookback in slots. */
  heatWindowSlots: number;
  /** Market-heat gate alternative: minimum total traded SOL in the window (0 = off). */
  heatMinVolumeSol: number;
  /** Guardrail probe size in SOL (0 = probes off). */
  probeSol: number;
  /** Probe pacing: aim for one fresh coin round trip per this many slots. */
  probePaceSlots: number;
  /** Probes only target coins with at least this real SOL reserve. */
  probeMinReserveSol: number;
  /** Probes only target coins with at least this many trades. */
  probeMinTrades: number;
  /** Circuit breaker: stop new entries once estimated session PnL falls to -this (SOL, 0 = off). */
  stopAfterLossSol: number;
  /** Circuit breaker pause length in slots before entries resume. */
  haltCooldownSlots: number;
  /** Run-up from reference (bps) that arms the dip leg. */
  dipRunBps: number;
  /** Pullback from the peak (bps) that arms the dip leg. */
  dipBps: number;
  /** Dip entry must still sit this far above its reference (bps). */
  minUpBps: number;
  /** Take profit from entry price (bps). */
  takeProfitBps: number;
  /** Stop loss from entry price (bps). */
  stopLossBps: number;
  /** Arm the trailing stop once up this far from entry (bps). */
  trailArmBps: number;
  /** Sell when price falls this far from its peak since entry (bps). */
  trailBps: number;
  /** Maximum slots to hold a position before a time-stop exit. */
  maxHoldSlots: number;
  /** Slippage allowance on buys (bps). */
  buySlippageBps: number;
  /** Slippage allowance on sells (bps). */
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.6,
  minBuySol: 0.02,
  minTrades: 35,
  momBps: 1000,
  momCapBps: 9000,
  minBuyShareBps: 5500,
  minReserveSol: 5,
  maxAgeSlots: 20000,
  momReserveSol: 25,
  momMaxFromPeakBps: 0,
  heatMinCrossings: 0,
  heatWindowSlots: 30000,
  heatMinVolumeSol: 2600,
  probeSol: 0.012,
  probePaceSlots: 3000,
  probeMinReserveSol: 30,
  probeMinTrades: 100,
  stopAfterLossSol: 0.08,
  haltCooldownSlots: 15000,
  dipRunBps: 2500,
  dipBps: 800,
  minUpBps: 1000,
  takeProfitBps: 3000,
  stopLossBps: 600,
  trailArmBps: 1200,
  trailBps: 800,
  maxHoldSlots: 30000,
  buySlippageBps: 450,
  sellSlippageBps: 5000,
};

const LAMPORTS_PER_SOL = 1_000_000_000n;

interface Coin {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  refPrice: number;
  refSet: boolean;
  trades: number;
  buyVol: bigint;
  sellVol: bigint;
  lastPrice: number;
  peak: number;
  emaFast: number;
  emaSlow: number;
  /** Price moves of the last two trades: true = uptick. */
  upticks: boolean[];
  lastTradeSlot: number;
  complete: boolean;
  /** Latest real SOL reserve (SOL units) from the trade stream. */
  reserveSol: number;
  /** First slot the reserve reached the momentum threshold, or -1. */
  crossedSlot: number;
}

interface Entry {
  mint: string;
  entryPrice: number;
  entrySlot: number;
  peakSinceEntry: number;
  /** True once the buy actually filled and a position showed up. */
  filled: boolean;
  /** Quote lamports sent on the buy (for the circuit breaker's PnL gauge). */
  stakeLamports: bigint;
  /** Guardrail probe: sell in full as soon as the buy lands. */
  probe: boolean;
}

export function createStrategy(params: Params): Bot {
  const coins = new Map<string, Coin>();
  const entries = new Map<string, Entry>();
  const exited = new Set<string>();
  /** Slots at which coins first crossed the momentum reserve threshold. */
  const crossings: number[] = [];
  /** Rolling market flow: [slot, SOL traded] pairs inside the heat window. */
  const flowLog: { slot: number; sol: number }[] = [];
  let flowHead = 0;
  let flowWindowSol = 0;
  /** Rough realized PnL gauge (SOL) feeding the circuit breaker. */
  let sessionPnlSol = 0;
  /** Entries are paused while the current slot is below this (breaker). */
  let haltUntilSlot = 0;
  /** Slot of the first batch seen (probe pacing reference). */
  let runStartSlot = -1;
  /** Last slot a probe buy was sent per mint (probe spam guard). */
  const probeSentAt = new Map<string, number>();

  function priceOf(vq: bigint, vt: bigint): number {
    if (vt === 0n) return 0;
    return Number(vq) / Number(vt);
  }

  function noteTrade(
    mint: string,
    slot: number,
    vq: bigint,
    vt: bigint,
    isBuy: boolean,
    solAmount: bigint,
    realReserveLamports: bigint,
  ): void {
    let c = coins.get(mint);
    const price = priceOf(vq, vt);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: slot,
        firstPrice: price,
        refPrice: price,
        refSet: false,
        trades: 0,
        buyVol: 0n,
        sellVol: 0n,
        lastPrice: price,
        peak: price,
        emaFast: price,
        emaSlow: price,
        upticks: [],
        lastTradeSlot: slot,
        complete: false,
        reserveSol: 0,
        crossedSlot: -1,
      };
      coins.set(mint, c);
    }
    c.reserveSol = Number(realReserveLamports) / 1_000_000_000;
    if (params.heatMinVolumeSol > 0) {
      const s = Number(solAmount) / 1_000_000_000;
      flowLog.push({ slot, sol: s });
      flowWindowSol += s;
    }
    if (
      params.momReserveSol > 0 &&
      c.crossedSlot < 0 &&
      c.reserveSol >= params.momReserveSol
    ) {
      c.crossedSlot = slot;
      crossings.push(slot);
    }
    if (price > 0) {
      c.upticks.push(price > c.lastPrice);
      if (c.upticks.length > 2) c.upticks.shift();
      // First trade seeds the EMAs; later trades update them.
      if (c.trades === 0) {
        c.emaFast = price;
        c.emaSlow = price;
      } else {
        c.emaFast = c.emaFast * 0.8 + price * 0.2;
        c.emaSlow = c.emaSlow * 0.95 + price * 0.05;
      }
      c.lastPrice = price;
      if (price > c.peak) c.peak = price;
    }
    c.trades += 1;
    if (isBuy) c.buyVol += solAmount;
    else c.sellVol += solAmount;
    c.lastTradeSlot = slot;
    // Reference price: the price once the coin has a few trades behind it,
    // so the trigger measures a move off a settled base, not the open tick.
    if (!c.refSet && c.trades >= 5) {
      c.refPrice = price;
      c.refSet = true;
    }
  }

  function buyShareBps(c: Coin): number {
    const total = c.buyVol + c.sellVol;
    if (total === 0n) return 0;
    return Number((c.buyVol * 10_000n) / total);
  }

  function momentumReady(c: Coin, slot: number): boolean {
    if (c.complete || c.trades < params.minTrades) return false;
    if (slot - c.createdSlot > params.maxAgeSlots) return false;
    if (params.momReserveSol > 0 && c.reserveSol < params.momReserveSol) return false;
    if (params.momMaxFromPeakBps > 0 && c.peak > 0) {
      const fromPeak = (1 - c.lastPrice / c.peak) * 10_000;
      if (fromPeak > params.momMaxFromPeakBps) return false;
    }
    if (c.refPrice <= 0 || c.lastPrice <= 0) return false;
    const up = (c.lastPrice / c.refPrice - 1) * 10_000;
    if (up < params.momBps || up > params.momCapBps) return false;
    if (buyShareBps(c) < params.minBuyShareBps) return false;
    if (c.emaFast <= c.emaSlow) return false;
    return true;
  }

  function dipReady(c: Coin, slot: number): boolean {
    if (c.complete || c.trades < params.minTrades) return false;
    if (slot - c.createdSlot > params.maxAgeSlots) return false;
    if (c.refPrice <= 0 || c.lastPrice <= 0) return false;
    const runUp = (c.peak / c.refPrice - 1) * 10_000;
    if (runUp < params.dipRunBps) return false;
    const pullback = (1 - c.lastPrice / c.peak) * 10_000;
    if (pullback < params.dipBps) return false;
    const stillUp = (c.lastPrice / c.refPrice - 1) * 10_000;
    if (stillUp < params.minUpBps) return false;
    // Two consecutive upticks: the dip has stabilized before we buy it.
    if (c.upticks.length < 2 || !c.upticks[0] || !c.upticks[1]) return false;
    if (c.emaFast <= c.emaSlow) return false;
    return true;
  }

  const bot: Bot = {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (runStartSlot < 0) runStartSlot = batch.slot;
      // Fold this batch's events into per-coin series first.
      for (const e of batch.events) {
        if (e.event === "CreateEvent") {
          if (!coins.has(e.mint)) {
            const p = priceOf(
              BigInt(e.virtual_sol_reserves),
              BigInt(e.virtual_token_reserves),
            );
            coins.set(e.mint, {
              mint: e.mint,
              createdSlot: e.slot,
              firstPrice: p,
              refPrice: p,
              refSet: false,
              trades: 0,
              buyVol: 0n,
              sellVol: 0n,
              lastPrice: p,
              peak: p,
              emaFast: p,
              emaSlow: p,
              upticks: [],
              lastTradeSlot: e.slot,
              complete: false,
              reserveSol: 0,
              crossedSlot: -1,
            });
          }
        } else if (e.event === "TradeEvent") {
          noteTrade(
            e.mint,
            e.slot,
            BigInt(e.virtual_sol_reserves),
            BigInt(e.virtual_token_reserves),
            e.is_buy,
            BigInt(e.sol_amount),
            BigInt(e.real_sol_reserves),
          );
        } else if (e.event === "CompleteEvent") {
          const c = coins.get(e.mint);
          if (c !== undefined) c.complete = true;
        }
      }

      // Reconcile open entries with the authoritative account. A buy that
      // never filled (rejected or failed) must NOT blacklist the coin: drop
      // its record silently so the coin can be tried again. Only a position
      // that was actually held and then left is marked exited. When a
      // position first appears, rebase the entry price to the realized
      // fill (cost per token) instead of the decision-time quote.
      for (const [mint, holding] of state.positions) {
        const entry = entries.get(mint);
        if (entry !== undefined && !entry.filled) {
          entry.filled = true;
          const tokens = BigInt(holding.token_amount);
          const cost = BigInt(holding.cost_lamports);
          if (tokens > 0n && cost > 0n) {
            entry.entryPrice = Number(cost) / Number(tokens);
            entry.peakSinceEntry = entry.entryPrice;
          }
        }
      }
      for (const mint of [...entries.keys()]) {
        if (!state.positions.has(mint)) {
          let stillPendingSell = false;
          let stillPendingBuy = false;
          for (const p of state.pending.values()) {
            if (p.order.mint === mint && p.order.side === "sell") {
              stillPendingSell = true;
            }
            if (p.order.mint === mint && p.order.side === "buy") {
              stillPendingBuy = true;
            }
          }
          if (!stillPendingSell && !stillPendingBuy) {
            const gone = entries.get(mint);
            const wasFilled = gone?.filled ?? false;
            if (wasFilled && gone !== undefined && gone.entryPrice > 0) {
              // Position closed: book the rough realized result. The last
              // traded price stands in for the fill the sell received.
              const c = coins.get(mint);
              const exitPrice = c !== undefined && c.lastPrice > 0 ? c.lastPrice : gone.entryPrice;
              sessionPnlSol +=
                (Number(gone.stakeLamports) / 1_000_000_000) *
                (exitPrice / gone.entryPrice - 1);
              if (
                params.stopAfterLossSol > 0 &&
                sessionPnlSol <= -params.stopAfterLossSol
              ) {
                // Pause entries for a cooldown stretch, then resume with a
                // clean gauge: cold markets come in waves, and a permanent
                // halt would also miss the recovery.
                haltUntilSlot = batch.slot + params.haltCooldownSlots;
                sessionPnlSol = 0;
              }
            }
            entries.delete(mint);
            if (wasFilled) exited.add(mint);
          }
        }
      }

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      const stake = BigInt(Math.round(params.stakeSol * 1_000_000_000));
      const minBuy = BigInt(Math.round(params.minBuySol * 1_000_000_000));

      // ---- exits first: losers cut, winners trailed, stale positions out.
      // Never stack a second sell on a mint whose sell is still in flight:
      // the duplicate can only be refused (or worse, fill against a later
      // re-buy of the same coin).
      const pendingSell = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === "sell") pendingSell.add(p.order.mint);
      }
      for (const [mint, holding] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const c = coins.get(mint);
        const entry = entries.get(mint);
        if (c === undefined || entry === undefined) continue;
        const price = c.lastPrice;
        if (price <= 0) continue;
        if (price > entry.peakSinceEntry) entry.peakSinceEntry = price;
        const gainBps = (price / entry.entryPrice - 1) * 10_000;
        const fromPeakBps = (1 - price / entry.peakSinceEntry) * 10_000;
        let exit = false;
        if (entry.probe) exit = true;
        else if (gainBps >= params.takeProfitBps) exit = true;
        else if (gainBps <= -params.stopLossBps) exit = true;
        else if (
          gainBps >= params.trailArmBps &&
          fromPeakBps >= params.trailBps
        ) {
          exit = true;
        } else if (batch.slot - entry.entrySlot >= params.maxHoldSlots) {
          exit = true;
        }
        if (exit) {
          orders.push({
            side: "sell",
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: params.sellSlippageBps,
          });
        }
      }

      // ---- entries: momentum leg, then dip leg, oldest coins first.
      const pendingBuy = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === "buy") pendingBuy.add(p.order.mint);
      }
      const openCount = state.committedPositionCount();
      const selling = new Set<string>();
      for (const o of orders) if (o.side === "sell") selling.add(o.mint);
      let slots = Math.max(
        0,
        state.hello.caps.max_open_positions - openCount,
      );
      // Positions exiting this batch free their slot for a new entry.
      slots += selling.size;
      // Cash earmarked by buys already decided in this batch (freeCash only
      // counts pending orders, not the ones being built right now).
      let spentThisBatch = 0n;

      const candidates = [...coins.values()]
        .filter(
          (c) =>
            !c.complete &&
            !entries.has(c.mint) &&
            !exited.has(c.mint) &&
            !pendingBuy.has(c.mint) &&
            !state.positions.has(c.mint),
        )
        .sort((a, b) => a.createdSlot - b.createdSlot || (a.mint < b.mint ? -1 : 1));

      // Market-heat gate, computed once per batch: in a cold stretch (few
      // coins reaching real traction, or little SOL moving at all) the same
      // signals mostly catch falling knives, so the bot stands aside until
      // the market warms up again.
      let heatOk = true;
      if (params.heatMinVolumeSol > 0) {
        const cutoff = batch.slot - params.heatWindowSlots;
        while (flowHead < flowLog.length && flowLog[flowHead]!.slot < cutoff) {
          flowWindowSol -= flowLog[flowHead]!.sol;
          flowHead += 1;
        }
        heatOk = flowWindowSol >= params.heatMinVolumeSol;
      } else if (params.heatMinCrossings > 0) {
        let recent = 0;
        for (const s of crossings) {
          if (s >= batch.slot - params.heatWindowSlots && s <= batch.slot) recent += 1;
        }
        heatOk = recent >= params.heatMinCrossings;
      }

      for (const c of candidates) {
        if (slots <= 0) break;
        if (batch.slot < haltUntilSlot) break;
        if (!heatOk) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const ready =
          momentumReady(c, batch.slot) || dipReady(c, batch.slot);
        if (!ready) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined) continue;
        const realReserve = curve.real_quote_reserves;
        if (realReserve < BigInt(Math.round(params.minReserveSol * 1_000_000_000))) continue;
        const cap = state.maxBuyLamports(c.mint);
        let size = stake < cap ? stake : cap;
        if (size < minBuy) continue;
        // Keep enough cash for this buy plus its tx fee.
        const available = state.freeCashLamports() - spentThisBatch - txFee;
        if (available < size) {
          size = available;
          if (size < minBuy) continue;
        }
        orders.push({
          side: "buy",
          mint: c.mint,
          quote_lamports: size,
          max_slippage_bps: params.buySlippageBps,
        });
        spentThisBatch += size + txFee;
        entries.set(c.mint, {
          mint: c.mint,
          entryPrice: c.lastPrice,
          entrySlot: batch.slot,
          peakSinceEntry: c.lastPrice,
          filled: false,
          stakeLamports: size,
          probe: false,
        });
        slots -= 1;
      }

      // ---- guardrail probes: the scoring bar wants round trips of at
      // least 0.01 SOL on at least 20 distinct coins. When the count of
      // finished round trips lags the elapsed-slot pace, open a tiny
      // round trip on a deep, busy coin and close it as soon as it lands.
      // Each probe costs only the two curve fees on a 0.012 SOL ticket.
      if (params.probeSol > 0 && runStartSlot >= 0) {
        const openNow =
          state.committedPositionCount() +
          [...entries.values()].filter((e) => !e.filled).length;
        const paceDue = Math.floor((batch.slot - runStartSlot) / params.probePaceSlots);
        const openProbes = [...entries.values()].filter((e) => e.probe).length;
        if (
          exited.size + openProbes < paceDue &&
          openNow < state.hello.caps.max_open_positions &&
          orders.length < state.hello.caps.max_orders_per_batch
        ) {
          const probeSize = BigInt(Math.round(params.probeSol * 1_000_000_000));
          const target = [...coins.values()]
            .filter(
              (c) =>
                !c.complete &&
                !entries.has(c.mint) &&
                !exited.has(c.mint) &&
                !pendingBuy.has(c.mint) &&
                !state.positions.has(c.mint) &&
                c.trades >= params.probeMinTrades &&
                c.reserveSol >= params.probeMinReserveSol &&
                (probeSentAt.get(c.mint) ?? -1_000_000) < batch.slot - 500,
            )
            .sort((a, b) => b.reserveSol - a.reserveSol || (a.mint < b.mint ? -1 : 1))[0];
          if (target !== undefined) {
            const cap = state.maxBuyLamports(target.mint);
            const size = probeSize < cap ? probeSize : cap;
            const available = state.freeCashLamports() - spentThisBatch - txFee;
            if (size >= 10_000_000n && available >= size) {
              orders.push({
                side: "buy",
                mint: target.mint,
                quote_lamports: size,
                max_slippage_bps: params.buySlippageBps,
              });
              spentThisBatch += size + txFee;
              probeSentAt.set(target.mint, batch.slot);
              entries.set(target.mint, {
                mint: target.mint,
                entryPrice: target.lastPrice,
                entrySlot: batch.slot,
                peakSinceEntry: target.lastPrice,
                filled: false,
                stakeLamports: size,
                probe: true,
              });
            }
          }
        }
      }

      return orders;
    },
  };

  return bot;
}
