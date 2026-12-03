/** Learn watch-only signals shared by the Chart-tab cards and the Learn tab. Never read by the assist or paper code. */

import { create } from "zustand";

import type { SignalsSummary } from "../learn/signalLog";
import type { WatchSignal } from "../learn/signals";

const CHIME_KEY = "tradeboss-learn-chime";

function loadChime(): boolean {
  try {
    return localStorage.getItem(CHIME_KEY) === "on";
  } catch {
    return false;
  }
}

interface LearnWatchState {
  /** signal lists by source: "watch" (the background watcher) and "learn:<symbol>" (the open Learn tab) */
  sources: Record<string, WatchSignal[]>;
  /** wall seconds a leg was first seen resolved, for legs without an exit time */
  seenResolved: Record<string, number>;
  dismissed: string[];
  summary: SignalsSummary | null;
  /** soft Learn chime; off by default */
  chime: boolean;
  setSource: (key: string, signals: WatchSignal[], nowS?: number) => void;
  clearSource: (key: string) => void;
  dismiss: (cardKey: string) => void;
  setSummary: (summary: SignalsSummary | null) => void;
  setChime: (on: boolean) => void;
  /** Nifty heavyweights (CMP): their stock candles load only after the user asks (Heavyweights / Check now).
   * Not persisted: every page load starts with them off. `heavyTick` counts the asks ("Check now" refetches). */
  heavyOn: boolean;
  heavyTick: number;
  askHeavy: () => void;
}

export const useLearnWatchStore = create<LearnWatchState>((set, get) => ({
  sources: {},
  seenResolved: {},
  dismissed: [],
  summary: null,
  chime: loadChime(),
  heavyOn: false,
  heavyTick: 0,
  askHeavy: () => set({ heavyOn: true, heavyTick: get().heavyTick + 1 }),
  setSource: (key, signals, nowS = Math.floor(Date.now() / 1000)) => {
    const seen = { ...get().seenResolved };
    for (const s of signals) if (s.status !== "open" && seen[s.id] == null) seen[s.id] = nowS;
    set({ sources: { ...get().sources, [key]: signals }, seenResolved: seen });
  },
  clearSource: (key) => {
    const { [key]: _gone, ...rest } = get().sources;
    set({ sources: rest });
  },
  dismiss: (cardKey) => set({ dismissed: [...get().dismissed, cardKey] }),
  setSummary: (summary) => set({ summary }),
  setChime: (chime) => {
    try {
      localStorage.setItem(CHIME_KEY, chime ? "on" : "off");
    } catch {
      /* the setting still holds for this page */
    }
    set({ chime });
  },
}));
