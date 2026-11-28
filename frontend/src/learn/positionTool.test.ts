import { describe, expect, it } from "vitest";
import { exitIcon, labelYs, pnlPoints, positionText, showFullBox, TV_GREEN, TV_RED } from "./positionTool";
import type { WatchSignal } from "./signals";

function sig(over: Partial<WatchSignal> = {}): WatchSignal {
  return {
    id: "FVG-1", symbol: "NIFTY50", setup: "FVG", side: "buy", time: 1_000, entry: 24_000, sl: 23_980, tp: 24_040,
    risk: 20, tpNote: "2R", why: "test", status: "open", exitTime: null, exit: null, r: null, liveR: null,
    slot: "opening", trend15: "with", level: "other", expiry: false, costR: 0, star: false, ...over,
  };
}

describe("position tool", () => {
  it("writes TradingView-style target and stop labels in points and %", () => {
    const t = positionText(sig(), 24_010);
    expect(t.target).toBe("Target: 24040.00 (0.167%) 40.00 pts");
    expect(t.stop).toBe("Stop: 23980.00 (0.083%) 20.00 pts");
    expect(t.rr).toBe(2);
    expect(t.line2).toBe("Long FVG · Risk/reward ratio: 2.0");
  });

  it("shows open P&L in points and R, green in profit and red in loss", () => {
    const up = positionText(sig(), 24_010);
    expect(up.line1).toBe("Open P&L: +10.00 pts (+0.50R)");
    expect(up.tone).toBe(TV_GREEN);
    const down = positionText(sig({ side: "sell", sl: 24_020, tp: 23_960 }), 24_010);
    expect(down.line1).toBe("Open P&L: −10.00 pts (−0.50R)");
    expect(down.tone).toBe(TV_RED);
    expect(down.line2.startsWith("Short FVG")).toBe(true);
  });

  it("describes a finished trade", () => {
    expect(positionText(sig({ status: "TP", r: 2 }), 0).line1).toBe("Closed ✓ TP +2.00R");
    expect(positionText(sig({ status: "SL", r: -1 }), 0).line1).toBe("Closed ✗ SL −1.00R");
    expect(positionText(sig({ status: "expired", r: 0.4 }), 0).line1).toBe("Closed ⏱ expired +0.40R");
  });

  it("folds finished trades unless selected", () => {
    expect(showFullBox(sig(), null)).toBe(true);
    expect(showFullBox(sig({ status: "TP" }), null)).toBe(false);
    expect(showFullBox(sig({ status: "TP" }), "FVG-1")).toBe(true);
    expect(exitIcon("TP").glyph).toBe("✓");
    expect(exitIcon("SL").glyph).toBe("✗");
    expect(exitIcon("expired").glyph).toBe("⏱");
  });

  it("puts the target label outside the green box and the stop label outside the red box", () => {
    // long: target above (smaller y), stop below
    const long = labelYs("buy", 100, 60, 120);
    expect(long.target).toBeLessThan(60);
    expect(long.stop).toBeGreaterThan(120);
    // short: target below, stop above
    const short = labelYs("sell", 100, 140, 80);
    expect(short.target).toBeGreaterThan(140);
    expect(short.stop).toBeLessThan(80);
  });

  it("measures P&L in the trade's direction", () => {
    expect(pnlPoints("buy", 100, 105)).toBe(5);
    expect(pnlPoints("sell", 100, 105)).toBe(-5);
  });
});
