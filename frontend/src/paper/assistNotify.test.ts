import { describe, expect, it } from "vitest";

import { modeOf, realFirst, type TradeMessage } from "../notify/tradeText";
import type { AssistEvent, AssistRecord, AssistTicket } from "./assist";
import { realEntryMessage, realExitMessage, realNotice, realSlMoveMessage } from "./assistNotify";
import { alertNotification } from "./alerts";

const C = "NIFTY 25550 PE 08 DEC 26";

function ticket(over: Partial<AssistTicket> = {}): AssistTicket {
  return {
    key: "5:2026-12-08:1", slot: "5", day: "2026-12-08", fill_time: 1, decided_at_ms: 1000, time: "10:15", action: "BUY",
    option_side: "PE", signal_side: "SELL", contract: C, bid: 143.2, ask: 143.25, ltp: 143.2, suggested_limit: 143.25,
    lots: 1, lot_size: 65, quantity: 65, stop: 128.93, target: null, stop_frac: 0.1, target_frac: null, charges: 40,
    max_loss: 931, paper_fill: 143.25, trailing: true, exit_note: "exit by trailing stop", why: "", chart: null,
    index_price: 25500, ...over,
  };
}

const entryEvent: AssistEvent = { kind: "entry", slot: "5", day: "2026-12-08", contract: C, decidedAtMs: 1000, fillPrice: 143.25 };

function lines(m: TradeMessage): number {
  return 1 + m.body.split("\n").length;
}

describe("REAL notifications (real-assist slots 5 and 7)", () => {
  it("entry on a trailing slot: REAL first emoji, SL, no TP with the trail, the +1R lock price, real lots", () => {
    const msg = realEntryMessage(entryEvent, ticket(), { lockOn: true, trigger: 25480.5 });
    expect(msg.title).toBe("🟢 REAL · Slot 5 · BUY NIFTY 25550 PE 08 DEC 26");
    expect(msg.body).toBe(
      "Entry 143.25 · SL 128.93 (−10%) · TP: none — trail SL +10% per +15%\nRisk ₹931 (1 lot × 65) · Lock +1R at 2R: 157.57 · trigger 25,480.50",
    );
    expect(msg.priority).toBe(5);
    expect(realEntryMessage(entryEvent, ticket(), { lockOn: false }).body).not.toContain("Lock +1R");
  });

  it("entry with a fixed target shows TP and reward", () => {
    const msg = realEntryMessage({ ...entryEvent, slot: "7" }, ticket({
      slot: "7", trailing: false, stop: 114.6, target: 200.55, stop_frac: 0.2, target_frac: 0.4, max_loss: null,
    }), { lockOn: true });
    expect(msg.title.startsWith("🟢 REAL · Slot 7 · BUY")).toBe(true);
    expect(msg.body).toBe("Entry 143.25 · SL 114.60 (−20%) · TP 200.55 (+40%)\nRisk ₹1,862 · Reward ₹3,725 (1 lot × 65)");
  });

  it("SL move: from the real stop held to the new one, in R, with what to do", () => {
    const rec = { key: "k", kind: "taken", slot: "5", day: "d", fill_time: 1, fill_price: 128.93, stop: 128.93 } as AssistRecord;
    const msg = realSlMoveMessage(rec, "5", C, 141.82)!;
    expect(msg.title).toBe("🟢 REAL · Slot 5 · SL NIFTY 25550 PE 08 DEC 26");
    expect(msg.body).toBe("SL moved 128.93 → 141.82 (+0.0R → locked +1R)\nMove your real SL to 141.82.");
  });

  it("exit: 🔴 on a loss, R, net from the real fill and units, hold time", () => {
    const rec = { key: "k", kind: "taken", slot: "5", day: "d", fill_time: 1, fill_price: 184.5, units: 65, entry_time: 1_000 } as AssistRecord;
    const ev: AssistEvent = {
      kind: "exit", slot: "5", day: "d", contract: C, reason: "stop", exitPrice: 166.05, entryPrice: 184.0,
      entryAtMs: 1_000_000, exitAtMs: 1_000_000 + 42 * 60_000, net: -2000,
    };
    const msg = realExitMessage(ev, rec, 0.1);
    expect(msg.title).toBe("🔴 REAL · Slot 5 · SELL NIFTY 25550 PE 08 DEC 26");
    expect(msg.body).toBe("Exit 166.05 · stop · −1.0R · net −₹1,199 · 42 min\nCheck your real position (net before charges).");
    expect(msg.priority).toBe(5);
  });

  it("labels: REAL only for the assist on slots 5 and 7; a paper slot never says REAL; REAL goes first", () => {
    expect(modeOf("assist", "5")).toBe("REAL");
    expect(modeOf("assist", "7")).toBe("REAL");
    expect(modeOf("assist", "4")).toBe("PAPER");
    for (const slot of ["2", "3", "4", "5", "6", "7", "9"]) expect(modeOf("paper", slot)).toBe("PAPER");
    const paper = alertNotification({ kind: "entry", slot: "5", action: "BUY", contract: C, price: 143.25 });
    expect(paper.title).toMatch(/^🔔 PAPER · /);
    expect(paper.title).not.toContain("REAL");
    const real = realNotice("5", "SL near", `${C} LTP 130.10 · SL 128.93`);
    expect(real.title).toBe("🔴 REAL · Slot 5 · SL near");
    expect(realFirst([paper, real]).map((m) => m.mode)).toEqual(["REAL", "PAPER"]);
  });

  it("every message fits a lock screen: three lines at most", () => {
    const rec = { key: "k", kind: "taken", slot: "5", day: "d", fill_time: 1, fill_price: 128.93, stop: 128.93 } as AssistRecord;
    const all = [
      realEntryMessage(entryEvent, ticket(), { lockOn: true, trigger: 25480.5 }),
      realEntryMessage(entryEvent, null, { lockOn: true }),
      realSlMoveMessage(rec, "5", C, 141.82)!,
      realExitMessage({ kind: "exit", slot: "5", day: "d", contract: C, exitPrice: 150, entryPrice: 140 }, null),
      realNotice(null, "15:10 reminder", "An open real trade is still on. Square off before 15:15."),
    ];
    for (const m of all) expect(lines(m)).toBeLessThanOrEqual(3);
  });
});
