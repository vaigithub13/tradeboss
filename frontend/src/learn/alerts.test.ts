import { describe, expect, it } from "vitest";

import { alertText, freshSignals, FRESH } from "./alerts";
import type { WatchSignal } from "./signals";

const base = { symbol: "NIFTY50", setup: "CMP", side: "buy", entry: 25880, sl: 25866, tp: 25908, risk: 14, status: "open" } as WatchSignal;

describe("learn alerts", () => {
  it("rings once for a fresh open signal", () => {
    const s = { ...base, id: "a", time: 1000 };
    expect(freshSignals([s], new Set(), 1000 + 60, false)).toEqual([s]);
    expect(freshSignals([s], new Set(["a"]), 1000 + 60, false)).toEqual([]);
  });

  it("stays quiet for old, finished or replayed signals", () => {
    const s = { ...base, id: "a", time: 1000 };
    expect(freshSignals([s], new Set(), 1000 + FRESH, false)).toEqual([]);
    expect(freshSignals([{ ...s, status: "TP" }], new Set(), 1060, false)).toEqual([]);
    expect(freshSignals([s], new Set(), 1060, true)).toEqual([]);
  });

  it("says side, setup, entry, stop and target", () => {
    const text = alertText({ ...base, id: "a", time: 1000 });
    expect(text).toContain("BUY NIFTY");
    expect(text).toContain("Heavyweights");
    expect(text).toContain("SL 25866 (14 pts)");
  });
});
