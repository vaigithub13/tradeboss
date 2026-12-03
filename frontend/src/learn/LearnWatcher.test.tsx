import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resetStockCandles } from "./stockCandles";
import { useLearnWatchStore } from "../store/learnWatchStore";
import type { WatchSignal } from "./signals";
import { istEpoch } from "./time";
import { LearnCards, LearnWatcher } from "./LearnWatcher";

const sounds = vi.hoisted(() => ({ chime: vi.fn(), assist: vi.fn(), plan: vi.fn() }));
vi.mock("../paper/sounds", async () => {
  const actual = await vi.importActual<typeof import("../paper/sounds")>("../paper/sounds");
  return {
    ...actual,
    audioReady: () => true,
    unlockAudio: vi.fn(async () => true),
    playLearnChime: sounds.chime,
    playAssistSound: sounds.assist,
    playPlan: sounds.plan,
  };
});

const api = vi.hoisted(() => ({ fetchCandles: vi.fn(), compute: vi.fn() }));
vi.mock("../api/client", async () => {
  const actual = await vi.importActual<typeof import("../api/client")>("../api/client");
  return { ...actual, fetchCandles: api.fetchCandles };
});
vi.mock("./watchJob", () => ({ computeWatch: api.compute }));

const T = istEpoch(2026, 12, 3, 10, 25);
const NOW = T + 120;

function sig(over: Partial<WatchSignal> = {}): WatchSignal {
  return {
    id: `${over.setup ?? "FVG"}-NIFTY50-${T}`, symbol: "NIFTY50", setup: "FVG", side: "buy", time: T, entry: 25880, sl: 25866,
    tp: 25908, risk: 14, tpNote: "", why: "Bullish FVG retest after the OR low sweep", status: "open", exitTime: null, exit: null,
    r: null, liveR: null, slot: "opening", trend15: "with", level: "OR", expiry: false, costR: 0.1, star: false, ...over,
  };
}

beforeEach(() => {
  localStorage.clear();
  document.title = "TradeBoss";
  sounds.chime.mockClear();
  sounds.assist.mockClear();
  sounds.plan.mockClear();
  useLearnWatchStore.setState({ sources: {}, seenResolved: {}, dismissed: [], summary: null, chime: false, heavyOn: false, heavyTick: 0 });
  resetStockCandles();
});

describe("Learn watch-only cards", () => {
  it("shows one merged card that never looks like a trade", async () => {
    useLearnWatchStore.getState().setSource("watch", [sig({ setup: "UNI" }), sig(), sig({ setup: "OTE" })], NOW);
    render(<LearnCards nowS={NOW} />);
    const cards = screen.getAllByTestId("learn-card");
    expect(cards).toHaveLength(1);
    expect(screen.getByTestId("learn-card-header")).toHaveTextContent("LEARN · watch only · not a trade");
    expect(screen.getByTestId("learn-card-title")).toHaveTextContent("NIFTY · FVG + OTE + UNI buy · 10:25 IST");
    expect(screen.getByTestId("learn-card-levels")).toHaveTextContent("Entry 25880 · SL 25866 · TP 25908 · R 14 pts");
    expect(screen.getByTestId("learn-card-why")).toHaveTextContent("Bullish FVG retest");
    expect(screen.getByTestId("learn-card-status")).toHaveTextContent("watching");
    // no take button, no real-assist wording, no SL alert, no title change
    const buttons = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
    expect(buttons).toEqual(["Hide card", "🔕 Learn chime off"]);
    expect(document.body.textContent).not.toMatch(/I took it|LIVE TRADE|SL hit|Real assist/i);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.title).toBe("TradeBoss");
  });

  it("updates to the result, then hides 10 minutes later", () => {
    const store = useLearnWatchStore.getState();
    store.setSource("watch", [sig()], NOW);
    const { rerender } = render(<LearnCards nowS={NOW} />);
    expect(screen.getByTestId("learn-card-status")).toHaveTextContent("watching");
    act(() => store.setSource("watch", [sig({ status: "TP", r: 2, exitTime: NOW + 300 })], NOW + 310));
    rerender(<LearnCards nowS={NOW + 310} />);
    expect(screen.getByTestId("learn-card-status")).toHaveTextContent("TP ✓ +2.0R");
    rerender(<LearnCards nowS={NOW + 300 + 600} />);
    expect(screen.queryByTestId("learn-card")).not.toBeInTheDocument();
  });

  it("shows the live win rate of each setup", () => {
    useLearnWatchStore.setState({
      summary: { live: { since: null, bySymbol: { NIFTY50: { UNI: { signals: 3, tp: 0 }, FVG: { signals: 5, tp: 2 } } } }, history: null } as never,
    });
    useLearnWatchStore.getState().setSource("watch", [sig({ setup: "UNI" }), sig()], NOW);
    render(<LearnCards nowS={NOW} />);
    expect(screen.getByTestId("learn-card-winrate")).toHaveTextContent("FVG live: 2/5 · UNI live: 0/3");
  });

  it("is silent by default; the soft chime rings once only when turned on, never the assist sound", async () => {
    const store = useLearnWatchStore.getState();
    store.setSource("watch", [sig()], NOW);
    const { rerender } = render(<LearnCards nowS={NOW} />);
    expect(sounds.chime).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("learn-chime"));
    expect(useLearnWatchStore.getState().chime).toBe(true);
    expect(localStorage.getItem("tradeboss-learn-chime")).toBe("on");
    act(() => store.setSource("watch", [sig(), sig({ id: "x", entry: 25890, setup: "OTE" })], NOW + 5));
    rerender(<LearnCards nowS={NOW + 5} />);
    expect(sounds.chime).toHaveBeenCalledTimes(1);
    rerender(<LearnCards nowS={NOW + 20} />);
    expect(sounds.chime).toHaveBeenCalledTimes(1);
    expect(sounds.assist).not.toHaveBeenCalled();
    expect(sounds.plan).not.toHaveBeenCalled();
  });

  it("hides a card on ×", async () => {
    useLearnWatchStore.getState().setSource("watch", [sig()], NOW);
    render(<LearnCards nowS={NOW} />);
    await userEvent.click(screen.getByRole("button", { name: "Hide card" }));
    expect(screen.queryByTestId("learn-card")).not.toBeInTheDocument();
  });
});

describe("LearnWatcher", () => {
  it("reads NIFTY and SENSEX 5m candles and fills the watch source", async () => {
    api.fetchCandles.mockImplementation(async (q: { symbol: string }) => ({
      symbol: q.symbol, timeframe: "5m", candles: [{ time: T, open: 1, high: 2, low: 0, close: 1, volume: 0, oi: null }],
    }));
    api.compute.mockReturnValue([sig()]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    render(<LearnWatcher pollMs={60_000} />);
    await waitFor(() => expect(useLearnWatchStore.getState().sources.watch).toHaveLength(1));
    const symbols = api.fetchCandles.mock.calls.map(([q]) => (q as { symbol: string }).symbol);
    expect(symbols).toContain("NIFTY50");
    expect(symbols).toContain("SENSEX");
    const job = api.compute.mock.calls[0]![0] as { symbols: { symbol: string }[] };
    expect(job.symbols.map((s) => s.symbol)).toEqual(["NIFTY50", "SENSEX"]);
    expect(symbols.some((s) => s.startsWith("NSE_EQ_"))).toBe(false); // heavyweights never load on page load
    vi.unstubAllGlobals();
  });

  it("loads the heavyweights only after the user asks for them", async () => {
    api.fetchCandles.mockImplementation(async (q: { symbol: string }) => ({
      symbol: q.symbol, timeframe: "5m", candles: [{ time: T, open: 1, high: 2, low: 0, close: 1, volume: 0, oi: null }],
    }));
    api.compute.mockReturnValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    useLearnWatchStore.getState().askHeavy();
    render(<LearnWatcher pollMs={60_000} />);
    await waitFor(() => expect(api.compute).toHaveBeenCalled());
    const symbols = api.fetchCandles.mock.calls.map(([q]) => (q as { symbol: string }).symbol);
    expect(symbols.filter((s) => s.startsWith("NSE_EQ_"))).toHaveLength(4);
    const job = api.compute.mock.calls.at(-1)![0] as { symbols: { symbol: string; components?: object }[] };
    expect(Object.keys(job.symbols[0]!.components ?? {})).toEqual(["HDFCBANK", "ICICIBANK", "RELIANCE", "BHARTIARTL"]);
    vi.unstubAllGlobals();
  });
});
