/** Learn signal alerts (watch only): which new signals should ring. Sound and banner live in LearnTab. */

import { setupLabel, type WatchSignal } from "./signals";
import { learnAxisTime } from "./time";

/** A signal rings only while it is fresh: closed within this many seconds. */
export const FRESH = 15 * 60;

/** Open signals not alerted before that closed within FRESH of `now`. Replay never rings. */
export function freshSignals(signals: readonly WatchSignal[], seen: ReadonlySet<string>, now: number, replay: boolean): WatchSignal[] {
  if (replay) return [];
  return signals.filter((s) => s.status === "open" && !seen.has(s.id) && now - s.time >= 0 && now - s.time < FRESH);
}

export function alertText(s: WatchSignal): string {
  const name = s.symbol === "NIFTY50" ? "NIFTY" : s.symbol;
  return `${s.side === "buy" ? "🟢 BUY" : "🔴 SELL"} ${name} · ${setupLabel(s.setup)} · entry ${s.entry} · SL ${s.sl} (${s.risk} pts) · TP ${s.tp} · ${learnAxisTime(s.time)} IST`;
}

export function titleText(s: WatchSignal): string {
  return `${s.side === "buy" ? "🟢 BUY" : "🔴 SELL"} ${s.entry}`;
}
