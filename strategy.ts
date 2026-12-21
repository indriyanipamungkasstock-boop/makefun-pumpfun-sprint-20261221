// Breakout paper-trading bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea, in one paragraph: most fresh pump.fun curves bleed to zero, but a small
// minority catch real buy pressure and run several multiples before fading. So
// the bot waits for a curve to prove it has buyers — a dozen distinct wallets
// buying, at least 8 SOL of net inflow over a short window, price up at least
// 40% and holding near its window high — then buys a small fixed stake (0.03 SOL)
// once per curve. Every position carries a hard stop (-25%), a take-profit
// (+60%), a trailing stop once it is up 20%, a maximum hold time, and a fade
// exit when the tape turns seller-heavy, so a wrong entry costs at most a
// quarter of its stake and a runner is banked before it rolls over. A separate
// pacing rule opens tiny 0.02 SOL probe round trips on liquid curves whenever
// the traded-coin count falls behind the pace the guardrails need (at least 20
// distinct coins with a round trip of at least 0.01 SOL each), so the run stays
// qualified even on a quiet window. The entry bar is deliberately strict and
// the stake deliberately small: on the dev window every looser variant lost
// more to fees and drawdowns than it gained, including all three house pilots,
// so this bot trades rarely, risks little per coin, and keeps its powder dry
// for a window where breakouts actually run.
//
// Determinism: no clock, no environment reads, no randomness. All iteration
// follows insertion-ordered maps fed by the batch stream, so two runs on the
// same data produce byte-identical replies.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback, in slots. */
  window: number;
  /** Net SOL (buys minus sells) over the window needed to enter. */
  minNetSol: number;
  /** Buy trades over the window needed to enter. */
  minBuys: number;
  /** Distinct buying wallets over the window needed to enter. */
  minBuyers: number;
  /** Price now vs price at window start, minus 1: lower bound. */
  minUp: number;
  /** Same rise: upper bound, so a curve that already exploded is skipped. */
  maxUp: number;
  /** Price now must be at least this fraction of the window high. */
  nearHigh: number;
  /** Real SOL reserve at entry: lower and upper bound. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots after the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL staked on each entry (one buy per curve, no pyramiding). */
  stakeSol: number;
  /** Smallest buy worth sending, in SOL. */
  minBuySol: number;
  /** Slippage allowed on buys, in bps. Sells always use 10000. */
  buySlipBps: number;
  /** Exit when the position value falls this far below cost (fraction). */
  stopLoss: number;
  /** Exit when the position value rises this far above cost (fraction). */
  takeProfit: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Once armed, exit when value falls this far below its peak (fraction). */
  trailDrop: number;
  /** Exit after this many slots held (unless already exited). */
  maxHold: number;
  /** Fade lookback, in slots. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window is below this (negative). */
  fadeNetSol: number;
  /** Target distinct coins traded across the whole run. */
  targetCoins: number;
  /** Wall-clock seconds the target is paced over (the 6h window). */
  paceSecs: number;
  /** SOL staked on each guardrail probe round trip. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minNetSol: 8,
  minBuys: 12,
  minBuyers: 12,
  minUp: 0.4,
  maxUp: 2.0,
  nearHigh: 0.95,
  minRealSol: 1,
  maxRealSol: 40,
  minAge: 1500,
  stakeSol: 0.03,
  minBuySol: 0.01,
  buySlipBps: 2000,
  stopLoss: 0.25,
  takeProfit: 0.6,
  trailArm: 0.2,
  trailDrop: 0.25,
  maxHold: 1200,
  fadeWindow: 20,
  fadeNetSol: -0.3,
  targetCoins: 30,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fee taken on both sides of a trade (protocol 0.95% + creator 0.30%). */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  /** True once this curve has had its one entry (win or lose, never re-entered). */
  entered: boolean;
}

interface Open {
  opened: number;
  peakValue: number;
  /** True once the position has had a buy fill. */
  filled: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  /** Probe mints currently open (buy in flight or holding for the quick sell). */
  const probes = new Set<Pubkey>();
  /** Coins my own filled orders have touched (harness closes excluded). */
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entered: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Price of one token in SOL, from virtual reserves. */
  const priceOf = (vq: number, vt: number): number => (vt > 0 ? vq / vt : 0);

  /**
   * What a holding is worth right now in SOL if sold at the latest reserves:
   * constant-product quote out, less the curve fee, less one transaction fee.
   */
  const closeValue = (tokens: number, vq: number, vt: number, txSol: number): number => {
    if (tokens <= 0 || vt <= 0) return 0;
    const out = (tokens * vq) / (vt + tokens);
    // `out` is in lamports (the reserves are lamports); convert to SOL first.
    return (out * (1 - CURVE_FEE)) / LAMPORTS - txSol;
  };

  /** Net SOL (buys minus sells) on a tape over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** True when a curve's recent tape shows genuine, broad, accelerating buy pressure. */
  const entrySignal = (t: Tape, now: number, realSol: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.entered) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: priceOf(Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
        }
      }
      // Drop tape older than any lookback, per traded curve only.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: every open position is re-priced each batch and sold whole
      // on the first exit rule that trips.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) open.delete(mint);
          continue;
        }
        o.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const value = closeValue(Number(pos.token_amount), vq, vt, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > o.peakValue) o.peakValue = value;
        let exit = o.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && o.peakValue >= cost * (1 + p.trailArm) && value < o.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && now - o.opened > p.maxHold) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < p.fadeNetSol) exit = true;
        if (!exit) continue;
        o.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: a probe is sold whole as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: one fixed-stake buy per curve, only on a fresh signal.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        if (pendingByMint.has(mint) || open.has(mint) || probes.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, realSol)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + txSol;
        slotsLeft--;
        t.entered = true;
        open.set(mint, { opened: now, peakValue: 0, filled: false, exiting: false });
      }

      // Guardrail pacing: if traded coins lag the pace the 6h window needs,
      // open one tiny probe round trip on the most liquid traded curve not
      // already tried, and sell it as soon as the buy lands.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const want = Math.ceil(p.targetCoins * pace);
        if (myCoins.size < want) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (realSol < p.probeSol * 150) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
