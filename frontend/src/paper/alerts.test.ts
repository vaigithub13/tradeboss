import { describe, expect, it } from "vitest";

import type { PaperStatus } from "../api/paper";
import { alertNotification, deskAlerts, slotAlerts, type SlotMemory } from "./alerts";

const DAY = "2026-10-12";
const T = 1_791_778_860_000; // 09:51 IST, ms

function entry(at: number, opts: { source?: string; status?: string; symbol?: string } = {}) {
  return {
    time: at / 1000 - 360, decided_at_ms: at, side: "SELL", index_price: 22510.55, reason: "", note: "",
    symbol: opts.symbol ?? "NIFTY 22500 PE 13 OCT 26", status: opts.status ?? "filled", fill_source: "quote",
    fill_price: 88.75, source: opts.source ?? "live",
  };
}

function trade(entryAt: number, exitAt: number, opts: { source?: string; reason?: string; net?: number } = {}) {
  return {
    symbol: "NIFTY 22500 PE 13 OCT 26", entry_at_ms: entryAt, exit_at_ms: exitAt, exit_price: 123.2,
    exit_reason: opts.reason ?? "premium_target", net: opts.net ?? 2174.07, source: opts.source ?? "live",
  };
}

type Over = Omit<Partial<PaperStatus>, "signals" | "trades"> & { signals?: unknown[]; trades?: unknown[] };

function status(over: Over = {}): PaperStatus {
  return {
    slot: "3", state: "running", ended_by: null, day: DAY, strategy: "log_xz", params: {}, wanted_keys: [],
    summary: null, position: null, mark: null, source: "live", ...over,
    signals: (over.signals ?? []) as PaperStatus["signals"],
    trades: (over.trades ?? []) as PaperStatus["trades"],
  };
}

/** Poll `steps` in order; the alerts of the last poll. */
function poll(steps: PaperStatus[], slotOn = true) {
  let memory: SlotMemory | undefined;
  let alerts: ReturnType<typeof slotAlerts>["alerts"] = [];
  for (const s of steps) ({ alerts, memory } = slotAlerts(memory, s, slotOn));
  return alerts;
}

describe("paper alerts: which events sound", () => {
  it("a new live entry and a new live exit each sound once, entry first", () => {
    const before = status();
    const filled = status({ signals: [entry(T)] });
    expect(poll([before, filled])).toEqual([
      expect.objectContaining({ kind: "entry", slot: "3", action: "BUY", contract: "NIFTY 22500 PE 13 OCT 26", price: 88.75 }),
    ]);
    const closed = status({ signals: [entry(T)], trades: [trade(T, T + 3_600_000)] });
    expect(poll([before, filled, closed])).toEqual([
      expect.objectContaining({ kind: "exit", slot: "3", action: "SELL", contract: "NIFTY 22500 PE 13 OCT 26", price: 123.2,
        reason: "target", net: 2174.07, holdMinutes: 60 }),
    ]);
    expect(poll([before, filled, closed, closed])).toEqual([]); // already seen
    // both inside one poll: the entry sounds first
    expect(poll([before, closed]).map((a) => a.kind)).toEqual(["entry", "exit"]);
  });

  it("an entry sounds when its signal turns from unfilled to filled (a stop order filled later)", () => {
    const working = status({ signals: [entry(T, { status: "unfilled" })] });
    expect(poll([status(), working])).toEqual([]);
    expect(poll([status(), working, status({ signals: [entry(T)] })])).toHaveLength(1);
  });

  it("nothing sounds for signals or trades marked replay (a late Start's catch-up)", () => {
    const caughtUp = status({ signals: [entry(T, { source: "replay" })], trades: [trade(T, T + 60_000, { source: "replay" })] });
    expect(poll([status(), caughtUp])).toEqual([]);
  });

  it("nothing sounds for a replay run (a Start after the close)", () => {
    const replay = (over: Over) => status({ ...over, source: "replay" });
    expect(poll([replay({}), replay({ signals: [entry(T)], trades: [trade(T, T + 60_000)] })])).toEqual([]);
  });

  it("the first poll, and the first poll after the slot became running, only take note", () => {
    const busy = status({ signals: [entry(T)], trades: [trade(T, T + 60_000)] });
    expect(poll([busy])).toEqual([]); // page loaded mid-day
    const starting = status({ state: "starting" });
    expect(poll([status({ state: "stopped" }), starting, busy])).toEqual([]); // Start caught up from the recording
    expect(poll([starting, busy, status({ signals: [entry(T), entry(T + 600_000)], trades: [trade(T, T + 60_000)] })]))
      .toHaveLength(1); // from then on, live entries sound
  });

  it("a new day starts fresh", () => {
    const yesterday = status({ day: "2026-10-09" });
    expect(poll([yesterday, status({ signals: [entry(T)] })])).toEqual([]);
  });

  it("an exit when the slot is stopped from the panel still sounds (it was running the poll before)", () => {
    const open = status({ signals: [entry(T)] });
    const stopped = status({ state: "stopped", ended_by: "stopped", signals: [entry(T)], trades: [trade(T, T + 60_000, { reason: "stop" })] });
    expect(poll([open, open, stopped]).map((a) => [a.kind, a.reason])).toEqual([["exit", "stopped by user"]]);
  });

  it("a slot switched off makes no sound, and switching it back on does not replay what it missed", () => {
    const filled = status({ signals: [entry(T)] });
    expect(poll([status(), filled], false)).toEqual([]);
    let memory: SlotMemory | undefined;
    ({ memory } = slotAlerts(memory, status(), true));
    ({ memory } = slotAlerts(memory, filled, false)); // off when it filled
    expect(slotAlerts(memory, filled, true).alerts).toEqual([]); // on again: nothing old
  });

  it("over the desk, each slot follows its own switch", () => {
    const s1 = (signals: unknown[]) => status({ slot: "1", signals });
    const s2 = (signals: unknown[]) => status({ slot: "2", signals });
    const on = (slot: string) => slot !== "2";
    const first = deskAlerts({}, [s1([]), s2([])], on);
    const second = deskAlerts(first.memory, [s1([entry(T)]), s2([entry(T)])], on);
    expect(second.alerts.map((a) => a.slot)).toEqual(["1"]);
  });
});

describe("paper alert notifications", () => {
  const C = "NIFTY 25550 PE 08 DEC 26";
  const at = T;
  const premium12 = { kind: "premium", stop: 0.2, target: 0.4 };
  const trail10 = { kind: "premium", stop: 0.1, target: 50, trail_every: 0.15, trail_by: 0.1 };
  const pos = (entryPrice: number, levels: object) => ({
    symbol: C, direction: "SHORT", lots: 1, units: 65, lot_size: 65, entry: { price: entryPrice, at_ms: at }, levels, source: "live",
  });
  const sig = (fill: number, orderPrice?: number) => ({ ...entry(at, { symbol: C }), fill_price: fill, order_price: orderPrice });

  it("entry for a fixed-target slot: PAPER, the full plan, risk and reward, the index trigger", () => {
    const st = status({ slot: "4", exit_rule: premium12, position: pos(143.25, { premium_stop: 114.6, premium_target: 200.55 }) as never });
    const [a] = poll([status({ slot: "4", exit_rule: premium12 }), { ...st, signals: [sig(143.25, 25480.5)] as never }]);
    const msg = alertNotification(a!);
    expect(msg.title).toBe("🔔 PAPER · Slot 4 · BUY NIFTY 25550 PE 08 DEC 26");
    expect(msg.body).toBe(
      "Entry 143.25 · SL 114.60 (−20%) · TP 200.55 (+40%)\nRisk ₹1,862 · Reward ₹3,725 (1 lot × 65) · trigger 25,480.50",
    );
    expect(msg.mode).toBe("PAPER");
    expect(msg.priority).toBe(3);
  });

  it("entry for a trailing slot without a target: SL and the trail rule, no TP; never REAL even on slot 5", () => {
    const st = status({ slot: "5", exit_rule: trail10, position: pos(143.25, { premium_stop: 128.93, premium_target: 7305.75 }) as never });
    const [a] = poll([status({ slot: "5", exit_rule: trail10 }), { ...st, signals: [sig(143.25)] as never }]);
    const msg = alertNotification(a!);
    expect(msg.title).toBe("🔔 PAPER · Slot 5 · BUY NIFTY 25550 PE 08 DEC 26");
    expect(msg.body).toBe("Entry 143.25 · SL 128.93 (−10%) · TP: none — trail SL +10% per +15%\nRisk ₹931 (1 lot × 65)");
    expect(msg.mode).toBe("PAPER");
  });

  it("a slot without an exit rule says it exits on the opposite signal", () => {
    const st = status({ slot: "2", exit_rule: null, position: pos(90, {}) as never });
    const [a] = poll([status({ slot: "2" }), { ...st, signals: [sig(90)] as never }]);
    expect(alertNotification(a!).body).toBe("Entry 90.00 · SL/TP: none — exits on the opposite signal\n1 lot × 65");
  });

  it("a trailing stop move on the open paper position: SL moved, in R", () => {
    const at1 = status({ slot: "6", exit_rule: trail10, position: pos(128.93, { premium_stop: 116.04 }) as never, signals: [sig(128.93)] });
    const at2 = { ...at1, position: pos(128.93, { premium_stop: 128.93 }) as never };
    const at3 = { ...at1, position: pos(128.93, { premium_stop: 141.82 }) as never };
    const moves = poll([status({ slot: "6", exit_rule: trail10 }), at1, at2, at3]);
    expect(moves.map((m) => m.kind)).toEqual(["sl"]);
    expect(alertNotification(moves[0]!)).toMatchObject({
      title: "🔔 PAPER · Slot 6 · SL NIFTY 25550 PE 08 DEC 26",
      body: "SL moved 128.93 → 141.82 (+0.0R → locked +1R)",
    });
    expect(poll([status({ slot: "6", exit_rule: trail10 }), at1, at2]).map((m) => alertNotification(m).body))
      .toEqual(["SL moved 116.04 → 128.93 (−1.0R → +0.0R)"]);
  });

  it("exit: price, reason, R multiple, net and hold time", () => {
    const t = {
      symbol: C, entry_at_ms: at, exit_at_ms: at + 42 * 60_000, entry_price: 184.5, exit_price: 166.05, exit_reason: "premium_stop",
      net: -2794.4, source: "live", lots: 1, units: 65,
    };
    const open = status({ slot: "5", exit_rule: trail10, signals: [sig(184.5)] });
    const [a] = poll([status({ slot: "5", exit_rule: trail10 }), open, { ...open, trades: [t] as never }]);
    expect(alertNotification(a!)).toMatchObject({
      title: "🔔 PAPER · Slot 5 · SELL NIFTY 25550 PE 08 DEC 26",
      body: "Exit 166.05 · stop · −1.0R · net −₹2,794 · 42 min",
    });
  });
});
