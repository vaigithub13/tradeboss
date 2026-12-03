import { useEffect } from "react";
import { pushPhone } from "../notify/phone";

import { holdLeader } from "../api/sharedPoll";
import { useAlertStore } from "../store/alertStore";
import { usePaperStore } from "../store/paperStore";
import { alertNotification, deskAlerts, type AlertMemory, type PaperAlert } from "./alerts";
import { playAlertSound } from "./sounds";
import { loadNotifyConfig, shouldNotify } from "../notify/routing";
import type { TradeMessage } from "../notify/tradeText";

const POLL_MS = 3000;
/** PAPER text goes out this long after the poll, so a REAL alert from the same poll (the assist) arrives first. */
export const PAPER_NOTIFY_DELAY_MS = 1000;

/** Desktop popup and phone push for a paper alert, if its slot may notify (NOTIFY_PAPER_SLOTS; SL moves never). */
export function notifyPaperAlert(a: PaperAlert, push: typeof pushPhone = pushPhone): boolean {
  const msg = alertNotification(a);
  if (!shouldNotify(msg.mode, a.slot, a.kind)) return false;
  notify(msg, a.slot, push);
  return true;
}

function notify(msg: TradeMessage, slot: string, push: typeof pushPhone): void {
  try {
    const { title, body, priority, mode } = msg;
    push(title, body, `paper:${title}|${body}`, priority, { mode, slot });
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    new Notification(title, { body, silent: true }); // the panel plays its own sound
  } catch {
    // notifications blocked or unsupported: the sound still plays
  }
}

/** Polls the paper desk every 3 s (also while the panel is closed) and sounds and notifies each new live entry and
 * exit. Mounted once, in App. */
export function usePaperAlerts(): void {
  const refresh = usePaperStore((s) => s.refresh);
  useEffect(() => holdLeader("tradeboss-paper", () => {
    void refresh();
    const id = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(id);
  }), [refresh]);

  useEffect(() => {
    void loadNotifyConfig();
    let memory: AlertMemory = {};
    return usePaperStore.subscribe((state, prev) => {
      if (!state.status || state.status === prev.status) return;
      const settings = useAlertStore.getState();
      const out = deskAlerts(memory, state.status.slots, (slot) => settings.slots[slot] !== false);
      memory = out.memory;
      for (const a of out.alerts) {
        if (settings.soundOn && a.kind !== "sl") playAlertSound(a.kind, settings.volume);
        window.setTimeout(() => notifyPaperAlert(a), PAPER_NOTIFY_DELAY_MS);
      }
    });
  }, []);
}
