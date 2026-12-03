import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CandlesQuery } from "../api/client";
import { COMPONENTS } from "./components";
import { STOCK_CONCURRENCY, loadStockCandles, replayDayEnd, resetStockCandles, stockQuery } from "./stockCandles";
import { istEpoch } from "./time";

const DAY_OPEN = istEpoch(2026, 12, 2, 9, 15);
const NOW = istEpoch(2026, 12, 3, 17, 0);

function page(start: number, n: number) {
  return {
    candles: Array.from({ length: n }, (_, i) => ({ time: start + i * 300, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 })),
  };
}

describe("heavyweights stock candles", () => {
  beforeEach(() => resetStockCandles());

  it("caches a live day per 5m candle and fetches again on a new candle or Check now", async () => {
    const fetcher = vi.fn(async (_q: CandlesQuery) => page(DAY_OPEN, 4));
    const req = { cursor: null, liveMark: DAY_OPEN + 900, refresh: 1, now: NOW };
    await loadStockCandles(COMPONENTS, req, fetcher);
    await loadStockCandles(COMPONENTS, req, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(4);
    await loadStockCandles(COMPONENTS, { ...req, liveMark: DAY_OPEN + 1200 }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(8);
    await loadStockCandles(COMPONENTS, { ...req, liveMark: DAY_OPEN + 1200, refresh: 2 }, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(12);
  });

  it("fetches a replayed past day once and cuts it at the cursor", async () => {
    const fetcher = vi.fn(async (_q: CandlesQuery) => page(DAY_OPEN, 75));
    const req = { cursor: DAY_OPEN + 600, liveMark: 0, refresh: 1, now: NOW };
    const first = await loadStockCandles(COMPONENTS, req, fetcher);
    expect(first.HDFCBANK!.map((b) => b.time)).toEqual([DAY_OPEN, DAY_OPEN + 300]); // closed by the cursor only
    for (let step = 3; step < 20; step += 1) {
      await loadStockCandles(COMPONENTS, { ...req, cursor: DAY_OPEN + step * 300 }, fetcher);
    }
    expect(fetcher).toHaveBeenCalledTimes(COMPONENTS.length); // stepping the replay asked for nothing more
    const query = fetcher.mock.calls[0]![0] as CandlesQuery & { cursor?: number };
    expect(query.cursor).toBe(replayDayEnd(DAY_OPEN));
  });

  it("never has more than two stock requests in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetcher = vi.fn(async (_q: CandlesQuery) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return page(DAY_OPEN, 2);
    });
    await Promise.all([1, 2, 3].map((refresh) => loadStockCandles(COMPONENTS, { cursor: null, liveMark: 1, refresh, now: NOW }, fetcher)));
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(peak).toBe(STOCK_CONCURRENCY);
  });

  it("does not cache a failure", async () => {
    const fetcher = vi.fn(async (_q: CandlesQuery) => {
      throw new Error("down");
    });
    const req = { cursor: null, liveMark: 1, refresh: 1, now: NOW };
    await expect(loadStockCandles(COMPONENTS.slice(0, 1), req, fetcher)).rejects.toThrow("down");
    await expect(loadStockCandles(COMPONENTS.slice(0, 1), req, fetcher)).rejects.toThrow("down");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("asks today's replay for live data (its close is still ahead)", () => {
    const today = istEpoch(2026, 12, 3, 10, 0);
    const { key } = stockQuery("NSE_EQ_X", { cursor: today, liveMark: 5, refresh: 0, now: today + 60 });
    expect(key).toBe("NSE_EQ_X|live|5|0");
  });
});
