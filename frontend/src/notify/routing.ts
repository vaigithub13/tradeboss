/** Which trade events may notify (desktop popup and phone push). Routing only: the Paper tab and the trade lists
 * still show every slot, and sounds are unchanged.
 *
 * - REAL alerts of the real-assist slots (5, 7) always send; this list does not apply to them.
 * - PAPER alerts send only for the slots in NOTIFY_PAPER_SLOTS (backend config, default "4"); every other paper
 *   slot, and any new one, is muted. Paper SL moves never notify. */

import type { TradeMode } from "./tradeText";

/** Until the backend answers: slot 4 only, the configured default. */
export const DEFAULT_PAPER_SLOTS: readonly string[] = ["4"];

let paperSlots: readonly string[] = DEFAULT_PAPER_SLOTS;
let loading: Promise<void> | null = null;

/** Read NOTIFY_PAPER_SLOTS once from GET /api/notify/config (a failure keeps the default). */
export function loadNotifyConfig(fetcher: typeof fetch = fetch): Promise<void> {
  if (loading) return loading;
  loading = fetcher("/api/notify/config")
    .then(async (res) => {
      if (!res.ok) return;
      const body = (await res.json()) as { paper_slots?: unknown };
      if (Array.isArray(body.paper_slots)) paperSlots = body.paper_slots.map(String);
    })
    .catch(() => undefined);
  return loading;
}

export function paperSlotsToNotify(): readonly string[] {
  return paperSlots;
}

/** May this trade event notify? `kind` "sl" is a stop move. */
export function shouldNotify(mode: TradeMode, slot: string, kind: "entry" | "exit" | "sl" | "other" = "other"): boolean {
  if (mode === "REAL") return true;
  if (kind === "sl") return false;
  return paperSlots.includes(slot);
}

/** Tests only. */
export function setPaperSlotsToNotify(slots: readonly string[] | null): void {
  paperSlots = slots ?? DEFAULT_PAPER_SLOTS;
  loading = null;
}
