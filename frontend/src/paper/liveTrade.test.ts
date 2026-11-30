import { describe, expect, it } from "vitest";

import type { AssistRecord } from "./assist";
import {
  bannerParts,
  bannerText,
  liveTitle,
  lockDue,
  lockStop,
  nextTrail,
  paperBoxLevels,
  peakSince,
  progressToTarget,
  realBoxLevels,
  realOpenTrades,
  realSpotMarks,
  rMultiple,
  slAlert,
  slState,
} from "./liveTrade";

const ENTRY = 269.1;

function rec(over: Partial<AssistRecord> = {}): AssistRecord {
  return {
    key: "5:2026-12-01:1796110200", kind: "taken", slot: "5", day: "2026-12-01", fill_time: 1_796_110_200,
    entry_time: 1_796_110_220, contract: "NIFTY 25700 CE 01 DEC 26", option_side: "CE", fill_price: ENTRY,
    stop: 242.2, trailing: true, units: 65, exit_time: null, ...over,
  };
}

describe("box levels", () => {
  it("puts 1R at 10% of the entry premium, with 2R, 3R and the +1R lock mark", () => {
    const box = realBoxLevels(ENTRY, 242.2, 65);
    const at = Object.fromEntries(box.levels.map((l) => [l.role, l]));
    expect(box.r).toBe(26.91);
    expect(at.r1!.price).toBe(296.01);
    expect(at.r2!.price).toBe(322.92);
    expect(at.r3!.price).toBe(349.83);
    expect(at.lock!.price).toBe(322.92);
    expect(at.lock!.label).toBe("Lock +1R at 2R");
    expect(at.entry!.price).toBe(269.1);
    expect(at.stop!.price).toBe(242.2);
    expect(at.r1!.rupees).toBe(1749.15);
    expect(at.stop!.rupees).toBe(-1748.5);
    expect(box.top).toBe(349.83);
  });

  it("moves the SL line with the trailing stop", () => {
    const box = realBoxLevels(200, 220, 75);
    expect(box.levels.find((l) => l.role === "stop")!.price).toBe(220);
    expect(box.levels.find((l) => l.role === "stop")!.rupees).toBe(1500);
    expect(box.levels.find((l) => l.role === "r1")!.price).toBe(220);
  });

  it("gives paper slot 4 an SL at −20% and a TP at +40%, and progress to the TP", () => {
    const box = paperBoxLevels(200, 75);
    expect(box.stop).toBe(160);
    expect(box.target).toBe(280);
    expect(box.levels.map((l) => l.role)).toEqual(["target", "entry", "stop"]);
    expect(progressToTarget(240, 200, 280)).toBe(50);
    expect(progressToTarget(180, 200, 280)).toBe(-25);
  });
});

describe("SL alerts", () => {
  it("is near within 20% of R above the SL and crossed at or under it", () => {
    // R = 26.91, 20% of R = 5.382
    expect(slState(260, 242.2, ENTRY)).toBe("ok");
    expect(slState(247.5, 242.2, ENTRY)).toBe("near");
    expect(slState(242.2, 242.2, ENTRY)).toBe("crossed");
    expect(slState(240, 242.2, ENTRY)).toBe("crossed");
  });

  it("alerts once per worsening step and re-arms after recovering", () => {
    expect(slAlert(undefined, "ok")).toBeNull();
    expect(slAlert("ok", "near")).toBe("near");
    expect(slAlert("near", "near")).toBeNull();
    expect(slAlert("near", "crossed")).toBe("crossed");
    expect(slAlert("crossed", "crossed")).toBeNull();
    expect(slAlert("crossed", "ok")).toBeNull();
    expect(slAlert("ok", "crossed")).toBe("crossed");
    expect(slAlert(undefined, "crossed")).toBe("crossed"); // a reload while under the SL still asks
  });
});

describe("+1R lock", () => {
  it("is due at +2R on the peak while the stop is under +1R", () => {
    expect(lockStop(200)).toBe(220);
    expect(lockDue(true, 200, 239.9, 200)).toBe(false);
    expect(lockDue(true, 200, 240, 200)).toBe(true);
    expect(lockDue(true, 200, 260, 220)).toBe(false);
    expect(lockDue(false, 200, 260, 200)).toBe(false);
  });

  it("tells where the slot 5 trail moves next", () => {
    expect(nextTrail(200, 200)).toEqual({ at: 230, stop: 200 });
    expect(nextTrail(200, 240)).toEqual({ at: 260, stop: 220 });
  });

  it("takes the peak from bars after the entry minute, the LTP and a remembered peak", () => {
    const bars = [
      { time: 1_796_110_140, open: 1, high: 999, low: 1, close: 1 },
      { time: 1_796_110_200, open: 1, high: 280, low: 1, close: 1 },
    ];
    expect(peakSince(bars, 1_796_110_220, 275, null)).toBe(280);
    expect(peakSince(bars, 1_796_110_220, 290, null)).toBe(290);
    expect(peakSince([], 1_796_110_220, null, 300)).toBe(300);
  });
});

describe("banner and title", () => {
  it("reads like the spec line", () => {
    const parts = bannerParts(rec(), 281.4, 1_796_110_220 + 23 * 60);
    expect(bannerText(parts)).toBe(
      "● LIVE TRADE · NIFTY 25700 CE 01 DEC 26 · Entry 269.10 · SL 242.20 · LTP 281.40 · +₹800 (+0.46R) · 00:23 open",
    );
    expect(liveTitle(rMultiple(281.4, ENTRY))).toBe("● LIVE +0.46R · TradeBoss");
    expect(liveTitle(-0.5)).toBe("● LIVE −0.50R · TradeBoss");
  });

  it("covers real slots 5 and 7 only, never paper slot 4", () => {
    const rows = [rec(), rec({ key: "7:x", slot: "7" }), rec({ key: "4:x", slot: "4" }), rec({ key: "5:c", exit_time: 1 })];
    expect(realOpenTrades(rows).map((r) => r.slot)).toEqual(["5", "7"]);
  });

  it("marks the entry, and the exit once closed, on the matching spot chart", () => {
    const closed = rec({ exit_time: 1_796_111_000, exit_price: 300 });
    expect(realSpotMarks([closed], "NIFTY").map((m) => [m.kind, m.text])).toEqual([
      ["entry", "REAL 5 in 269.10"],
      ["exit", "REAL 5 out 300.00"],
    ]);
    expect(realSpotMarks([closed], "SENSEX")).toEqual([]);
  });
});
