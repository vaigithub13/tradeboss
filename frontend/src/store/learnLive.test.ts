import { afterEach, describe, expect, it, vi } from "vitest";

import type { SocketLike } from "../live/client";
import { startLearnLive, subscribeLearnBars } from "./liveStore";

function fakeSocket() {
  const sent: string[] = [];
  const socket: SocketLike = {
    readyState: 0,
    send: (data) => sent.push(data),
    close: () => {
      socket.readyState = 3;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  return { socket, sent };
}

describe("Learn live socket", () => {
  afterEach(() => vi.useRealTimers());

  it("asks for its own view and hands bars only to Learn", () => {
    vi.useFakeTimers();
    const { socket, sent } = fakeSocket();
    const got: string[] = [];
    const unsubscribe = subscribeLearnBars((msg) => got.push(`${msg.symbol} ${msg.timeframe}`));
    const stop = startLearnLive({ symbol: "NIFTY50", timeframe: "5m", sessions: ["normal"], indicators: [] }, () => socket);
    socket.readyState = 1;
    socket.onopen?.();
    expect(JSON.parse(sent[0]!)).toMatchObject({ type: "view", symbol: "NIFTY50", timeframe: "5m" });
    socket.onmessage?.({ data: JSON.stringify({ type: "bar", symbol: "NIFTY50", timeframe: "5m", candles: [] }) });
    vi.advanceTimersByTime(500);
    expect(got).toEqual(["NIFTY50 5m"]);
    stop();
    unsubscribe();
    expect(socket.readyState).toBe(3);
  });
});
