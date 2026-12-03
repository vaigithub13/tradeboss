/** 5-minute candles of the Nifty heavyweights (NSE_EQ stocks) for the Learn CMP setup.
 *
 * Loaded only when the user asks (the Heavyweights button or "Check now"), never on page load. Results are cached:
 * a live day is keyed by the latest Nifty 5m candle (a new candle, or "Check now", fetches again); a replayed past
 * day is fetched once up to that day's close and cut at the cursor here, so stepping the replay asks for nothing.
 * At most STOCK_CONCURRENCY stock requests are in flight at once (the backend has the same cap). */

import { fetchCandles, type CandlesQuery } from "../api/client";
import type { CompBar } from "./components";
import { learnReplayQuery } from "./replay";
import { istClock, istEpoch } from "./time";

export const STOCK_CONCURRENCY = 2;
const CACHE_MAX = 48;
const M5 = 300;
const LIMIT = 800;

type Fetcher = (query: CandlesQuery) => Promise<{ candles: CompBar[] }>;

const cache = new Map<string, Promise<CompBar[]>>();
let active = 0;
const waiting: (() => void)[] = [];

async function limited<T>(run: () => Promise<T>): Promise<T> {
  if (active >= STOCK_CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  try {
    return await run();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

/** 15:30 IST of the cursor's day: a replayed day is fetched once, up to its close. */
export function replayDayEnd(cursor: number): number {
  const [year, month, date] = istClock(cursor).day.split("-").map(Number);
  return istEpoch(year!, month!, date!, 15, 30);
}

export interface StockRequest {
  /** replay cursor (unix s), or null on the live day */
  cursor: number | null;
  /** live: time of the latest Nifty 5m candle, so a new candle fetches again */
  liveMark: number;
  /** bumped by "Check now": fetch again even if cached */
  refresh: number;
  /** now, unix s */
  now: number;
}

/** The cache key and the query for one stock folder. */
export function stockQuery(folder: string, req: StockRequest): { key: string; query: CandlesQuery } {
  const base = { symbol: folder, timeframe: "5m" as const, sessions: ["normal" as const], limit: LIMIT };
  if (req.cursor != null) {
    const end = replayDayEnd(req.cursor);
    if (end < req.now) return { key: `${folder}|day|${end}`, query: learnReplayQuery(base, end) };
  }
  return { key: `${folder}|live|${req.liveMark}|${req.refresh}`, query: base };
}

function cached(key: string, load: () => Promise<CompBar[]>): Promise<CompBar[]> {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key); // most recently used goes last
    cache.set(key, hit);
    return hit;
  }
  const pending = load().catch((err: unknown) => {
    cache.delete(key); // a failure is not cached: the next request tries again
    throw err;
  });
  cache.set(key, pending);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return pending;
}

/** Candles of each component (by id), closed by the replay cursor when there is one. */
export async function loadStockCandles(
  components: readonly { id: string; symbol: string }[],
  req: StockRequest,
  fetcher: Fetcher = (query) => fetchCandles(query),
): Promise<Record<string, CompBar[]>> {
  const entries = await Promise.all(
    components.map(async (c) => {
      const { key, query } = stockQuery(c.symbol, req);
      const bars = await cached(key, () =>
        limited(() => fetcher(query)).then((page) =>
          page.candles.map((x) => ({ time: x.time, open: x.open, high: x.high, low: x.low, close: x.close, volume: x.volume })),
        ),
      );
      const shown = req.cursor != null ? bars.filter((x) => x.time + M5 <= req.cursor!) : bars;
      return [c.id, shown] as const;
    }),
  );
  return Object.fromEntries(entries);
}

/** Tests only. */
export function resetStockCandles(): void {
  cache.clear();
  active = 0;
  waiting.length = 0;
}
