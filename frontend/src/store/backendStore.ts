import { create } from "zustand";

import { fetchHealth, type HealthResponse } from "../api/client";
import { coalesce } from "../api/sharedPoll";

export type BackendStatus = "checking" | "connected" | "disconnected";

/** A health check that has not answered after this long counts as failed (a frozen backend never answers). */
export const HEALTH_TIMEOUT_MS = 10_000;

/** What the watchdog reads. Times are Date.now() ms. */
export interface HealthClock {
  /** last answered health check */
  lastOk: number | null;
  /** start of the first check since `lastOk` that did not answer (failed, timed out, or still waiting) */
  badSince: number | null;
}

/** How long the backend has not answered (ms), or 0 while it answers. Only an actual unanswered check counts:
 * a tab whose timers were throttled (no check made) is never "frozen". */
export function unansweredFor(clock: HealthClock, now: number): number {
  return clock.badSince == null ? 0 : Math.max(0, now - clock.badSince);
}

interface BackendState extends HealthClock {
  status: BackendStatus;
  health: HealthResponse | null;
  poll: (signal?: AbortSignal) => Promise<void>;
  /** another tab's health result (the poll runs in one tab only) */
  adopt: (clock: HealthClock) => void;
}

const CHANNEL = "tradeboss-health";
const channel: BroadcastChannel | null =
  typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL) : null;

function share(clock: HealthClock): void {
  try {
    channel?.postMessage(clock);
  } catch {
    // a closed channel only means other tabs keep their own view
  }
}

export const useBackendStore = create<BackendState>((set, get) => ({
  status: "checking",
  health: null,
  lastOk: null,
  badSince: null,
  adopt: (clock) => set({ lastOk: clock.lastOk, badSince: clock.badSince }),
  poll: (signal) =>
    coalesce("health", async () => {
      const started = Date.now();
      // until this check answers, it counts from when it started
      if (get().badSince == null) set({ badSince: started });
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), HEALTH_TIMEOUT_MS);
      const onAbort = () => timeout.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const health = await fetchHealth(timeout.signal);
        const clock = { lastOk: Date.now(), badSince: null };
        set({ status: "connected", health, ...clock });
        share(clock);
      } catch (err) {
        if (signal?.aborted) {
          if (get().badSince === started) set({ badSince: null }); // the poller stopped; nothing was learned
          return;
        }
        void err;
        set({ status: "disconnected", health: null });
        share({ lastOk: get().lastOk, badSince: get().badSince });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }),
}));

channel?.addEventListener("message", (event: MessageEvent<HealthClock>) => {
  const data = event.data;
  if (data && typeof data === "object" && "badSince" in data) useBackendStore.getState().adopt(data);
});
