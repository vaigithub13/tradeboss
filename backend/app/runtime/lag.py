"""Event-loop lag shared with the scanner thread.

The probe runs on the asyncio loop. Scanner work runs on its own thread and calls
`pace` so a lag over 100 ms yields the GIL instead of stalling live ticks.
"""

from __future__ import annotations

import logging
import threading
import time
from pathlib import Path

log = logging.getLogger("tradeboss.loop")

_lock = threading.Lock()
_lag_ms = 0.0
_max_ms = 0.0
_last_log = 0.0
_last_yield = 0.0


def note_loop_lag(lag_ms: float) -> None:
    """Record one probe sample. Logs when the loop is late, and every new maximum."""
    global _lag_ms, _max_ms, _last_log
    lag_ms = max(0.0, float(lag_ms))
    with _lock:
        _lag_ms = lag_ms
        fresh_max = lag_ms > _max_ms + 1
        if fresh_max:
            _max_ms = lag_ms
    now = time.monotonic()
    if fresh_max and lag_ms >= 100:
        log.warning("event-loop lag %.0f ms (new max)", lag_ms)
        _last_log = now
    elif lag_ms >= 100 and now - _last_log >= 5:
        log.warning("event-loop lag %.0f ms", lag_ms)
        _last_log = now


def loop_lag_ms() -> float:
    with _lock:
        return _lag_ms


def max_loop_lag_ms() -> float:
    with _lock:
        return _max_ms


def reset_loop_lag() -> None:
    """Forget the recorded maximum. The replay check calls this before it measures."""
    global _lag_ms, _max_ms
    with _lock:
        _lag_ms = 0.0
        _max_ms = 0.0


def pace() -> None:
    """Give the event loop a turn. Sleep longer when it is already more than 100 ms behind."""
    global _last_yield
    now = time.perf_counter()
    if now - _last_yield < 0.05:
        return
    _last_yield = now
    lag = loop_lag_ms()
    if lag > 100:
        pause = min(0.2, lag / 1000)
        log.info("scanner yielded %.0f ms because event-loop lag was %.0f ms", pause * 1000, lag)
        time.sleep(pause)
    else:
        time.sleep(0)


#: a loop that has not woken for this long gets every thread's stack written to the stall file
STALL_DUMP_S = 2.0


async def loop_lag_probe(period: float = 0.1, stall_file: "Path | None" = None) -> None:
    """Sleep `period` and record how late the wake was. Cancelled with the app.

    With `stall_file`, a C-level watchdog (faulthandler) is re-armed on every wake; when the loop stalls for
    STALL_DUMP_S it appends all thread stacks to that file, even while some C call holds the GIL. That names the
    work that blocked the loop."""
    import asyncio
    import faulthandler

    handle = None
    if stall_file is not None:
        try:
            stall_file.parent.mkdir(parents=True, exist_ok=True)
            handle = stall_file.open("a", encoding="utf-8")
        except OSError as exc:
            log.warning("loop stall dump off: %s", exc)
    try:
        while True:
            if handle is not None:
                faulthandler.dump_traceback_later(STALL_DUMP_S, repeat=False, file=handle)
            started = time.perf_counter()
            await asyncio.sleep(period)
            late_ms = (time.perf_counter() - started - period) * 1000
            note_loop_lag(max(0.0, late_ms))
    finally:
        if handle is not None:
            faulthandler.cancel_dump_traceback_later()
            handle.close()


class timed:
    """`with timed("paper bars"):` logs the block when it held the loop for `warn_ms` or more."""

    def __init__(self, name: str, warn_ms: float = 150.0) -> None:
        self.name = name
        self.warn_ms = warn_ms
        self.started = 0.0

    def __enter__(self) -> "timed":
        self.started = time.perf_counter()
        return self

    def __exit__(self, *exc: object) -> None:
        took = (time.perf_counter() - self.started) * 1000
        if took >= self.warn_ms:
            log.warning("loop task %s took %.0f ms", self.name, took)
