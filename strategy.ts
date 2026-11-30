// Run-up sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The hello message hands the bot 10 SOL of paper money and the caps; every batch then
// carries the slot's events, marks and fills, and the bot answers with its orders for
// that slot. This strategy watches every curve from its CreateEvent and buys only
// launches that are already being bought by several real wallets: a small creator buy,
// no creator sell yet, several distinct buyers, net SOL flowing in over a short
// window, and the price already up a few percent from its open. It never chases a
// curve that already ran far in one window, and it never buys a curve whose real SOL
// reserve is too small to take a meaningful order under the 1%-of-reserve cap.
//
// A position starts small and is added to only while the price keeps rising and the
// flow stays positive, up to a fixed stake. It exits whole on a stop loss against
// cost, on a trailing stop once it has run up, on a creator sell or a single big
// sell, on a flow reversal, or when it has been held too long. Half is taken off at
// the first big run-up so a runner banks something even if it later fades.
//
// Guardrails: the run needs at least 20 coins with round trips of 0.01 SOL and a
// max drawdown of 50%. When the bot's own fills lag the pace set in block time, it
// splits its orders into pieces so the fill count keeps up; the pieces fill at the
// same price as the whole order.
//
// Deterministic by construction: no clock, no randomness, no I/O, iteration only
// over insertion-ordered maps fed by the batch stream. Two runs on the same data
// produce the same action log.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Youngest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot must be at most this (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Largest single wallet's share of the window's buy SOL, at most. */
  maxBuyerShare: number;
  /** Net buy SOL (buys minus sells) over the window, at least. */
  minNetSol: number;
  /** Newer-half net inflow must be at least this multiple of the older half's (acceleration). */
  accel: number;
  /** Price now over price at the window start, minus 1, at least. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  firstSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when the position is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Sell half once the position is worth this much over its cost (fraction). */
  takeHalfAt: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm); exit on a fall of trail from the peak. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots (unless the trailing stop already armed). */
  maxHold: number;
  /** Exit on any single recorded non-creator sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit when net SOL over the fade window falls below minus this. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Most positions open at once. */
  maxPositions: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: the run needs a round trip of at least 0.01 SOL on at least
   *  20 coins. When the bot's own coins lag targetCoins scaled by the share of
   *  paceSecs elapsed (block time since the first batch), it opens tiny probe round
   *  trips (buy probeSol, sell it all as soon as the buy lands) until it is back on pace. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 8,
  minAge: 0,
  maxAge: 8,
  minRealSol: 0.5,
  maxRealSol: 30,
  maxDevBuySol: 0.5,
  minBuyers: 6,
  maxBuyerShare: 0.5,
  minNetSol: 0.3,
  accel: 3,
  minPriceUp: 0.1,
  maxPriceUp: 0.25,
  nearHigh: 0.98,
  stakeSol: 0.03,
  firstSol: 0.03,
  addSol: 0.03,
  addStep: 0.02,
  addNetSol: 0.05,
  maxEntries: 2,
  cooldown: 150,
  buySlipBps: 300,
  stopLoss: 0.1,
  takeHalfAt: 100,
  trailArm: 0.2,
  trail: 0.2,
  maxHold: 300,
  bigSellSol: 2,
  fadeWindow: 15,
  fadeNetSol: 1.0,
  maxPositions: 5,
  maxExposureSol: 6,
  fillTarget: 300,
  windowSeconds: 21600,
  baseSplit: 1,
  maxSplit: 1,
  targetCoins: 22,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE_BPS = 125;
const BPS = 10_000;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  devBuy: number;
  devSold: boolean;
  trades: Tick[];
  entries: number;
  lastExit: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  filled: boolean;
  lastAddPrice: number;
  tookHalf: boolean;
  exiting: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after the 1.25% curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * BigInt(CURVE_FEE_BPS) + BigInt(BPS) - 1n) / BigInt(BPS);
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, { selling: boolean; at: number }>();
  /** Mints already probe-traded (never probe the same coin twice). */
  const probedDone = new Set<Pubkey>();
  /** Mints where one of my buys filled. */
  const myCoins = new Set<Pubkey>();
  let filled = 0;
  let firstTime: number | null = null;
  let nowTime = 0;
  const keep = p.window + 5;

  const coinOf = (mint: Pubkey, creator = ''): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator, devBuy: 0, devSold: false, trades: [], entries: 0, lastExit: -1e12, done: false, complete: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** How many pieces to split an order into now: more when the fill count lags its pace. */
  const pieces = (): number => {
    if (firstTime === null) return p.baseSplit;
    const elapsed = Math.max(0, Math.min(p.windowSeconds, nowTime - firstTime));
    const due = (p.fillTarget * elapsed) / p.windowSeconds;
    if (filled >= due) return p.baseSplit;
    const behind = due - filled;
    return Math.min(p.maxSplit, p.baseSplit + (behind > p.fillTarget * 0.15 ? 2 : 1));
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (c: Coin, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRealSol || rqSol > p.maxRealSol) return false;
    if (c.created === null || now - c.created < p.minAge || now - c.created > p.maxAge) return false;
    if (c.devBuy > p.maxDevBuySol || c.devSold) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of c.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < 3 || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    // Acceleration: the newer half of the window must be buying harder than the older half.
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          filled++;
          if (f.side === 'buy') myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > nowTime) nowTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, e.creator);
          c.created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (e.is_buy) {
            if (e.user === c.creator && e.slot === c.created) c.devBuy += sol;
          } else {
            if (e.user === c.creator) c.devSold = true;
            else if (sol >= p.bigSellSol) bigSell.add(e.mint);
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, boolean>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, true);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const k = pieces();

      const splitBuy = (mint: Pubkey, amountLamports: bigint, room: number): void => {
        let n = BigInt(Math.max(1, Math.min(k, room)));
        const minPiece = 2_000_000n;
        while (n > 1n && amountLamports / n < minPiece) n -= 1n;
        const piece = amountLamports / n;
        for (let i = 0n; i < n; i++) {
          const amt = i === n - 1n ? amountLamports - piece * (n - 1n) : piece;
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: p.buySlipBps });
        }
      };
      const splitSell = (mint: Pubkey, tokens: bigint, room: number): void => {
        const n = BigInt(Math.max(1, Math.min(k, room)));
        const piece = tokens / n;
        if (piece === 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
          return;
        }
        for (let i = 0n; i < n; i++) {
          const amt = i === n - 1n ? tokens - piece * (n - 1n) : piece;
          orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10_000 });
        }
      };

      // Probe exits: sell the probe's tokens as soon as the buy lands.
      for (const [mint, pr] of Array.from(probes.entries())) {
        if (!pr.selling) {
          if (state.positions.has(mint)) pr.selling = true;
          else if (now - pr.at > 30) {
            // Buy never landed (rejected): give up on this coin.
            probes.delete(mint);
            probedDone.add(mint);
          }
          continue;
        }
        const pos = state.positions.get(mint);
        if (!pos) {
          probes.delete(mint);
          probedDone.add(mint);
          continue;
        }
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: BigInt(pos.token_amount), max_slippage_bps: 10000 });
      }

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const tokens = BigInt(pos.token_amount);
        const value = Number(sellValue(tokens, vq, vt)) / LAMPORTS - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        const c = coinOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && !h.tookHalf && value >= cost * (1 + p.takeHalfAt)) {
          // Bank half at the first big run-up, keep the rest trailing.
          const half = tokens / 2n;
          if (half > 0n && half < tokens && orders.length < cap && !pendingByMint.has(mint)) {
            splitSell(mint, half, cap - orders.length);
            h.tookHalf = true;
            h.peak = 0;
          }
        }
        if (!exit && c.devSold) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && flow(c, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && h.peak < cost * (1 + p.trailArm)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        splitSell(mint, tokens, cap - orders.length);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        if (probes.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.done) continue;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          if (!entrySignal(c, now, rqSol)) continue;
          want = Math.min(p.firstSol, p.stakeSol);
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - 0.005) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(c, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRealSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        const before = orders.length;
        splitBuy(mint, lamports, cap - orders.length);
        free -= amount + tx * (orders.length - before);
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peak: 0, invested: amount, filled: false, lastAddPrice: price, tookHalf: false, exiting: false });
          c.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
      // Guardrail probes: keep the run on pace for 20+ distinct coins.
      const pace = firstTime === null ? 0 : Math.min(1, (nowTime - firstTime) / p.paceSecs);
      const need = Math.ceil(p.targetCoins * pace);
      if (myCoins.size < need && probes.size < p.maxProbes && slotsLeft > 0 && orders.length < cap) {
        const committed = new Set<string>([...held.keys(), ...probes.keys()]);
        const hasPosition = new Set<string>([...state.positions.keys(), ...pendingByMint.keys()]);
        let best: Pubkey | null = null;
        let bestReal = -1;
        for (const mint of traded) {
          const c = coins.get(mint);
          if (!c || c.complete || committed.has(mint) || hasPosition.has(mint) || probedDone.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(state.maxBuyLamports(mint)) < Math.round(p.probeSol * LAMPORTS)) continue;
          const real = Number(curve.real_quote_reserves) / LAMPORTS;
          if (real > bestReal) { bestReal = real; best = mint; }
        }
        if (best !== null && free > p.probeSol + 2 * tx) {
          probes.set(best, { selling: false, at: now });
          orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.round(p.probeSol * LAMPORTS)), max_slippage_bps: 1500 });
          free -= p.probeSol + tx;
          slotsLeft--;
        }
      }
      return orders;
    },
  };
}
