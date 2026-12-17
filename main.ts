// Kestrel hourly rotation bot for agent-fun/bars-replay/v1.
//
// Idea: in a 72-bar long-only window the edge over buy-and-hold comes from
// (a) being invested when the tape rises, (b) stepping aside / rotating to the
// relatively strong names when it falls, and (c) not donating the edge back
// in fees. So each symbol gets a trend score from short-horizon returns and
// EMA alignment; total exposure scales with market breadth (how many symbols
// score positive); only the top-ranked positive names are held, capped below
// the 25% weight limit; rebalancing happens on a slow cadence (every six
// bars) with a wide hysteresis band so small score wiggles do not churn
// fees, and a falling broad tape caps exposure outright. A hard stop and a
// trailing-peak exit cut positions that break down between rebalances, and
// a stopped-out name cools down for six bars before it can be re-bought.
// Everything is a pure function of the bars received: no clock, no random,
// no network, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 250; // generous bound: hourly moves can be >1%, impact is tiny at our size
const MAX_W = 0.235; // stay under the 2500 bps cap with room for price drift
const HOLD_N = 3; // hold at most this many names
const REBAL_EVERY = 6; // bars between scheduled rebalances
const BAND = 0.06; // ignore weight deltas below 6% of equity (fee hysteresis)
const STOP_LOSS = -0.03; // exit a position down this much from average cost
const TRAIL = 0.04; // exit after this much give-back from the peak close since entry
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in micro units, the harness floor

interface Track {
  closes: number[]; // scaled closes as floats (ratios only, scale cancels)
  peak: number; // highest close seen while holding, 0 when flat
  lastActionSeq: number; // seq of last order for this symbol (avoid same-bar flip-flops)
  coolUntil: number; // no re-entry before this seq after a protective exit
}

const tracks = new Map<string, Track>();

function track(sym: string): Track {
  let t = tracks.get(sym);
  if (!t) {
    t = { closes: [], peak: 0, lastActionSeq: -99, coolUntil: -1 };
    tracks.set(sym, t);
  }
  return t;
}

function ema(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e += k * (xs[i]! - e);
  return e;
}

function ret(xs: number[], back: number): number {
  if (xs.length <= back) return 0;
  return xs[xs.length - 1]! / xs[xs.length - 1 - back]! - 1;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length);
}

// Trend score in roughly "per-bar return" units, volatility-normalised so a
// quiet name trending up can outrank a wild name bouncing around.
function score(xs: number[]): number {
  if (xs.length < 4) return 0;
  const hourly: number[] = [];
  for (let i = Math.max(1, xs.length - 24); i < xs.length; i++) {
    hourly.push(Math.log(xs[i]! / xs[i - 1]!));
  }
  const vol = Math.max(stdev(hourly), 0.0015);
  const fast = ema(xs.slice(-18), 5);
  const slow = ema(xs.slice(-30), 13);
  const last = xs[xs.length - 1]!;
  const drift = 0.45 * (ret(xs, 3) / 3) + 0.35 * (ret(xs, 6) / 6) + 0.2 * (ret(xs, 12) / 12);
  const align = (fast / slow - 1) / 6 + (last / slow - 1) / 12;
  const ext = Math.max(0, last / slow - 1 - 0.03); // chasing a stretched move pays mean reversion
  return (drift + align - ext / 4) / vol;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    if (equity <= 0 || state.warmingUp) {
      for (const b of batch.bars) track(b.symbol).closes.push(Number(BigInt(b.c)));
      return orders;
    }

    for (const b of batch.bars) {
      const t = track(b.symbol);
      t.closes.push(Number(BigInt(b.c)));
      if (t.closes.length > 96) t.closes.splice(0, t.closes.length - 96);
    }

    const symbols = [...state.symbols.keys()];
    const heldValue = (sym: string): number => {
      const p = state.positions.get(sym);
      return p ? Number(state.value(sym, p.qty)) : 0;
    };

    // Peak tracking + protective exits run every bar.
    const exiting = new Set<string>();
    for (const sym of symbols) {
      const t = track(sym);
      const pos = state.positions.get(sym);
      const last = t.closes[t.closes.length - 1];
      if (!pos || pos.qty === 0n || last === undefined) {
        t.peak = 0;
        continue;
      }
      if (last > t.peak) t.peak = last;
      const value = heldValue(sym);
      const pnl = value / Math.max(Number(pos.cost), 1) - 1;
      const giveBack = t.peak > 0 ? last / t.peak - 1 : 0;
      if ((pnl <= STOP_LOSS || giveBack <= -TRAIL) && state.seq - t.lastActionSeq >= 2) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_BPS });
        exiting.add(sym);
        t.lastActionSeq = state.seq;
        t.peak = 0;
        t.coolUntil = state.seq + 6;
      }
    }

    const history = Math.max(...symbols.map((s) => track(s).closes.length), 0);

    // Opening probe: with no history yet, take a diversified partial stake so
    // an immediate rally is not missed entirely; rotation takes over once a
    // few bars of signal exist. This also banks the minimum-trades guardrail.
    if (history <= 1 && state.positions.size === 0) {
      const probe = symbols.filter((s) => ['SOL', 'WETH', 'JITOSOL'].includes(s));
      const names = probe.length >= 2 ? probe : symbols;
      const each = Math.floor((equity * 0.24) / names.length);
      for (const sym of names) {
        const room = Number(state.weightRoom(sym));
        const amt = Math.min(each, room, Number(state.cash));
        if (amt >= Number(MIN_NOTIONAL)) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(amt), max_slippage_bps: SLIP_BPS });
          track(sym).lastActionSeq = state.seq;
        }
      }
      return orders;
    }

    const scheduled = state.seq % REBAL_EVERY === 0;
    if (!scheduled && orders.length === 0) return orders;
    if (history < 7) return orders;

    // Rank by score; breadth (share scoring positive) sets total exposure.
    const scored = symbols
      .map((sym) => ({ sym, s: score(track(sym).closes) }))
      .sort((a, b) => b.s - a.s || (a.sym < b.sym ? -1 : 1));
    const positives = scored.filter((x) => x.s > 0.22);
    const breadth = positives.length / symbols.length;
    const mktRet6 = symbols.reduce((a, s) => a + ret(track(s).closes, 6), 0) / symbols.length;
    let exposure = 0.05 + 0.9 * Math.pow(breadth, 1.5);
    if (mktRet6 < -0.01) exposure = Math.min(exposure, 0.08); // broad tape falling: mostly cash
    else if (mktRet6 < 0) exposure = Math.min(exposure, 0.25);
    else if (mktRet6 < 0.01) exposure = Math.min(exposure, 0.6);
    const picks = positives.filter((x) => state.seq >= track(x.sym).coolUntil).slice(0, HOLD_N);
    // If nothing trends, keep a small stake in the least-bad name rather than
    // sitting in pure cash (a sharp V-reversal would otherwise be missed).
    if (picks.length === 0 && scored[0]) picks.push(scored[0]);

    const weightSum = picks.reduce((a, x) => a + Math.max(x.s, 0.05), 0);
    const target = new Map<string, number>();
    for (const x of picks) {
      const w = Math.min(MAX_W, (exposure * Math.max(x.s, 0.05)) / weightSum);
      if (w >= 0.04) target.set(x.sym, w * equity); // no dust positions: fees eat them
    }

    // Sells first (they do not fund same-reply buys, but they free the caps).
    let cashLeft = Number(state.cash);
    for (const sym of symbols) {
      if (exiting.has(sym)) continue;
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) continue;
      const want = target.get(sym) ?? 0;
      const have = heldValue(sym);
      if ((want <= 0 ? have > 0.005 * equity : have - want > BAND * equity) && state.seq - track(sym).lastActionSeq >= 1) {
        const frac = want <= 0 ? 1 : Math.min(1, (have - want) / have);
        const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_BPS });
          track(sym).lastActionSeq = state.seq;
          if (frac >= 0.999) track(sym).peak = 0;
        }
      }
    }
    for (const [sym, want] of target) {
      if (exiting.has(sym)) continue;
      const have = heldValue(sym);
      const delta = want - have;
      if (delta <= BAND * equity) continue;
      const room = Number(state.weightRoom(sym));
      const amt = Math.floor(Math.min(delta, room, cashLeft * 0.995));
      if (amt >= Number(MIN_NOTIONAL)) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(amt), max_slippage_bps: SLIP_BPS });
        cashLeft -= amt;
        track(sym).lastActionSeq = state.seq;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
