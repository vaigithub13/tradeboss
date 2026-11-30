import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AssistHost } from "./AssistHost";
import { LiveTradePanel } from "./LiveTradePanel";
import type { AssistRecord, AssistState } from "./assist";
import { useLiveTradeStore } from "../store/liveTradeStore";
import { usePaperStore } from "../store/paperStore";
import type { PaperDeskStatus } from "../api/paper";

const api = vi.hoisted(() => ({
  state: null as unknown as AssistState,
  ltp: 281.4 as number | null,
  closed: vi.fn(async () => ({ record: { net: 0 } })),
  trail: vi.fn(async () => ({ record: { stop: 0 } })),
}));

vi.mock("../api/paper", async () => {
  const actual = await vi.importActual<typeof import("../api/paper")>("../api/paper");
  return {
    ...actual,
    fetchAssist: vi.fn(async () => api.state),
    fetchPremium: vi.fn(async (symbol: string) => ({
      symbol, key: "NSE_FO|1", ltp: api.ltp,
      bars: api.ltp == null ? [] : [{ time: 1_796_110_200, open: 269, high: Math.max(api.ltp, 270), low: 268, close: api.ltp }],
    })),
    postAssistClosed: api.closed,
    postAssistTrail: api.trail,
  };
});

vi.mock("lightweight-charts", async () => {
  const actual = await vi.importActual<typeof import("lightweight-charts")>("lightweight-charts");
  return {
    ...actual,
    createChart: () => {
      throw new Error("no canvas in jsdom"); // the panel keeps its level table
    },
  };
});

const sound = vi.hoisted(() => vi.fn());
vi.mock("./sounds", () => ({
  playAssistSound: sound,
  unlockAudio: vi.fn(async () => true),
  audioReady: () => true,
}));

const REAL: AssistRecord = {
  key: "5:2026-12-01:1796110200", kind: "taken", slot: "5", day: "2026-12-01", fill_time: 1_796_110_200,
  entry_time: 1_796_110_220, contract: "NIFTY 25700 CE 01 DEC 26", option_side: "CE", fill_price: 269.1,
  stop: 242.2, trailing: true, units: 65, exit_time: null,
};

function stateWith(open: AssistRecord[], lock = true): AssistState {
  return {
    settings: {
      enabled: true, slots: ["5", "7"], slot: "5", lots: 1, max_trades: 3, day_loss: 4000, account_pause: 12000,
      start_balance: null, lock_1r_at_2r: lock,
    },
    guard: {
      trades_today: open.length, max_trades: 3, at_trade_cap: false, pnl_today: 0, day_loss: 4000, stop_for_today: false,
      open_trades: open.length, start_balance: null, account_pnl: 0, equity: null, account_pause: 12000, pause: false,
      needs_start_balance: true,
    },
    open,
    records: open,
    running: [],
    trails: [],
    today: "2026-12-01",
  };
}

beforeEach(() => {
  api.state = stateWith([REAL]);
  api.ltp = 281.4;
  sound.mockClear();
  api.closed.mockClear();
  api.trail.mockClear();
  document.title = "TradeBoss";
  localStorage.clear();
  usePaperStore.setState({ status: null });
  useLiveTradeStore.setState({ real: [], closedToday: [], feeds: {}, peaks: {}, panelOpen: true, lockOn: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("LIVE TRADE banner", () => {
  it("restores from the saved assist state after a reload, with the live LTP and the tab title", async () => {
    render(<AssistHost />);
    const banner = await screen.findByTestId("live-trade-banner-5");
    await waitFor(() => expect(banner).toHaveTextContent("LTP 281.40 · +₹800 (+0.46R)"));
    expect(banner).toHaveTextContent("● LIVE TRADE · NIFTY 25700 CE 01 DEC 26 · Entry 269.10 · SL 242.20");
    expect(document.title).toBe("● LIVE +0.46R · TradeBoss");
  });

  it("clears only after Closed at is logged", async () => {
    api.ltp = 240;
    render(<AssistHost />);
    expect(await screen.findByTestId("assist-sl-hit")).toBeInTheDocument();
    expect(screen.getByTestId("live-trade-banner-5")).toBeInTheDocument();
    api.state = stateWith([]);
    await userEvent.click(screen.getByTestId("assist-closed"));
    await waitFor(() => expect(screen.queryByTestId("live-trade-banner")).not.toBeInTheDocument());
    expect(api.closed).toHaveBeenCalledWith(expect.objectContaining({
      key: REAL.key, exit_price: 240, paper_exit_price: null, paper_exit_reason: null,
    }));
    expect(document.title).toBe("TradeBoss");
  });

  it("never shows for paper slot 4 and never rings for it", async () => {
    api.state = stateWith([]);
    usePaperStore.setState({
      status: {
        state: "running",
        slots: [{ slot: "4", state: "running", position: { symbol: "NIFTY 25700 CE 01 DEC 26", units: 75, entry: { price: 200, at_ms: 1_796_110_200_000 } } }],
      } as unknown as PaperDeskStatus,
    });
    api.ltp = 150; // under the paper SL
    render(<><AssistHost /><LiveTradePanel /></>);
    expect(await screen.findByTestId("live-box-paper")).toHaveTextContent("PAPER · Slot 4");
    await waitFor(() => expect(useLiveTradeStore.getState().feeds["NIFTY 25700 CE 01 DEC 26"]?.ltp).toBe(150));
    expect(screen.queryByTestId("live-trade-banner")).not.toBeInTheDocument();
    expect(screen.queryByTestId("assist-sl-hit")).not.toBeInTheDocument();
    expect(sound).not.toHaveBeenCalled();
    expect(document.title).toBe("TradeBoss");
    expect(screen.getByTestId("live-box-paper-levels-stop")).toHaveTextContent("160.00");
    expect(screen.getByTestId("live-box-paper-levels-target")).toHaveTextContent("280.00");
  });
});

describe("SL alerts", () => {
  it("rings once when the LTP comes within 20% of R of the SL", async () => {
    api.ltp = 246; // SL 242.20, R 26.91, 20% of R = 5.38
    render(<AssistHost />);
    await waitFor(() => expect(sound).toHaveBeenCalledWith("exit"));
    expect(screen.queryByTestId("assist-sl-hit")).not.toBeInTheDocument();
    const calls = sound.mock.calls.length;
    await act(async () => {
      useLiveTradeStore.getState().setFeed(REAL.contract!, { ltp: 245.5, bars: [], at: Date.now() });
    });
    expect(sound.mock.calls.length).toBe(calls);
  });

  it("asks to confirm the exit when the LTP crosses the SL, and Not yet closes the ask", async () => {
    api.ltp = 241;
    render(<AssistHost />);
    expect(await screen.findByTestId("assist-sl-hit")).toHaveTextContent("SL hit? Confirm exit");
    expect(screen.getByRole("dialog", { name: "Exit ticket" })).toHaveTextContent("LTP 241.00 is at or under your SL 242.20");
    await userEvent.click(screen.getByTestId("assist-sl-not-yet"));
    expect(screen.queryByTestId("assist-sl-hit")).not.toBeInTheDocument();
    expect(screen.getByTestId("live-trade-banner-5")).toBeInTheDocument();
  });
});

describe("+1R lock", () => {
  it("pops Move SL to entry+1R at +2R and logs it as a lock row", async () => {
    api.ltp = 323; // entry 269.10 + 2R (53.82) = 322.92
    api.state = stateWith([{ ...REAL, stop: 269.1 }]);
    render(<AssistHost />);
    expect(await screen.findByTestId("assist-trail-text")).toHaveTextContent("Move SL to ₹296.01 (lock +1R)");
    await userEvent.click(screen.getByTestId("assist-trail-updated"));
    expect(api.trail).toHaveBeenCalledWith(expect.objectContaining({ key: REAL.key, real_stop: 296.01, kind: "lock_1r" }));
  });

  it("stays quiet when the setting is off", async () => {
    api.ltp = 330;
    api.state = stateWith([{ ...REAL, stop: 269.1 }], false);
    render(<AssistHost />);
    await screen.findByTestId("live-trade-banner-5");
    await waitFor(() => expect(useLiveTradeStore.getState().peaks[REAL.key]).toBe(330));
    expect(screen.queryByTestId("assist-trail")).not.toBeInTheDocument();
  });

  it("draws the REAL box with 1R at 10% of the entry and the lock mark", async () => {
    render(<><AssistHost /><LiveTradePanel /></>);
    const box = await screen.findByTestId("live-box-real");
    expect(box).toHaveTextContent("REAL · Slot 5");
    expect(screen.getByTestId("live-box-real-levels-r1")).toHaveTextContent("296.01");
    expect(screen.getByTestId("live-box-real-levels-r2")).toHaveTextContent("322.92");
    expect(screen.getByTestId("live-box-real-levels-r3")).toHaveTextContent("349.83");
    expect(screen.getByTestId("live-box-real-levels-lock")).toHaveTextContent("Lock +1R at 2R");
    expect(screen.getByTestId("live-box-real-levels-stop")).toHaveTextContent("242.20");
    await waitFor(() => expect(screen.getByTestId("live-box-real-progress")).toHaveTextContent("Now +0.46R"));
  });
});
