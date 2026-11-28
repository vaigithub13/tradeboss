/**
 * TradingView-style Long / Short position tool for watch-only signals.
 *
 * Open signal: full box (green entry→target, red entry→stop) with "Target" / "Stop" labels
 * outside the box and a two-line P&L box in the middle.
 * Finished signal: folds to an entry dot, a dotted path and a ✓ / ✗ / ⏱ icon at the exit;
 * selecting it (click) opens the full box again.
 *
 * Pure layout helpers live here so they can be tested without a canvas.
 */
import type { WatchSignal } from "./signals";

export const TV_GREEN = "#089981";
export const TV_RED = "#f23645";
export const TV_GREY = "#787b86";

export interface PositionText {
  target: string;
  stop: string;
  line1: string;
  line2: string;
  /** Background of the middle P&L box. */
  tone: string;
  rr: number;
}

const pts = (v: number) => v.toFixed(2);
const pct = (d: number, ref: number) => (ref > 0 ? ((100 * d) / ref).toFixed(3) : "0.000");
const r2 = (r: number) => `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R`;

/** Signed move of the trade in index points (positive = in profit). */
export function pnlPoints(side: "buy" | "sell", entry: number, price: number): number {
  return side === "buy" ? price - entry : entry - price;
}

export function positionText(signal: WatchSignal, last: number): PositionText {
  const dT = Math.abs(signal.tp - signal.entry);
  const dS = Math.abs(signal.entry - signal.sl);
  const rr = dS > 0 ? dT / dS : 0;
  const target = `Target: ${pts(signal.tp)} (${pct(dT, signal.entry)}%) ${pts(dT)} pts`;
  const stop = `Stop: ${pts(signal.sl)} (${pct(dS, signal.entry)}%) ${pts(dS)} pts`;
  let line1: string;
  let tone: string;
  if (signal.status === "open") {
    const p = pnlPoints(signal.side, signal.entry, last);
    const r = dS > 0 ? p / dS : 0;
    line1 = `Open P&L: ${p >= 0 ? "+" : "−"}${pts(Math.abs(p))} pts (${r2(r)})`;
    tone = p >= 0 ? TV_GREEN : TV_RED;
  } else if (signal.status === "TP") {
    line1 = `Closed ✓ TP ${r2(signal.r ?? rr)}`;
    tone = TV_GREEN;
  } else if (signal.status === "SL") {
    line1 = "Closed ✗ SL −1.00R";
    tone = TV_RED;
  } else {
    line1 = `Closed ⏱ expired ${r2(signal.r ?? 0)}`;
    tone = TV_GREY;
  }
  const line2 = `${signal.side === "buy" ? "Long" : "Short"} ${signal.setup} · Risk/reward ratio: ${rr.toFixed(1)}`;
  return { target, stop, line1, line2, tone, rr };
}

/** Full box while open, or when the user selected a finished one. */
export function showFullBox(signal: WatchSignal, selected: string | null): boolean {
  return signal.status === "open" || selected === signal.id;
}

export function exitIcon(status: WatchSignal["status"]): { glyph: string; color: string } {
  if (status === "TP") return { glyph: "✓", color: TV_GREEN };
  if (status === "SL") return { glyph: "✗", color: TV_RED };
  return { glyph: "⏱", color: TV_GREY };
}

/** Where the labels go: target label on the outside of the green box, stop label outside the red box. */
export function labelYs(side: "buy" | "sell", yEntry: number, yTp: number, ySl: number, gap = 14): { target: number; stop: number; mid: number } {
  const top = Math.min(yTp, ySl);
  const bottom = Math.max(yTp, ySl);
  const buy = side === "buy";
  return {
    target: buy ? top - gap : bottom + gap,
    stop: buy ? bottom + gap : top - gap,
    mid: (yEntry + yTp) / 2,
  };
}
