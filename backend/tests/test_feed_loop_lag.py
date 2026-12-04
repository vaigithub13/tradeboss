"""The 4 Dec freeze: a live frame listed every instrument folder. The replay must not.

The recording stays under data/ and is not committed. Without that file the replay check is skipped.
This does not start the backend or take the feed lock.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import threading
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from app.config import Settings, settings
from app.data.sessions import session_window
from app.live.engine import EngineConfig, LiveEngine
from app.live.recorder import BINARY, RECV, iter_records
from app.live.spreads.decode import depth_quotes
from app.runtime.lag import loop_lag_probe, max_loop_lag_ms, reset_loop_lag
from app.upstox.instruments import current_index, refresh_snapshot_index

IST = ZoneInfo("Asia/Kolkata")
START = int(datetime(2026, 12, 4, 9, 15, tzinfo=IST).timestamp() * 1000)
END = int(datetime(2026, 12, 4, 14, 10, tzinfo=IST).timestamp() * 1000)


def test_similar_days_stay_off_unless_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    import app.similar.schedule as schedule

    assert Settings.model_fields["similar_enabled"].default is False
    monkeypatch.setattr(schedule.settings, "similar_enabled", False)
    assert schedule.predictions_wanted() is False
    assert schedule.catch_up(object(), Path("/tmp")) == 0  # type: ignore[arg-type]


class _Quiet:
    symbol = "NIFTY50"

    def on_depth(self, _quotes: object) -> None:
        return None

    def on_index_minute(self, _bar: object, now_ms: int) -> None:
        return None

    def on_option_minute(self, _key: str, _bar: object, now_ms: int) -> None:
        return None

    def on_index_tick(self, _ltp: float, now_ms: int) -> None:
        return None

    def on_option_tick(self, _key: str, _ltp: float, now_ms: int) -> None:
        return None

    def on_clock(self, _now: int) -> None:
        return None


def _catch_up(path: Path, stop: threading.Event) -> None:
    """The catch-up frame path: engine plus depth quotes, off the event loop."""
    engine = LiveEngine(EngineConfig(window=session_window))  # type: ignore[arg-type]
    session = _Quiet()
    n = 0
    for rec in iter_records(path):
        if stop.is_set():
            return
        if rec.direction != RECV or rec.kind != BINARY:
            continue
        if rec.wall_ms < START or rec.wall_ms > END:
            continue
        n += 1
        engine.on_frame(rec.payload, rec.wall_ms, n)
        session.on_depth(depth_quotes(rec.payload))
        time.sleep(0)
        if n % 40 == 0:
            time.sleep(0.001)


def _recording() -> Path | None:
    path = settings.feed_recordings_dir / "2026-12-04.bin"
    return path if path.is_file() else None


async def _health_server() -> tuple[asyncio.AbstractServer, int]:
    from app.main import health

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await reader.read(4096)
        body = (await health()).model_dump_json().encode()
        head = (
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n"
            b"Connection: close\r\n\r\n" % len(body)
        )
        writer.write(head + body)
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    sockets = server.sockets or []
    port = sockets[0].getsockname()[1]
    return server, port


async def _ping(port: int, stop: asyncio.Event, hits: list[int], misses: list[int]) -> None:
    while not stop.is_set():
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 0.2)
            writer.write(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            await writer.drain()
            data = await asyncio.wait_for(reader.read(4096), 0.2)
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()
            if b"200" in data and b'"ok"' in data:
                hits.append(1)
            else:
                misses.append(1)
        except Exception:
            misses.append(1)
        await asyncio.sleep(0.05)


async def _measure(path: Path, *, scan: bool) -> tuple[float, int, int, float]:
    """Catch-up replays the recording on a worker. The loop does what a live frame did:
    list the snapshot folders (before) or read the cached index (after)."""
    import app.upstox.instruments as instruments

    reset_loop_lag()
    server, port = await _health_server()
    stop = asyncio.Event()
    hits: list[int] = []
    misses: list[int] = []
    ping = asyncio.create_task(_ping(port, stop, hits, misses))
    probe = asyncio.create_task(loop_lag_probe(0.05))
    thread_stop = threading.Event()
    worker = threading.Thread(target=_catch_up, args=(path, thread_stop), name="catch-up-replay", daemon=True)
    worker.start()
    base = settings.instruments_dir
    work_ms = 0.0
    try:
        while worker.is_alive():
            started = time.perf_counter()
            if scan:
                instruments._scan_snapshots(base)
            else:
                current_index(base)
            work_ms = max(work_ms, (time.perf_counter() - started) * 1000)
            await asyncio.sleep(0.05)
        await asyncio.sleep(0.2)
    finally:
        stop.set()
        thread_stop.set()
        worker.join(timeout=30)
        probe.cancel()
        ping.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await probe
        with contextlib.suppress(asyncio.CancelledError):
            await ping
        server.close()
        await server.wait_closed()
    return max_loop_lag_ms(), len(hits), len(misses), work_ms


def test_december_4_replay_keeps_the_loop_under_200ms() -> None:
    path = _recording()
    if path is None:
        pytest.skip("data/feed-recordings/2026-12-04.bin is not on this machine")
    logging.getLogger("tradeboss.live.engine").setLevel(logging.ERROR)
    refresh_snapshot_index(settings.instruments_dir)
    assert current_index(settings.instruments_dir) is not None
    started = time.perf_counter()
    before, _before_hits, _before_misses, before_work = asyncio.run(_measure(path, scan=True))
    import app.upstox.instruments as instruments

    scans = {"n": 0}
    real = instruments._scan_snapshots

    def counting(base: Path) -> tuple[list, list]:
        scans["n"] += 1
        return real(base)

    instruments._scan_snapshots = counting  # type: ignore[method-assign]
    try:
        after, hits, misses, after_work = asyncio.run(_measure(path, scan=False))
    finally:
        instruments._scan_snapshots = real  # type: ignore[method-assign]
    took = time.perf_counter() - started
    print(
        f"replay 09:15-14:10 loop lag before {before:.0f} ms (a folder listing took {before_work:.0f} ms), "
        f"after {after:.0f} ms (cached index {after_work:.1f} ms) in {took:.0f}s"
    )
    assert scans["n"] == 0
    assert hits > 0 and misses == 0
    assert after < 200, f"before {before:.0f} ms, after {after:.0f} ms"
