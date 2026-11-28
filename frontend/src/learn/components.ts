/**
 * Nifty heavyweights check for the Learn CMP setup (watch only).
 *
 * Four of the largest Nifty 50 stocks are read on closed 5-minute candles. Each one scores four
 * price-action points, +1 bullish / -1 bearish:
 *   1. close above / below today's open
 *   2. close above / below today's VWAP (session volume; typical price when volume is missing)
 *   3. 5-minute structure: direction of the last BOS / CHoCH
 *   4. close above the previous day's high / below the previous day's low (0 inside)
 * Score +2 or more = Bullish, -2 or less = Bearish, otherwise Mixed.
 * Direction: UP when at least 3 of the 4 stocks are Bullish, DOWN when at least 3 are Bearish.
 * A stock's read at time T uses only its candles that closed by T.
 */

import { readStructure, type BreakEvent, type LearnBar } from "./structure";
import { istClock } from "./time";

export interface CompBar extends LearnBar {
  volume?: number;
}

export interface Component {
  id: string;
  /** candle store folder */
  symbol: string;
  label: string;
  /** approximate Nifty 50 weight, % (NSE, 31 Aug 2026) */
  weight: number;
}

export const COMPONENTS: readonly Component[] = [
  { id: "HDFCBANK", symbol: "NSE_EQ_INE040A01034", label: "HDFC Bank", weight: 9.85 },
  { id: "ICICIBANK", symbol: "NSE_EQ_INE090A01021", label: "ICICI Bank", weight: 9.45 },
  { id: "RELIANCE", symbol: "NSE_EQ_INE002A01018", label: "Reliance", weight: 7.83 },
  { id: "BHARTIARTL", symbol: "NSE_EQ_INE397D01024", label: "Airtel", weight: 5.0 },
];

export const AGREE = 3;
const M5 = 300;

export type Bias = "bull" | "bear" | "mixed";

export interface StockRead {
  time: number;
  close: number;
  open: number;
  vwap: number;
  trend: "up" | "down" | null;
  pdh: number | null;
  pdl: number | null;
  points: { open: number; vwap: number; trend: number; prevDay: number };
  score: number;
  bias: Bias;
  /** this candle made a new high / low of the day */
  newHigh: boolean;
  newLow: boolean;
}

export interface StockRow extends StockRead {
  id: string;
  label: string;
  weight: number;
}

export interface Verdict {
  direction: "up" | "down" | null;
  bull: number;
  bear: number;
  /** weight of the agreeing stocks as a share of the four, 0–100 */
  weightShare: number;
  all: boolean;
  text: string;
}

export interface ComponentState {
  asOf: number;
  rows: StockRow[];
  verdict: Verdict;
  warnings: string[];
}

export type ComponentBars = Readonly<Record<string, readonly CompBar[]>>;

function sign(n: number): number {
  return n > 0 ? 1 : n < 0 ? -1 : 0;
}

/** One read per candle of one stock. Index i only uses candles 0..i. */
export function readStock(bars: readonly CompBar[]): StockRead[] {
  const events: BreakEvent[] = [...readStructure(bars, { left: 3, right: 3 }).events].sort((a, b) => a.index - b.index);
  const out: StockRead[] = [];
  let day = "";
  let open = 0;
  let pv = 0;
  let vol = 0;
  let tp = 0;
  let n = 0;
  let hi = -Infinity;
  let lo = Infinity;
  let prevHigh: number | null = null;
  let prevLow: number | null = null;
  let e = 0;
  let trend: "up" | "down" | null = null;
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]!;
    const today = istClock(bar.time).day;
    if (today !== day) {
      if (day) {
        prevHigh = hi;
        prevLow = lo;
      }
      day = today;
      open = bar.open ?? bar.close;
      pv = 0;
      vol = 0;
      tp = 0;
      n = 0;
      hi = -Infinity;
      lo = Infinity;
    }
    while (e < events.length && events[e]!.index <= i) {
      trend = events[e]!.direction;
      e += 1;
    }
    const typical = (bar.high + bar.low + bar.close) / 3;
    const v = bar.volume ?? 0;
    pv += typical * v;
    vol += v;
    tp += typical;
    n += 1;
    const vwap = vol > 0 ? pv / vol : tp / n;
    const newHigh = bar.high > hi;
    const newLow = bar.low < lo;
    hi = Math.max(hi, bar.high);
    lo = Math.min(lo, bar.low);
    const points = {
      open: sign(bar.close - open),
      vwap: sign(bar.close - vwap),
      trend: trend === "up" ? 1 : trend === "down" ? -1 : 0,
      prevDay: prevHigh != null && bar.close > prevHigh ? 1 : prevLow != null && bar.close < prevLow ? -1 : 0,
    };
    const score = points.open + points.vwap + points.trend + points.prevDay;
    out.push({
      time: bar.time,
      close: bar.close,
      open,
      vwap: Math.round(vwap * 100) / 100,
      trend,
      pdh: prevHigh,
      pdl: prevLow,
      points,
      score,
      bias: score >= 2 ? "bull" : score <= -2 ? "bear" : "mixed",
      newHigh: n > 1 && newHigh,
      newLow: n > 1 && newLow,
    });
  }
  return out;
}

/** Latest read of a stock whose candle starts at or before `time`, on the same IST day. */
function readAt(reads: readonly StockRead[], time: number): StockRead | null {
  let lo = 0;
  let hi = reads.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (reads[mid]!.time <= time) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const read = reads[found]!;
  return istClock(read.time).day === istClock(time).day ? read : null;
}

export function verdictOf(rows: readonly { bias: Bias; weight: number; label: string }[]): Verdict {
  const bull = rows.filter((row) => row.bias === "bull");
  const bear = rows.filter((row) => row.bias === "bear");
  const total = COMPONENTS.reduce((sum, c) => sum + c.weight, 0);
  const direction = bull.length >= AGREE ? "up" : bear.length >= AGREE ? "down" : null;
  const agree = direction === "up" ? bull : direction === "down" ? bear : [];
  const weightShare = Math.round((100 * agree.reduce((sum, row) => sum + row.weight, 0)) / total);
  const text = direction
    ? `${direction === "up" ? "UP" : "DOWN"} — ${agree.length}/4 heavyweights agree (${weightShare}% of their weight)`
    : `NO CLEAR DIRECTION — ${bull.length} bullish, ${bear.length} bearish, ${rows.length - bull.length - bear.length} mixed`;
  return { direction, bull: bull.length, bear: bear.length, weightShare, all: agree.length === COMPONENTS.length, text };
}

export interface ComponentReader {
  /** rows and verdict from candles that start at or before `time` (that is, closed by time + 5m) */
  at(time: number): { rows: StockRow[]; verdict: Verdict } | null;
  reads: Readonly<Record<string, StockRead[]>>;
}

export function componentReader(bars: ComponentBars): ComponentReader {
  const reads: Record<string, StockRead[]> = {};
  for (const c of COMPONENTS) reads[c.id] = readStock(bars[c.id] ?? []);
  return {
    reads,
    at(time) {
      const rows: StockRow[] = [];
      for (const c of COMPONENTS) {
        const read = readAt(reads[c.id]!, time);
        if (!read) return null;
        rows.push({ ...read, id: c.id, label: c.label, weight: c.weight });
      }
      return { rows, verdict: verdictOf(rows) };
    },
  };
}

function clock(epoch: number): string {
  const minutes = istClock(epoch).minutes;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * Divergence warnings for one day: Nifty prints a new day high (low) on a closed 5-minute candle
 * after 09:30, but at most one heavyweight made a new day high (low) on that candle or the two before.
 */
export function divergences(nifty: readonly LearnBar[], reader: ComponentReader, day: string): string[] {
  const out: string[] = [];
  let hi = -Infinity;
  let lo = Infinity;
  const today = nifty.filter((bar) => istClock(bar.time).day === day);
  for (const bar of today) {
    const after = istClock(bar.time + M5).minutes >= 9 * 60 + 30;
    const upNew = bar.high > hi && Number.isFinite(hi);
    const downNew = bar.low < lo && Number.isFinite(lo);
    hi = Math.max(hi, bar.high);
    lo = Math.min(lo, bar.low);
    if (!after || (!upNew && !downNew)) continue;
    for (const [isHigh, made] of [[true, upNew], [false, downNew]] as const) {
      if (!made) continue;
      let confirmed = 0;
      for (const c of COMPONENTS) {
        const reads = reader.reads[c.id]!;
        const hit = reads.some(
          (read) => read.time <= bar.time && read.time >= bar.time - 2 * M5 && istClock(read.time).day === day && (isHigh ? read.newHigh : read.newLow),
        );
        if (hit) confirmed += 1;
      }
      if (confirmed <= 1) {
        out.push(
          `${clock(bar.time + M5)} Nifty new day ${isHigh ? "high" : "low"}, only ${confirmed}/4 heavyweights confirmed — watch for a fake ${isHigh ? "breakout" : "breakdown"}`,
        );
      }
    }
  }
  return out;
}

export function componentState(nifty: readonly LearnBar[], bars: ComponentBars, now: number): ComponentState | null {
  const last = [...nifty].reverse().find((bar) => bar.time + M5 <= now);
  if (!last) return null;
  const reader = componentReader(bars);
  const at = reader.at(last.time);
  if (!at) return null;
  return { asOf: last.time + M5, rows: at.rows, verdict: at.verdict, warnings: divergences(nifty, reader, istClock(last.time).day) };
}
