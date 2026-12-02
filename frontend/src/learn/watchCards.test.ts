import { describe, expect, it } from "vitest";

import { assistEntryPlan, assistExitPlan, learnChimePlan } from "../paper/sounds";
import type { SignalsSummary } from "./signalLog";
import type { WatchSignal } from "./signals";
import { istEpoch } from "./time";
import { cardOutcome, CARD_HEADER, HIDE_AFTER_S, liveWinRate, unionSignals, watchCards } from "./watchCards";

const T = istEpoch(2026, 12, 3, 10, 25);
const NOW = T + 5 * 60;

function sig(over: Partial<WatchSignal> = {}): WatchSignal {
  return {
    id: `${over.setup ?? "FVG"}-NIFTY50-${T}`, symbol: "NIFTY50", setup: "FVG", side: "buy", time: T, entry: 25880, sl: 25866,
    tp: 25908, risk: 14, tpNote: "", why: "Bullish FVG retest after the OR low sweep", status: "open", exitTime: null, exit: null,
    r: null, liveR: null, slot: "opening", trend15: "with", level: "OR", expiry: false, costR: 0.1, star: false, ...over,
  };
}

describe("watch-only cards", () => {
  it("merges signals with the same symbol, time and entry into one card", () => {
    const cards = watchCards([sig({ setup: "UNI" }), sig({ setup: "FVG" }), sig({ setup: "OTE" })], NOW);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.title).toBe("FVG + OTE + UNI buy");
    expect(cards[0]!.legs).toHaveLength(3);
  });

  it("keeps a different entry, symbol or side apart and drops other days", () => {
    const cards = watchCards([
      sig(),
      sig({ id: "b", entry: 25890 }),
      sig({ id: "c", symbol: "SENSEX" }),
      sig({ id: "d", time: T - 86_400 }),
    ], NOW);
    expect(cards.map((c) => `${c.symbol} ${c.entry}`).sort()).toEqual(["NIFTY50 25880", "NIFTY50 25890", "SENSEX 25880"]);
  });

  it("says how the signal ended and hides 10 minutes after it resolved", () => {
    const tpAt = NOW + 60;
    const tp = watchCards([sig({ status: "TP", r: 2, exitTime: tpAt })], tpAt + 60);
    expect(cardOutcome(tp[0]!)).toBe("TP ✓ +2.0R");
    expect(cardOutcome(watchCards([sig({ status: "SL", r: -1, exitTime: tpAt })], tpAt)[0]!)).toBe("SL ✗ −1R");
    expect(cardOutcome(watchCards([sig({ status: "expired", r: 0.3, exitTime: tpAt })], tpAt)[0]!)).toBe("expired");
    expect(watchCards([sig({ status: "TP", r: 2, exitTime: tpAt })], tpAt + HIDE_AFTER_S - 1)).toHaveLength(1);
    expect(watchCards([sig({ status: "TP", r: 2, exitTime: tpAt })], tpAt + HIDE_AFTER_S)).toHaveLength(0);
    expect(watchCards([sig()], NOW + 3 * 3600)).toHaveLength(1); // open cards stay
  });

  it("stays until every merged setup has resolved, then lists mixed results per setup", () => {
    const open = watchCards([sig({ status: "TP", r: 2, exitTime: NOW }), sig({ setup: "OTE" })], NOW + 3600);
    expect(open[0]!.resolvedAt).toBeNull();
    const done = watchCards([sig({ status: "TP", r: 2, exitTime: NOW }), sig({ setup: "OTE", status: "SL", r: -1, exitTime: NOW + 60 })], NOW + 120);
    expect(done[0]!.resolvedAt).toBe(NOW + 60);
    expect(cardOutcome(done[0]!)).toBe("FVG TP ✓ +2.0R · OTE SL ✗ −1R");
  });

  it("lets a resolved copy win over a stale open one", () => {
    const merged = unionSignals([[sig()], [sig({ status: "SL", exitTime: NOW })], [sig()]]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.status).toBe("SL");
  });

  it("shows each setup's live win rate from summary.json", () => {
    const summary = {
      live: { since: "2026-11-01", bySymbol: { NIFTY50: { UNI: { signals: 3, tp: 0, sl: 3, expired: 0, winRate: 0, totalR: -3, avgR: -1 } } } },
      history: null,
    } as unknown as SignalsSummary;
    expect(liveWinRate(summary, "NIFTY50", "UNI")).toBe("UNI live: 0/3");
    expect(liveWinRate(summary, "NIFTY50", "OTE")).toBe("OTE live: —");
    expect(liveWinRate(null, "SENSEX", "CRT75")).toBe("CRT 75m live: —");
  });

  it("has a header that says it is not a trade", () => {
    expect(CARD_HEADER).toBe("LEARN · watch only · not a trade");
  });
});

describe("Learn chime", () => {
  it("is soft sine tones, quieter than and different from the real-assist beeps", () => {
    const chime = learnChimePlan();
    expect(chime.every((t) => t.type === "sine")).toBe(true);
    expect(Math.max(...chime.map((t) => t.gain))).toBeLessThan(0.5);
    for (const assist of [assistEntryPlan(), assistExitPlan()]) {
      expect(assist.every((t) => t.type === "square")).toBe(true);
      expect(JSON.stringify(assist)).not.toBe(JSON.stringify(chime));
    }
  });
});
