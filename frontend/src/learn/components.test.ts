import { describe, expect, it } from "vitest";

import { componentReader, divergences, readStock, verdictOf, type CompBar } from "./components";
import { cmpSignals, CMP_MAX_RISK } from "./signals";
import type { LearnBar } from "./structure";
import { istEpoch } from "./time";

const DAY1 = istEpoch(2026, 11, 26, 9, 15);
const DAY2 = istEpoch(2026, 11, 27, 9, 15);

/** One session of 5m candles from a list of closes; open = previous close. */
function session(start: number, closes: number[], spread = 1, volume = 100): CompBar[] {
  return closes.map((close, i) => {
    const open = i === 0 ? close : closes[i - 1]!;
    return { time: start + i * 300, open, high: Math.max(open, close) + spread, low: Math.min(open, close) - spread, close, volume };
  });
}

function rising(_day: number, from: number, n: number, step = 1): number[] {
  return Array.from({ length: n }, (_, i) => from + i * step + (i % 3 === 2 ? -step * 1.5 : 0));
}

describe("heavyweight reads", () => {
  it("scores open, VWAP, structure and the previous day", () => {
    const bars = [...session(DAY1, rising(DAY1, 100, 40)), ...session(DAY2, rising(DAY2, 150, 40))];
    const reads = readStock(bars);
    const last = reads.at(-1)!;
    expect(last.points.open).toBe(1);
    expect(last.points.vwap).toBe(1);
    expect(last.points.prevDay).toBe(1);
    expect(last.pdh).toBeCloseTo(Math.max(...bars.slice(0, 40).map((b) => b.high)));
    expect(last.bias).toBe("bull");
  });

  it("needs 3 of 4 to agree", () => {
    const row = (bias: "bull" | "bear" | "mixed", weight = 5) => ({ bias, weight, label: "x" });
    expect(verdictOf([row("bull"), row("bull"), row("bull"), row("bear")]).direction).toBe("up");
    expect(verdictOf([row("bear"), row("bear"), row("bear"), row("bear")]).all).toBe(true);
    expect(verdictOf([row("bull"), row("bull"), row("bear"), row("mixed")]).direction).toBeNull();
  });

  it("reads only candles that started by the asked time, on the same day", () => {
    const bars = session(DAY2, rising(DAY2, 100, 20));
    const reader = componentReader({ HDFCBANK: bars, ICICIBANK: bars, RELIANCE: bars, BHARTIARTL: bars });
    const at = reader.at(DAY2 + 5 * 300)!;
    expect(at.rows.every((row) => row.time === DAY2 + 5 * 300)).toBe(true);
    expect(reader.at(DAY2 - 300)).toBeNull();
  });

  it("warns when Nifty makes a new high the heavyweights do not confirm", () => {
    const flat = session(DAY2, Array.from({ length: 12 }, () => 100), 0.5);
    const reader = componentReader({ HDFCBANK: flat, ICICIBANK: flat, RELIANCE: flat, BHARTIARTL: flat });
    const nifty = session(DAY2, rising(DAY2, 25_000, 12, 5));
    const notes = divergences(nifty, reader, "2026-11-27");
    expect(notes.some((note) => note.includes("new day high, only 0/4"))).toBe(true);
  });
});

describe("CMP signal", () => {
  const strong = [...session(DAY1, rising(DAY1, 100, 75)), ...session(DAY2, rising(DAY2, 180, 75))];
  const comps = { HDFCBANK: strong, ICICIBANK: strong, RELIANCE: strong, BHARTIARTL: strong };

  function niftyWithPullback(depth: number): LearnBar[] {
    const day1 = session(DAY1, rising(DAY1, 25_000, 75, 2), 2);
    const closes = rising(DAY2, 25_200, 12, 2);
    const bars = session(DAY2, closes, 2);
    const i = 10;
    const prev = bars[i - 1]!;
    // a pullback candle that takes out the last three lows and closes near its high (bullish rejection)
    bars[i] = { time: bars[i]!.time, open: prev.close - 1, low: prev.close - depth, high: prev.close + 3, close: prev.close + 2.5 };
    return [...day1, ...bars.slice(0, i + 1)];
  }

  it("gives a BUY with the stop beyond the trigger swing", () => {
    const nifty = niftyWithPullback(8);
    const now = nifty.at(-1)!.time + 300;
    const { signals } = cmpSignals(nifty, [], comps, "NIFTY50", now);
    const last = signals.at(-1)!;
    expect(last.side).toBe("buy");
    expect(last.setup).toBe("CMP");
    expect(last.star).toBe(true);
    expect(last.risk).toBeLessThanOrEqual(CMP_MAX_RISK);
    expect(last.sl).toBeLessThan(nifty.at(-1)!.low);
    expect(last.tp).toBeCloseTo(last.entry + 2 * last.risk, 1);
  });

  it("skips a setup whose stop would be wider than 20 points", () => {
    const nifty = niftyWithPullback(40);
    const now = nifty.at(-1)!.time + 300;
    const out = cmpSignals(nifty, [], comps, "NIFTY50", now);
    expect(out.signals.some((s) => s.time === now)).toBe(false);
    expect(out.done.some((d) => d.text.includes("more than 20"))).toBe(true);
  });

  it("a signal does not change when later candles arrive", () => {
    const nifty = niftyWithPullback(8);
    const at = nifty.at(-1)!.time + 300;
    const early = cmpSignals(nifty, [], comps, "NIFTY50", at).signals.at(-1)!;
    const later = [...nifty, ...session(at, [nifty.at(-1)!.close + 40, nifty.at(-1)!.close + 60], 2)];
    const again = cmpSignals(later, [], comps, "NIFTY50", at + 600).signals.find((s) => s.id === early.id)!;
    expect({ ...again, status: "open", exitTime: null, exit: null, r: null, liveR: null }).toEqual({ ...early, liveR: null });
  });

  it("gives nothing when the heavyweights disagree", () => {
    const down = [...session(DAY1, rising(DAY1, 300, 75, -1)), ...session(DAY2, rising(DAY2, 200, 75, -1))];
    const mixed = { HDFCBANK: strong, ICICIBANK: down, RELIANCE: strong, BHARTIARTL: down };
    const nifty = niftyWithPullback(8);
    expect(cmpSignals(nifty, [], mixed, "NIFTY50", nifty.at(-1)!.time + 300).signals).toEqual([]);
  });
});
