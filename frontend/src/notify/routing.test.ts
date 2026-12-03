import { afterEach, describe, expect, it, vi } from "vitest";

import { notifyPaperAlert } from "../paper/useAlerts";
import { realEntryMessage } from "../paper/assistNotify";
import type { PaperAlert } from "../paper/alerts";
import { loadNotifyConfig, setPaperSlotsToNotify, shouldNotify } from "./routing";

const C = "NIFTY 25550 PE 08 DEC 26";
const entry = (slot: string): PaperAlert => ({
  kind: "entry", slot, action: "BUY", contract: C, price: 143.25,
  plan: { entry: 143.25, stop: 114.6, stopFrac: 0.2, target: 200.55, targetFrac: 0.4, lots: 1, lotSize: 65 },
});

describe("notification routing (NOTIFY_PAPER_SLOTS, default 4)", () => {
  afterEach(() => setPaperSlotsToNotify(null));

  it("sends a slot 4 paper entry (with SL/TP) and its exit", () => {
    const push = vi.fn();
    expect(notifyPaperAlert(entry("4"), push)).toBe(true);
    expect(push).toHaveBeenCalledWith(
      "🔔 PAPER · Slot 4 · BUY NIFTY 25550 PE 08 DEC 26", expect.stringContaining("SL 114.60 (−20%) · TP 200.55 (+40%)"),
      expect.any(String), 3, { mode: "PAPER", slot: "4" },
    );
    expect(notifyPaperAlert({ kind: "exit", slot: "4", action: "SELL", contract: C, price: 166, reason: "stop", net: -500 }, push)).toBe(true);
  });

  it("mutes slot 2 and slot 6 paper entries, slot 4 SL moves, and every other paper slot", () => {
    const push = vi.fn();
    expect(notifyPaperAlert(entry("2"), push)).toBe(false);
    expect(notifyPaperAlert(entry("6"), push)).toBe(false);
    expect(notifyPaperAlert({
      kind: "sl", slot: "4", action: "SELL", contract: C, price: 128, move: { from: 114.6, to: 128, entry: 143.25, stopFrac: 0.2 },
    }, push)).toBe(false);
    for (const slot of ["3", "5", "7", "8", "9", "10"]) expect(shouldNotify("PAPER", slot, "entry")).toBe(false);
    expect(push).not.toHaveBeenCalled();
  });

  it("sends REAL slot 5 even though paper slot 5 is muted", () => {
    expect(shouldNotify("PAPER", "5", "entry")).toBe(false);
    const real = realEntryMessage({ kind: "entry", slot: "5", day: "d", contract: C, fillPrice: 143.25 }, null, { lockOn: true });
    expect(real.mode).toBe("REAL");
    expect(shouldNotify(real.mode, "5", "entry")).toBe(true);
    expect(shouldNotify("REAL", "7", "sl")).toBe(true); // REAL SL moves still send
  });

  it("reads the list from the backend, so it changes without code", async () => {
    setPaperSlotsToNotify(null);
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ paper_slots: ["4", "6"], real_slots: ["5", "7"] })));
    await loadNotifyConfig(fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledWith("/api/notify/config");
    expect(shouldNotify("PAPER", "6", "entry")).toBe(true);
    expect(shouldNotify("PAPER", "2", "entry")).toBe(false);
  });
});
