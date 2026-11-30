import { create } from "zustand";

import type { AssistRecord } from "../paper/assist";
import type { PremiumBar } from "../paper/liveTrade";

export interface PremiumFeed {
  ltp: number | null;
  bars: PremiumBar[];
  /** wall ms of the last good poll */
  at: number;
}

interface LiveTradeState {
  /** open real trades (slots 5 and 7), from the saved assist journal */
  real: AssistRecord[];
  /** closed real trades of today (exit markers on the spot chart) */
  closedToday: AssistRecord[];
  feeds: Record<string, PremiumFeed>;
  /** best premium since the entry, per real record key */
  peaks: Record<string, number>;
  panelOpen: boolean;
  /** the assist setting "Lock +1R when +2R reached" */
  lockOn: boolean;
  setLockOn: (on: boolean) => void;
  setReal: (open: AssistRecord[], closedToday: AssistRecord[]) => void;
  setFeed: (symbol: string, feed: PremiumFeed) => void;
  setPeaks: (peaks: Record<string, number>) => void;
  setPanelOpen: (open: boolean) => void;
}

export const useLiveTradeStore = create<LiveTradeState>((set, get) => ({
  real: [],
  closedToday: [],
  feeds: {},
  peaks: {},
  panelOpen: true,
  lockOn: true,
  setLockOn: (lockOn) => set({ lockOn }),
  setReal: (real, closedToday) => set({ real, closedToday }),
  setFeed: (symbol, feed) => set({ feeds: { ...get().feeds, [symbol]: feed } }),
  setPeaks: (peaks) => set({ peaks }),
  setPanelOpen: (panelOpen) => set({ panelOpen }),
}));
