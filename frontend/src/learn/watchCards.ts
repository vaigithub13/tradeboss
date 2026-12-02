/**
 * Learn watch-only cards for the Chart and Learn tabs. Pure grouping and text.
 * A card is never a trade: no take button, no real-assist entry, no SL alerts, no tab title.
 */

import type { SignalsSummary } from "./signalLog";
import { setupLabel, type SignalSide, type SignalStatus, type WatchSignal } from "./signals";
import { istClock, learnAxisTime } from "./time";

/** Symbols the Chart-tab watcher reads. */
export const WATCH_SYMBOLS = ["NIFTY50", "SENSEX"] as const;
/** A resolved card stays this long after it resolved, then hides (the Signals tab keeps the history). */
export const HIDE_AFTER_S = 10 * 60;
export const CARD_HEADER = "LEARN · watch only · not a trade";

export interface CardLeg {
  id: string;
  setup: string;
  sl: number;
  tp: number;
  risk: number;
  status: SignalStatus;
  r: number | null;
  exitTime: number | null;
  why: string;
}

export interface WatchCard {
  key: string;
  symbol: string;
  side: SignalSide;
  time: number;
  entry: number;
  legs: CardLeg[];
  /** "FVG + OTE + UNI buy" */
  title: string;
  /** null while any leg is open; then the time the last leg resolved */
  resolvedAt: number | null;
}

export function symbolName(symbol: string): string {
  return symbol === "NIFTY50" ? "NIFTY" : symbol;
}

function cardKey(s: Pick<WatchSignal, "symbol" | "time" | "entry" | "side">): string {
  return `${s.symbol}|${s.time}|${s.entry}|${s.side}`;
}

/** Union of several signal lists by id. A resolved copy beats an open one (a stale source never reopens a card). */
export function unionSignals(lists: readonly (readonly WatchSignal[])[]): WatchSignal[] {
  const byId = new Map<string, WatchSignal>();
  for (const list of lists) {
    for (const signal of list) {
      const have = byId.get(signal.id);
      if (!have || (have.status === "open" && signal.status !== "open")) byId.set(signal.id, signal);
    }
  }
  return [...byId.values()];
}

/**
 * Today's signals as cards: one card per symbol + time + entry (+ side), setups joined in the title.
 * Open cards always show; a resolved card shows for HIDE_AFTER_S after its last leg resolved.
 * `seenResolved` gives a fallback resolve time for legs without an exit time.
 */
export function watchCards(
  signals: readonly WatchSignal[],
  nowS: number,
  seenResolved: Readonly<Record<string, number>> = {},
  dismissed: ReadonlySet<string> = new Set(),
): WatchCard[] {
  const today = istClock(nowS).day;
  const groups = new Map<string, WatchSignal[]>();
  for (const signal of signals) {
    if (istClock(signal.time).day !== today) continue;
    const key = cardKey(signal);
    groups.set(key, [...(groups.get(key) ?? []), signal]);
  }
  const cards: WatchCard[] = [];
  for (const [key, group] of groups) {
    if (dismissed.has(key)) continue;
    const sorted = [...group].sort((a, b) => a.setup.localeCompare(b.setup));
    const legs: CardLeg[] = sorted.map((s) => ({
      id: s.id, setup: s.setup, sl: s.sl, tp: s.tp, risk: s.risk, status: s.status, r: s.r,
      exitTime: s.exitTime ?? (s.status === "open" ? null : seenResolved[s.id] ?? nowS), why: s.why,
    }));
    const open = legs.some((leg) => leg.status === "open");
    const resolvedAt = open ? null : Math.max(...legs.map((leg) => leg.exitTime ?? nowS));
    if (resolvedAt != null && nowS - resolvedAt >= HIDE_AFTER_S) continue;
    const first = sorted[0]!;
    cards.push({
      key,
      symbol: first.symbol,
      side: first.side,
      time: first.time,
      entry: first.entry,
      legs,
      title: `${legs.map((leg) => setupLabel(leg.setup)).join(" + ")} ${first.side}`,
      resolvedAt,
    });
  }
  return cards.sort((a, b) => b.time - a.time);
}

function signedR(r: number): string {
  return `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(1)}R`;
}

/** "TP ✓ +2.0R", "SL ✗ −1R", "expired", or "open". */
export function legOutcome(leg: Pick<CardLeg, "status" | "r">): string {
  if (leg.status === "TP") return `TP ✓ ${signedR(leg.r ?? 0)}`;
  if (leg.status === "SL") return "SL ✗ −1R";
  if (leg.status === "expired") return "expired";
  return "open";
}

/** One line for the card's result: shared when every leg ended the same way, else per setup. */
export function cardOutcome(card: WatchCard): string {
  const texts = card.legs.map(legOutcome);
  if (texts.every((t) => t === texts[0])) return texts[0]!;
  return card.legs.map((leg, i) => `${setupLabel(leg.setup)} ${texts[i]}`).join(" · ");
}

/** "UNI live: 0/3" from the saved summary: target hits over all logged live signals of that setup. */
export function liveWinRate(summary: SignalsSummary | null, symbol: string, setup: string): string {
  const stats = (summary?.live.bySymbol[symbol] as Record<string, { tp: number; signals: number } | undefined> | undefined)?.[setup];
  const label = setupLabel(setup);
  return stats ? `${label} live: ${stats.tp}/${stats.signals}` : `${label} live: —`;
}

export function cardTime(card: WatchCard): string {
  return `${learnAxisTime(card.time)} IST`;
}
