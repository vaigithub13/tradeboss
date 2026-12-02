/** The Chart-tab watcher's job: the Learn signal book for NIFTY and SENSEX from closed 5m candles. Watch only. */

import type { ComponentBars } from "./components";
import { readSignalBook, type WatchSignal } from "./signals";
import type { LearnBar } from "./structure";

export interface WatchJob {
  now: number;
  symbols: { symbol: string; bars: LearnBar[]; components?: ComponentBars }[];
}

export function computeWatch(job: WatchJob): WatchSignal[] {
  return job.symbols.flatMap(({ symbol, bars, components }) =>
    bars.length < 3 ? [] : readSignalBook(bars, job.now, symbol, { left: 3, right: 3 }, components).signals,
  );
}
