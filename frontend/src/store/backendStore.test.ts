import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HealthResponse } from "../api/client";
import { HEALTH_TIMEOUT_MS, unansweredFor, useBackendStore } from "./backendStore";

const HEALTH: HealthResponse = {
  status: "ok",
  service: "chart-analyser-backend",
  version: "0.1.0",
  time_ist: "2026-10-03T02:46:26+05:30",
  live_trading: false,
};

describe("backendStore.poll", () => {
  beforeEach(() => {
    useBackendStore.setState({ status: "checking", health: null, lastOk: null, badSince: null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is connected when /api/health returns ok", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => HEALTH });
    vi.stubGlobal("fetch", fetchMock);

    await useBackendStore.getState().poll();

    expect(fetchMock).toHaveBeenCalledWith("/api/health", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(useBackendStore.getState().status).toBe("connected");
    expect(useBackendStore.getState().health).toEqual(HEALTH);
  });

  it("is disconnected on HTTP error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 502 }));

    await useBackendStore.getState().poll();

    expect(useBackendStore.getState().status).toBe("disconnected");
    expect(useBackendStore.getState().health).toBeNull();
  });

  it("is disconnected when the network request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await useBackendStore.getState().poll();

    expect(useBackendStore.getState().status).toBe("disconnected");
  });

  it("ignores a poll its caller aborted (state unchanged)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError")),
    );
    const caller = new AbortController();
    caller.abort();

    await useBackendStore.getState().poll(caller.signal);

    expect(useBackendStore.getState().status).toBe("checking");
    expect(useBackendStore.getState().badSince).toBeNull();
  });
});

describe("backend watchdog clock", () => {
  beforeEach(() => {
    useBackendStore.setState({ status: "checking", health: null, lastOk: null, badSince: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("counts a check that never answers from when it started, and gives up on it after the timeout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })));
    const pending = useBackendStore.getState().poll();
    expect(useBackendStore.getState().badSince).toBe(1_000_000);
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS);
    await pending;
    expect(useBackendStore.getState().status).toBe("disconnected");
    expect(unansweredFor(useBackendStore.getState(), 1_000_000 + 30_000)).toBe(30_000);
  });

  it("an answer clears it; no check means nothing to report", async () => {
    expect(unansweredFor({ lastOk: null, badSince: null }, 99_999_999)).toBe(0);
    useBackendStore.setState({ badSince: 5 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => HEALTH }));
    await useBackendStore.getState().poll();
    expect(useBackendStore.getState().badSince).toBeNull();
    expect(useBackendStore.getState().lastOk).not.toBeNull();
  });

  it("keeps the first failure time across repeated failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    useBackendStore.setState({ badSince: 123 });
    await useBackendStore.getState().poll();
    await useBackendStore.getState().poll();
    expect(useBackendStore.getState().badSince).toBe(123);
  });
});
