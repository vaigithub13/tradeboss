import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const playFrozenAlarm = vi.hoisted(() => vi.fn());
vi.mock("../paper/sounds", () => ({ playFrozenAlarm }));

import { BackendWatchdog, inMarketHours, isFrozen } from "./BackendWatchdog";
import { useBackendStore } from "../store/backendStore";

/** IST wall time on Thursday 3 Dec 2026 as Date.now() ms. */
function ist(hour: number, minute: number, second = 0): number {
  return Date.UTC(2026, 11, 3, hour, minute, second) - (5 * 60 + 30) * 60_000;
}

describe("backend watchdog", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    playFrozenAlarm.mockReset();
    useBackendStore.setState({ lastOk: null, badSince: null });
  });

  it("knows market hours in IST, weekdays only", () => {
    expect(inMarketHours(ist(9, 14))).toBe(false);
    expect(inMarketHours(ist(9, 15))).toBe(true);
    expect(inMarketHours(ist(15, 29))).toBe(true);
    expect(inMarketHours(ist(15, 30))).toBe(false);
    expect(inMarketHours(Date.UTC(2026, 11, 5, 5, 0))).toBe(false); // Saturday 10:30 IST
  });

  it("is frozen only after 30 s without an answer, in market hours", () => {
    const bad = ist(11, 0);
    expect(isFrozen({ lastOk: null, badSince: bad }, bad + 29_000)).toBe(false);
    expect(isFrozen({ lastOk: null, badSince: bad }, bad + 30_000)).toBe(true);
    expect(isFrozen({ lastOk: null, badSince: null }, bad + 600_000)).toBe(false);
    expect(isFrozen({ lastOk: null, badSince: ist(17, 0) }, ist(17, 5))).toBe(false); // after hours: quiet
  });

  it("shows the red banner and sounds the alarm, again every 30 s, and clears on an answer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(ist(11, 0, 31));
    useBackendStore.setState({ lastOk: ist(10, 59), badSince: ist(11, 0) });
    render(<BackendWatchdog />);
    expect(screen.getByTestId("backend-frozen").textContent).toContain("BACKEND FROZEN — restart");
    expect(playFrozenAlarm).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(playFrozenAlarm).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });
    expect(playFrozenAlarm).toHaveBeenCalledTimes(2);
    act(() => useBackendStore.setState({ lastOk: Date.now(), badSince: null }));
    expect(screen.queryByTestId("backend-frozen")).toBeNull();
  });
});
