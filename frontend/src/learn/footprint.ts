/** Estimated futures footprint for Learn (read-only). Data: GET /api/learn/footprint. */

import type { WatchSignal } from "./signals";

export interface FpRow {
  p: number;
  /** sold at the bid (seller aggressive) */
  s: number;
  /** bought at the ask (buyer aggressive) */
  b: number;
  imb: "buy" | "sell" | null;
}

export interface FpBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  vol: number;
  buy: number;
  sell: number;
  delta: number;
  cvd: number;
  poc: number | null;
  stacked: "buy" | "sell" | null;
  rows: FpRow[];
}

export interface FpResponse {
  symbol: string;
  day: string;
  tf: number;
  row: number;
  key?: string;
  future?: string;
  lot?: number;
  bars: FpBar[];
  note?: string | null;
}

export type DeltaTag = "yes" | "no" | "";

export const FP_SYMBOLS = ["NIFTY50", "BANKNIFTY"] as const;
export const ROW_SIZES = [1, 2, 5, 10] as const;
const LOT: Record<string, number> = { NIFTY50: 65, BANKNIFTY: 30 };

export function hasFootprint(symbol: string): boolean {
  return (FP_SYMBOLS as readonly string[]).includes(symbol);
}

/** Footprint timeframe in minutes for the chart timeframe (hour and day charts fall back to 15m). */
export function fpMinutes(timeframe: string): number {
  if (timeframe === "1m") return 1;
  if (timeframe === "3m") return 3;
  if (timeframe === "5m") return 5;
  return 15;
}

export function defaultRow(minutes: number, symbol = "NIFTY50"): number {
  const base = minutes <= 1 ? 1 : minutes <= 5 ? 2 : 5;
  return symbol === "BANKNIFTY" ? base * 2 : base;
}

export function lotOf(symbol: string, given?: number): number {
  return given && given > 0 ? given : (LOT[symbol] ?? 1);
}

/** Quantity shown in lots; large numbers shortened (1.2k). */
export function lots(qty: number, lot: number): string {
  const n = qty / lot;
  const abs = Math.abs(n);
  if (abs >= 10_000) return `${Math.round(n / 1000)}k`;
  if (abs >= 1000) return `${Math.round(n / 100) / 10}k`;
  return `${Math.round(n)}`;
}

/** Only bars that have closed by `cursor` (replay never sees the future). Live: everything. */
export function closedBars(bars: readonly FpBar[], minutes: number, cursor: number | null): FpBar[] {
  if (cursor == null) return [...bars];
  return bars.filter((bar) => bar.t + minutes * 60 <= cursor);
}

/** Same rule as the backend review: the signal candle's delta must point the trade's way with at
 * least `share` of the candle's volume. '' when that candle is not in the footprint. */
export function deltaCheck(bars: readonly FpBar[], closeAt: number, side: "buy" | "sell", minutes = 5, share = 0.1): DeltaTag {
  const bar = bars.find((item) => item.t === closeAt - minutes * 60);
  if (!bar || !bar.vol) return "";
  const want = side === "buy" ? 1 : -1;
  return bar.delta * want > 0 && Math.abs(bar.delta) >= share * bar.vol ? "yes" : "no";
}

export function deltaLabel(tag: DeltaTag): string {
  if (tag === "yes") return "Δ✓ order flow agrees";
  if (tag === "no") return "Δ✗ order flow disagrees";
  return "Δ? no footprint";
}

export function deltaShort(tag: DeltaTag): string {
  return tag === "yes" ? "Δ✓" : tag === "no" ? "Δ✗" : "Δ?";
}

/** Δ tag per signal id for the signals of one day, from that day's 5-minute footprint. */
export function deltaTags(bars: readonly FpBar[], signals: readonly Pick<WatchSignal, "id" | "time" | "side">[]): Record<string, DeltaTag> {
  const out: Record<string, DeltaTag> = {};
  for (const signal of signals) {
    const tag = deltaCheck(bars, signal.time, signal.side, 5);
    if (tag) out[signal.id] = tag;
  }
  return out;
}

/** Column that holds a 5-minute signal (its candle start) on a footprint of `minutes`. */
export function signalColumn(bars: readonly FpBar[], signal: Pick<WatchSignal, "time">, minutes: number): number {
  const start = signal.time - 300;
  return bars.findIndex((bar) => start >= bar.t && start < bar.t + minutes * 60);
}

/** Price span of the shown bars, in whole rows. */
export function priceSpan(bars: readonly FpBar[], row: number): { top: number; bottom: number; rows: number } | null {
  if (bars.length === 0) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (const bar of bars) {
    for (const cell of bar.rows) {
      hi = Math.max(hi, cell.p);
      lo = Math.min(lo, cell.p);
    }
    if (bar.rows.length === 0) {
      hi = Math.max(hi, Math.floor(bar.h / row) * row);
      lo = Math.min(lo, Math.floor(bar.l / row) * row);
    }
  }
  const rows = Math.round((hi - lo) / row) + 1;
  return { top: hi, bottom: lo, rows };
}

/** Background of a cell: green when buyers won the row, red when sellers did; stronger = more volume. */
export function cellTone(cell: FpRow, max: number): string {
  const total = cell.s + cell.b;
  if (!total || !max) return "transparent";
  const alpha = Math.min(0.55, 0.08 + 0.5 * (total / max));
  const rgb = cell.b >= cell.s ? "8,153,129" : "242,54,69";
  return `rgba(${rgb},${alpha.toFixed(2)})`;
}

export async function fetchFootprint(symbol: string, day: string, minutes: number, row: number): Promise<FpResponse> {
  const query = new URLSearchParams({ symbol, day, tf: String(minutes), row: String(row) });
  const res = await fetch(`/api/learn/footprint?${query.toString()}`);
  if (!res.ok) throw new Error(`footprint ${res.status}`);
  return (await res.json()) as FpResponse;
}
