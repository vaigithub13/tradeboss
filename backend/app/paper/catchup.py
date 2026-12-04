"""Feeding a paper session from a recorded feed: the same path the live service takes, one frame at a time.

Used to catch a session up to now (a Start in the middle of the day, or a restart), and by the replay tests.
A frame's depth quotes reach the session before the bars the frame closes, as they do live.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from app.data.sessions import session_window
from app.live.engine import EngineConfig, LiveEngine
from app.live.model import BarEvent
from app.live.recorder import RecordingCursor
from app.live.spreads.decode import depth_quotes
from app.paper.session import PaperSession
from app.upstox.instruments import NIFTY_INDEX_KEY, SENSEX_INDEX_KEY, VIX_KEY

#: exchange-final minutes only (and the intraday API's completed minutes fetched for a feed gap): the paper
#: strategy never sees a tick-built minute
PAPER_BAR_SOURCES = ("i1", "session_end", "official", "backfill")
_FO_PREFIX = {"NIFTY50": "NSE_FO|", "SENSEX": "BSE_FO|"}
_INDEX_FOR_SYMBOL = {"NIFTY50": NIFTY_INDEX_KEY, "SENSEX": SENSEX_INDEX_KEY}


class _Stop(Exception):
    pass


_replay_lock = threading.Lock()
_replay_depth = 0


def catching_up() -> bool:
    """True while a catch-up pass is replaying recorded frames (worker or the loop's continuation)."""
    return _replay_depth > 0


def bar_minute(ev: BarEvent) -> dict[str, Any]:
    b = ev.bar
    return {"time": b.time_s, "open": b.open, "high": b.high, "low": b.low, "close": b.close,
            "volume": b.volume or 0, "source": b.source}


class CatchUp:
    """One recording replayed into one session through one live engine, in passes. A paper Start runs the first
    pass in a worker thread while the feed goes on; `resume` then replays, on the event loop, the frames recorded
    in the meantime, with the same engine, so the session continues exactly as one pass would."""

    def __init__(self, path: Path, *, on_vix: Callable[[int, float], None] | None,
                 open_volume_baseline: str, until_ms: int | None) -> None:
        self.cursor = RecordingCursor(path)
        # the live engine's window, so a late Start on a Muhurat day rebuilds the same bars (no calendar: replays
        # keep the market_info rule)
        self.engine = LiveEngine(EngineConfig(open_volume_baseline=open_volume_baseline, window=session_window))  # type: ignore[arg-type]
        self.on_vix = on_vix
        self.until_ms = until_ms
        self.frames = 0

    def resume(self, session: PaperSession) -> int:
        """Replay the frames recorded since the last pass. Returns how many."""
        global _replay_depth
        with _replay_lock:
            _replay_depth += 1
        try:
            return self._resume(session)
        finally:
            with _replay_lock:
                _replay_depth -= 1

    def _resume(self, session: PaperSession) -> int:
        engine = self.engine
        index_key = _INDEX_FOR_SYMBOL.get(session.symbol, NIFTY_INDEX_KEY)
        fo_prefix = _FO_PREFIX.get(session.symbol, "NSE_FO|")
        done = 0
        for raw, wall in self.cursor.frames():
            if self.until_ms is not None and engine.current_ts >= self.until_ms:
                self.cursor.offset = self.cursor.last_start  # not replayed: give it back
                break
            self.frames += 1
            done += 1
            engine.on_frame(raw, wall, self.frames)
            session.on_depth(depth_quotes(raw))
            for ev in engine.take_events():
                if ev.key == VIX_KEY and self.on_vix is not None:
                    self.on_vix(ev.bar.time_s, ev.bar.close)
                elif ev.key == index_key and ev.bar.source in PAPER_BAR_SOURCES:
                    session.on_index_minute(bar_minute(ev), now_ms=engine.current_ts)
                elif ev.key.startswith(fo_prefix) and ev.bar.source in PAPER_BAR_SOURCES:
                    session.on_option_minute(ev.key, bar_minute(ev), now_ms=engine.current_ts)
            if engine.current_ts > 0:
                if index_key in engine.ticked:
                    session.on_index_tick(engine.ticked[index_key], now_ms=engine.current_ts)
                for key, ltp in engine.ticked.items():
                    if key.startswith(fo_prefix):
                        session.on_option_tick(key, ltp, now_ms=engine.current_ts)
                session.on_clock(engine.current_ts)
            # A full-speed replay holds the GIL long enough to stall /api/health.
            # sleep(0) lets other threads run; a short pause every few dozen frames keeps a
            # busy machine from pushing the probe past 200 ms.
            time.sleep(0)
            if done % 40 == 0:
                time.sleep(0.001)
        return done


def replay_into(
    session: PaperSession,
    path: Path,
    *,
    on_vix: Callable[[int, float], None] | None = None,
    open_volume_baseline: str = "pre_open_inclusive",
    until_ms: int | None = None,
) -> CatchUp:
    """Run the recording through a fresh live engine into `session`. With `until_ms`, stop before the first
    frame that is past that exchange time. Returns the catch-up, whose `resume` replays what was recorded later."""
    catch_up = CatchUp(path, on_vix=on_vix, open_volume_baseline=open_volume_baseline, until_ms=until_ms)
    catch_up.resume(session)
    return catch_up
