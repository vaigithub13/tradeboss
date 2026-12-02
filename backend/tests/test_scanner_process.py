"""The 5m scan runs in a worker process so it cannot starve the live loop (1 Dec 10:15: a 6 s stall dropped
every browser socket). No network; the worker reads an empty candle folder."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime

from app.runtime.lag import loop_lag_probe, timed
from app.scanner.bars import IST
from app.scanner.service import ScannerService, scan_process_pool, shutdown_scan_process
from tests.loop_burn import burn

import pytest


@pytest.fixture(autouse=True, scope="module")
def _stop_worker():
    yield
    shutdown_scan_process()


def test_the_scan_runs_in_a_worker_process_with_the_live_rows_handed_over(tmp_path, monkeypatch, caplog) -> None:
    import app.data.store as store_mod
    from app.data.store import CandleStore

    rows = [{"time": 1_796_100_000, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1, "oi": None,
             "session_type": "normal"}]
    monkeypatch.setattr(store_mod, "_overlay", lambda folder: rows if folder == "NIFTY50" else [])
    (tmp_path / "candles").mkdir()
    svc = ScannerService(tmp_path / "scanner", store=CandleStore(tmp_path / "candles"), use_process=True)
    now = datetime(2026, 12, 1, 10, 15, tzinfo=IST)
    job = svc.overlay_job(now, {"open": []})
    assert job["overlay"]["NIFTY50"] == rows
    with caplog.at_level("INFO", logger="tradeboss.scanner"):
        status = svc.scan(now)
    assert status is not None
    assert "scanner worker process done" in caplog.text and "scanning in the thread instead" not in caplog.text
    assert svc._load_state(now.date())["last_scan"] == now.isoformat()
    assert svc._heat == [] and svc._heat_day == "2026-12-01"


def test_a_3s_busy_scan_in_the_worker_leaves_the_loop_and_an_assist_poll_on_time() -> None:
    """Simulate a 3 s busy scan at a candle close. The loop stays awake (no 6 s socket watchdog) and a poll that
    stands in for the real-assist popup's /api/paper/status is answered well within 1 s."""
    pool = scan_process_pool()
    pool.submit(burn, 0.01).result(timeout=60)  # spawn the worker before timing

    async def run() -> tuple[float, float]:
        loop = asyncio.get_running_loop()
        worst_lag = 0.0
        worst_poll = 0.0
        busy = loop.run_in_executor(None, lambda: pool.submit(burn, 3.0).result(timeout=60))
        started = time.perf_counter()
        while not busy.done():
            asked = time.perf_counter()
            await asyncio.sleep(0.1)
            worst_lag = max(worst_lag, time.perf_counter() - asked - 0.1)
            poll_asked = time.perf_counter()
            await asyncio.sleep(0)  # the poll handler's turn on the loop
            worst_poll = max(worst_poll, time.perf_counter() - poll_asked)
        await busy
        assert time.perf_counter() - started >= 2.9
        return worst_lag, worst_poll

    worst_lag, worst_poll = asyncio.run(run())
    assert worst_lag < 1.0
    assert worst_poll < 1.0


def test_timed_logs_only_slow_loop_work(caplog) -> None:
    with caplog.at_level("WARNING", logger="tradeboss.loop"):
        with timed("fast", warn_ms=1000):
            pass
        with timed("slow", warn_ms=1):
            time.sleep(0.01)
    text = caplog.text
    assert "loop task slow took" in text and "fast" not in text


def test_a_stalled_loop_writes_every_thread_stack(tmp_path) -> None:
    stall = tmp_path / "stalls.log"

    async def run() -> None:
        import app.runtime.lag as lag

        old = lag.STALL_DUMP_S
        lag.STALL_DUMP_S = 0.3
        try:
            task = asyncio.create_task(loop_lag_probe(stall_file=stall))
            await asyncio.sleep(0.15)
            time.sleep(0.8)  # the loop is blocked
            await asyncio.sleep(0.05)
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        finally:
            lag.STALL_DUMP_S = old

    asyncio.run(run())
    text = stall.read_text()
    assert "Thread" in text and "test_a_stalled_loop_writes_every_thread_stack" in text
