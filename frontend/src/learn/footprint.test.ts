import { describe, expect, it } from "vitest";

import {
  cellTone,
  closedBars,
  defaultRow,
  deltaCheck,
  deltaTags,
  fpMinutes,
  hasFootprint,
  lots,
  priceSpan,
  signalColumn,
  type FpBar,
} from "./footprint";

function bar(t: number, delta: number, vol: number, rows: FpBar["rows"] = []): FpBar {
  return { t, o: 100, h: 104, l: 100, c: 103, vol, buy: (vol + delta) / 2, sell: (vol - delta) / 2, delta, cvd: delta, poc: null, stacked: null, rows };
}

describe("footprint helpers", () => {
  it("only Nifty and Bank Nifty have a futures footprint", () => {
    expect(hasFootprint("NIFTY50")).toBe(true);
    expect(hasFootprint("BANKNIFTY")).toBe(true);
    expect(hasFootprint("SENSEX")).toBe(false);
  });

  it("maps chart timeframes and picks a row size", () => {
    expect([fpMinutes("1m"), fpMinutes("5m"), fpMinutes("15m"), fpMinutes("1h")]).toEqual([1, 5, 15, 15]);
    expect(defaultRow(5)).toBe(2);
    expect(defaultRow(15)).toBe(5);
    expect(defaultRow(5, "BANKNIFTY")).toBe(4);
  });

  it("shows quantity in lots", () => {
    expect(lots(650, 65)).toBe("10");
    expect(lots(65 * 1500, 65)).toBe("1.5k");
    expect(lots(-65 * 25_000, 65)).toBe("-25k");
  });

  it("replay keeps only closed bars", () => {
    const bars = [bar(1000, 0, 1), bar(1300, 0, 1)];
    expect(closedBars(bars, 5, 1300).map((b) => b.t)).toEqual([1000]);
    expect(closedBars(bars, 5, null)).toHaveLength(2);
  });

  it("delta check matches the backend rule", () => {
    const bars = [bar(1000, 150, 1000)];
    expect(deltaCheck(bars, 1300, "buy")).toBe("yes");
    expect(deltaCheck(bars, 1300, "sell")).toBe("no");
    expect(deltaCheck([bar(1000, 50, 1000)], 1300, "buy")).toBe("no");
    expect(deltaCheck(bars, 1600, "buy")).toBe("");
  });

  it("tags signals that have a footprint candle", () => {
    const bars = [bar(1000, 150, 1000)];
    expect(deltaTags(bars, [{ id: "a", time: 1300, side: "buy" }, { id: "b", time: 1300, side: "sell" }, { id: "c", time: 5000, side: "buy" }])).toEqual({ a: "yes", b: "no" });
  });

  it("finds the column of a 5m signal on a 15m footprint", () => {
    const bars = [bar(0, 0, 1), bar(900, 0, 1)];
    expect(signalColumn(bars, { time: 1500 }, 15)).toBe(1);
    expect(signalColumn(bars, { time: 300 }, 15)).toBe(0);
    expect(signalColumn(bars, { time: 9000 }, 15)).toBe(-1);
  });

  it("price span counts whole rows", () => {
    const rows = [{ p: 100, s: 1, b: 0, imb: null }, { p: 106, s: 0, b: 2, imb: null }] as FpBar["rows"];
    expect(priceSpan([bar(0, 0, 3, rows)], 2)).toEqual({ top: 106, bottom: 100, rows: 4 });
    expect(priceSpan([], 2)).toBeNull();
  });

  it("colours a cell by the winning side", () => {
    expect(cellTone({ p: 1, s: 1, b: 9, imb: null }, 10)).toContain("8,153,129");
    expect(cellTone({ p: 1, s: 9, b: 1, imb: null }, 10)).toContain("242,54,69");
    expect(cellTone({ p: 1, s: 0, b: 0, imb: null }, 10)).toBe("transparent");
  });
});
