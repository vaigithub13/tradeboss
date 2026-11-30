/**
 * Live-trade visibility for the real assist. Pure maths and text; no order is built here.
 * REAL = an open assist record (the user said "I took it"). PAPER = the paper engine's open position, read only.
 */

import type { AssistRecord } from "./assist";

/** Real slots whose open trade shows the LIVE TRADE banner, sounds and SL alerts. Paper slot 4 never does. */
export const REAL_BANNER_SLOTS = ["5", "7"] as const;
/** The real slot that gets the long-position box. */
export const REAL_BOX_SLOT = "5";
/** The paper slot that gets the (read-only) box. */
export const PAPER_BOX_SLOT = "4";
/** 1R is 10% of the entry premium (the slot 5 initial stop). */
export const R_FRAC = 0.1;
/** "Near the SL": within 20% of R above it. */
export const NEAR_SL_R = 0.2;
/** Slot 4 paper bracket: SL −20%, TP +40% of the entry premium. */
export const PAPER_STOP_FRAC = 0.2;
export const PAPER_TARGET_FRAC = 0.4;
/** Slot 5 trail (backend app/paper/assist_book.py user_trail_stop): +15% of the fill raises the stop by 10%. */
export const TRAIL_EVERY = 0.15;
export const TRAIL_BY = 0.1;
/** The journal tag of the assist-side +1R lock move (backend log_trail `kind`). */
export const LOCK_KIND = "lock_1r";

export interface PremiumBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function isRealBannerSlot(slot: string | undefined): boolean {
  return slot != null && (REAL_BANNER_SLOTS as readonly string[]).includes(slot);
}

/** Open real trades that drive the banner (slots 5 and 7), oldest first. */
export function realOpenTrades(open: readonly AssistRecord[] | null | undefined): AssistRecord[] {
  return (open ?? [])
    .filter((rec) => rec.kind === "taken" && rec.exit_time == null && isRealBannerSlot(rec.slot) && (rec.fill_price ?? 0) > 0)
    .sort((a, b) => (a.entry_time ?? a.fill_time) - (b.entry_time ?? b.fill_time));
}

export function unitsOf(rec: Pick<AssistRecord, "fill_price"> & { units?: number; lots?: number; lot_size?: number }): number {
  if (rec.units != null && rec.units > 0) return rec.units;
  if (rec.lots != null && rec.lot_size != null) return rec.lots * rec.lot_size;
  return 0;
}

export function rValue(entry: number): number {
  return entry * R_FRAC;
}

export function rMultiple(price: number, entry: number): number {
  const r = rValue(entry);
  return r > 0 ? (price - entry) / r : 0;
}

export function pnlRupees(price: number, entry: number, units: number): number {
  return round2((price - entry) * units);
}

export interface BoxLevel {
  role: "entry" | "stop" | "r1" | "r2" | "r3" | "lock" | "target";
  label: string;
  price: number;
  /** ₹ for the position size at this level (0 at the entry) */
  rupees: number;
}

export interface RealBox {
  entry: number;
  r: number;
  stop: number;
  top: number;
  levels: BoxLevel[];
}

/**
 * REAL · Slot 5: Entry, the current (trailing) SL, 1R/2R/3R above the entry, and the "Lock +1R at 2R" mark.
 * Red runs entry → SL, green entry → +3R.
 */
export function realBoxLevels(entry: number, stop: number, units: number): RealBox {
  const r = rValue(entry);
  const at = (mult: number): number => round2(entry + mult * r);
  const level = (role: BoxLevel["role"], label: string, price: number): BoxLevel => ({
    role, label, price, rupees: pnlRupees(price, entry, units),
  });
  return {
    entry,
    r: round2(r),
    stop,
    top: at(3),
    levels: [
      level("r3", "3R", at(3)),
      level("lock", "Lock +1R at 2R", at(2)),
      level("r2", "2R", at(2)),
      level("r1", "1R", at(1)),
      level("entry", "Entry", round2(entry)),
      level("stop", "SL", round2(stop)),
    ],
  };
}

export interface PaperBox {
  entry: number;
  stop: number;
  target: number;
  levels: BoxLevel[];
}

/** PAPER · Slot 4: SL = entry × 0.80, TP = entry × 1.40. */
export function paperBoxLevels(entry: number, units: number): PaperBox {
  const stop = round2(entry * (1 - PAPER_STOP_FRAC));
  const target = round2(entry * (1 + PAPER_TARGET_FRAC));
  return {
    entry,
    stop,
    target,
    levels: [
      { role: "target", label: "TP +40%", price: target, rupees: pnlRupees(target, entry, units) },
      { role: "entry", label: "Entry", price: round2(entry), rupees: 0 },
      { role: "stop", label: "SL −20%", price: stop, rupees: pnlRupees(stop, entry, units) },
    ],
  };
}

/** Share of the way from the entry to the TP, in percent (negative below the entry). */
export function progressToTarget(price: number, entry: number, target: number): number {
  const span = target - entry;
  return span > 0 ? ((price - entry) / span) * 100 : 0;
}

export type SlState = "ok" | "near" | "crossed";

/** crossed: LTP at or under the SL. near: within 20% of R above it. */
export function slState(ltp: number, stop: number, entry: number): SlState {
  if (ltp <= stop + 1e-9) return "crossed";
  if (ltp - stop <= NEAR_SL_R * rValue(entry) + 1e-9) return "near";
  return "ok";
}

/** The alert to raise on this update: only when the state gets worse (a reload counts as coming from "ok"). */
export function slAlert(prev: SlState | undefined, next: SlState): "near" | "crossed" | null {
  const rank = { ok: 0, near: 1, crossed: 2 } as const;
  const before = rank[prev ?? "ok"];
  if (rank[next] <= before) return null;
  return next === "ok" ? null : next;
}

/** +2R reached on the peak and the stop still under +1R: ask to lock +1R. */
export function lockDue(enabled: boolean, entry: number, peak: number, stop: number): boolean {
  if (!enabled || !(entry > 0)) return false;
  const r = rValue(entry);
  return peak >= entry + 2 * r - 1e-9 && stop < entry + r - 1e-9;
}

export function lockStop(entry: number): number {
  return round2(entry + rValue(entry));
}

/** Where the slot-5 trail moves the stop next: at premium `at` the SL goes to `stop`. */
export function nextTrail(entry: number, peak: number): { at: number; stop: number } {
  const steps = peak > entry ? Math.floor((peak - entry) / (entry * TRAIL_EVERY) + 1e-9) : 0;
  return {
    at: round2(entry * (1 + TRAIL_EVERY * (steps + 1))),
    stop: round2(entry * (1 - R_FRAC + TRAIL_BY * (steps + 1))),
  };
}

/** The best premium since the entry: highs of 1m bars from the entry minute, the LTP, and a remembered peak. */
export function peakSince(bars: readonly PremiumBar[], entryTime: number, ltp: number | null, remembered?: number | null): number | null {
  const from = Math.floor(entryTime / 60) * 60;
  let best: number | null = remembered ?? null;
  for (const bar of bars) {
    if (bar.time >= from && (best == null || bar.high > best)) best = bar.high;
  }
  if (ltp != null && (best == null || ltp > best)) best = ltp;
  return best;
}

export function signed(n: number, digits = 2): string {
  return `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(digits)}`;
}

export function signedRupees(n: number): string {
  return `${n >= 0 ? "+" : "−"}₹${Math.abs(Math.round(n)).toLocaleString("en-IN")}`;
}

/** hh:mm since the entry. */
export function openFor(entryTime: number, nowS: number): string {
  const mins = Math.max(0, Math.floor((nowS - entryTime) / 60));
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}

export function liveTitle(r: number | null): string {
  return r == null ? "● LIVE · TradeBoss" : `● LIVE ${signed(r)}R · TradeBoss`;
}

export interface BannerParts {
  contract: string;
  entry: number;
  stop: number;
  ltp: number | null;
  pnl: number | null;
  r: number | null;
  open: string;
}

export function bannerParts(rec: AssistRecord & { units?: number }, ltp: number | null, nowS: number): BannerParts {
  const entry = rec.fill_price ?? 0;
  const units = unitsOf(rec);
  return {
    contract: rec.contract ?? "",
    entry,
    stop: rec.stop ?? round2(entry * (1 - R_FRAC)),
    ltp,
    pnl: ltp == null ? null : pnlRupees(ltp, entry, units),
    r: ltp == null ? null : rMultiple(ltp, entry),
    open: openFor(rec.entry_time ?? rec.fill_time, nowS),
  };
}

export function bannerText(p: BannerParts): string {
  const live = p.ltp == null || p.pnl == null || p.r == null
    ? "LTP —"
    : `LTP ${p.ltp.toFixed(2)} · ${signedRupees(p.pnl)} (${signed(p.r)}R)`;
  return `● LIVE TRADE · ${p.contract} · Entry ${p.entry.toFixed(2)} · SL ${p.stop.toFixed(2)} · ${live} · ${p.open} open`;
}

const PEAK_KEY = "tradeboss-live-peaks";

/** Peaks are a per-browser convenience; the bars refill them after a reload anyway. */
export function loadPeaks(): Record<string, number> {
  try {
    const raw = localStorage.getItem(PEAK_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function savePeaks(peaks: Record<string, number>): void {
  try {
    localStorage.setItem(PEAK_KEY, JSON.stringify(peaks));
  } catch {
    /* the bars still give the peak */
  }
}

export interface SpotMark {
  time: number;
  kind: "entry" | "exit";
  long: boolean;
  text: string;
}

function marketOf(rec: Pick<AssistRecord, "slot" | "contract"> & { market?: string }): string {
  if (rec.market) return rec.market.toUpperCase();
  if (rec.contract?.startsWith("SENSEX")) return "SENSEX";
  return rec.slot === "7" ? "SENSEX" : "NIFTY";
}

/** Entry (and, once "Closed at" is logged, exit) marks of real trades for one index's spot chart. */
export function realSpotMarks(trades: readonly AssistRecord[], market: "NIFTY" | "SENSEX"): SpotMark[] {
  const out: SpotMark[] = [];
  for (const rec of trades) {
    if (rec.kind !== "taken" || marketOf(rec) !== market) continue;
    const long = rec.option_side !== "PE";
    const entryTime = rec.entry_time ?? rec.fill_time;
    out.push({ time: entryTime, kind: "entry", long, text: `REAL ${rec.slot} in ${(rec.fill_price ?? 0).toFixed(2)}` });
    if (rec.exit_time != null) {
      out.push({ time: rec.exit_time, kind: "exit", long, text: `REAL ${rec.slot} out ${(rec.exit_price ?? 0).toFixed(2)}` });
    }
  }
  return out;
}
