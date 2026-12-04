"""LiveService: wires connection -> recorder -> engine -> overlay/persistence -> hub.

Threading model: everything that touches the engine runs on the asyncio loop thread (frames,
backfill results) under `_elock`; blocking work (HTTP, Parquet I/O, indicator maths) runs in worker
threads and hands its result back to the loop. The reconcile applies its result under `_elock` too.

The local clock is only used to schedule (connect window, reconcile time, retries, the badge's
"seconds since last tick"). Bars use exchange time only (see engine.py / builder.py).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import threading
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import date, datetime, time as dtime
from pathlib import Path
from typing import Any

from app.data.history import symbol_dir_name
from app.data.sessions import session_window
from app.data.store import CandleStore, SymbolNotFound, set_overlay
from app.live.backfill import fetch_backfill
from app.live.connection import (
    ConnectionLock,
    ConnectWindow,
    FeedConnection,
    State,
    authorize_feed,
    default_connector,
    wall_ms,
)
from app.live.engine import BackfillRequest, EngineConfig, LiveEngine
from app.live.frames import OPENISH_STATUSES
from app.live.hub import LiveHub
from app.live.minutelog import append_jsonl, minutes_path, read_phase, write_minute_log
from app.live.model import IST, Bar, BarEvent, ist_date
from app.runtime.lag import timed
from app.live.overlay import LiveOverlay
from app.live.persist import ReconcileState, is_stored, upsert_bars
from app.live.reconcile import reconcile_missed, reconcile_today
from app.live.recorder import BINARY, RECV, SENT, Recorder, recording_path
from app.live.ticks import FuturesTickRecorder, future_keys
from app.live.session_days import listed_session
from app.options.history import OptionHistoryStore, capture_session
from app.paper.catchup import PAPER_BAR_SOURCES, bar_minute, catching_up, replay_into
from app.paper.desk import SLOTS, PaperDesk
from app.paper.expiry_slot import ExpiryStraddleSlot
from app.paper.live import PaperError, PaperRunner, session_factory
from app.paper.pricing import VixSeries
from app.upstox.instruments import NIFTY_INDEX_KEY, SENSEX_INDEX_KEY, VIX_KEY, current_index

log = logging.getLogger("tradeboss.live.service")


def symbols_dirtied_by(
    updated: set[str],
    *,
    future_dir: str | None,
    index_dir: str = "NIFTY50",
    vix_dir: str | None = None,
    sensex_future_dir: str | None = None,
    sensex_dir: str = "SENSEX",
) -> set[str]:
    """A tick on the front future also refreshes the index chart (futures-volume VWAP).
    A VIX tick refreshes the Nifty chart too. Sensex futures dirties the Sensex chart only."""
    out = set(updated)
    if future_dir and future_dir in updated:
        out.add(index_dir)
    if vix_dir and vix_dir in updated:
        out.add(index_dir)
    if sensex_future_dir and sensex_future_dir in updated:
        out.add(sensex_dir)
    return out

STALE_AFTER_S = 15.0
PAPER_SYMBOL = "NIFTY50"  # legacy default; reconcile_check now uses each slot's own chart symbol
MAX_SUBSCRIPTIONS = 12
_PAPER_INDEX_KEYS = (NIFTY_INDEX_KEY, SENSEX_INDEX_KEY)
_PAPER_FO_PREFIXES = ("NSE_FO|", "BSE_FO|")
BACKFILL_RETRY_S = 15.0
BACKFILL_WITHHOLD_MAX_S = 60.0
BACKFILL_WARN_EVERY_S = 60.0
RECONCILE_RETRY_S = 300.0
REST_STATUS_EVERY_S = 60.0
MAINTENANCE_EVERY_S = 5.0

#: statuses the feed's market_info uses for "the market is (about to be) trading"
MARKET_SEGMENTS = ("NSE_EQ", "NSE_FO", "NSE_INDEX", "BSE_FO", "BSE_INDEX")


def badge_state(conn_state: str, market_open: bool | None, since_last_tick_s: float | None) -> str:
    """live | stale | reconnecting | closed | auth_failed | locked | disabled"""
    if conn_state in ("disabled", "auth_failed"):
        return conn_state
    if conn_state == "locked_elsewhere":
        return "locked"
    if conn_state in ("connecting", "reconnecting"):
        return "reconnecting"
    if conn_state == "live":
        if market_open is False:
            return "closed"
        if since_last_tick_s is None or since_last_tick_s > STALE_AFTER_S:
            return "stale" if market_open else "live"  # a quiet pre-open is not "stale"
        return "live"
    return "closed"  # off / closed


@dataclass
class LiveConfig:
    candles_dir: Path
    recordings_dir: Path
    state_dir: Path
    instruments_dir: Path
    open_volume_baseline: str = "pre_open_inclusive"
    connect_start: str = "08:55"
    connect_end: str = "16:10"
    record_start: str = "09:00"
    record_end: str = "16:05"
    reconcile_at: str = "15:45"
    reconcile_until: str = "16:30"
    default_sessions: tuple[str, ...] = ("normal", "weekend_full")
    # Production wiring (build_service) appends Sensex when sensex_live_enabled; tests stay Nifty-only unless they opt in.
    base_keys: tuple[str, ...] = (NIFTY_INDEX_KEY, VIX_KEY)
    sensex_live_enabled: bool = False
    spread_recorder_enabled: bool = False
    spreads_dir: Path | None = None
    #: front Nifty (and Sensex when live) futures ticks -> data/ticks/<SYMBOL>/<day>.parquet; off in tests by default
    tick_recorder_enabled: bool = False
    ticks_dir: Path | None = None
    paper_dir: Path | None = None
    #: after the reconcile, the nearest weekly's options (ATM +/- 5 over the day's range) go here; None = off
    option_history_dir: Path | None = None
    #: our calendar: a session opens on a listed day, or on real in-session trades (with a warning)
    listed: Callable[[date], bool] | None = listed_session
    #: the day's session window (Muhurat has its own): builders, gaps, backfill and the session end use it
    window: Callable[[date], tuple[int, int]] | None = session_window


def _hhmm(s: str) -> dtime:
    h, m = s.split(":")
    return dtime(int(h), int(m))


@dataclass
class _Flags:
    reconciled_day: date | None = None
    historical_ran_on: date | None = None
    next_reconcile_try: float = 0.0
    next_rest_poll: float = 0.0
    rest_status: dict[str, Any] | None = None
    close_log_written: bool = False
    options_captured_day: date | None = None


class LiveService:
    def __init__(
        self,
        cfg: LiveConfig,
        store: CandleStore,
        *,
        client_factory: Callable[[], Any | None],
        authorize: Callable[[], str] | None = None,
        connector: Callable[[str], Any] = default_connector,
        now_ms: Callable[[], int] = wall_ms,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        enabled: bool = True,
    ) -> None:
        self.cfg = cfg
        self.store = store
        self.client_factory = client_factory
        self.now_ms = now_ms
        self.sleep = sleep
        self.enabled = enabled
        self.overlay = LiveOverlay()
        self.engine = LiveEngine(EngineConfig(open_volume_baseline=cfg.open_volume_baseline, listed=cfg.listed, window=cfg.window))  # type: ignore[arg-type]
        self.recorder = Recorder(cfg.recordings_dir, window_start=cfg.record_start, window_end=cfg.record_end,
                                 listed=cfg.listed)
        self.state = ReconcileState(cfg.state_dir)
        self._elock = threading.RLock()
        self._flags = _Flags()
        self._tasks: list[asyncio.Task[Any]] = []
        self._inflight: set[str] = set()
        self._last_attempt: dict[str, float] = {}
        self._first_requested: dict[str, float] = {}
        self._missing_warned_at: dict[str, float] = {}
        self._key_cache: dict[str, str | None] = {}
        self._close_records: list[dict] | None = None
        self.hub = LiveHub(
            store,
            self.status,
            lambda: cfg.default_sessions,
            volume_known=self._volume_known,
            on_views_changed=self.refresh_subscriptions,
        )
        self._spreads = None
        self.ticks: FuturesTickRecorder | None = (
            FuturesTickRecorder(cfg.ticks_dir or (cfg.state_dir.parent / "ticks")) if cfg.tick_recorder_enabled else None
        )
        self._refused_logged: tuple[str, ...] = ()  # the option keys the cap refused, as last logged
        #: contracts of open real (assist) trades: held on the feed like paper's own, so the LTP keeps moving
        self.assist_keys: frozenset[str] = frozenset()
        self._day_files_closed = False
        self.vix = VixSeries()
        paper_base = cfg.paper_dir or (cfg.state_dir.parent / "paper")
        # two strategies at once (slot 1 keeps data/paper/), each with its own session, position and P&L
        self.paper = PaperDesk({
            slot: PaperRunner(
                PaperDesk.slot_dir(paper_base, slot),
                session_factory(cfg.instruments_dir, self.vix, store),
                on_wanted=self.refresh_subscriptions,
                catch_up=self._paper_catch_up,
            )
            for slot in SLOTS
        })
        self.expiry_slot = ExpiryStraddleSlot(
            PaperDesk.slot_dir(paper_base, ExpiryStraddleSlot.SLOT),
            instruments=lambda: current_index(cfg.instruments_dir),
            on_wanted=self.refresh_subscriptions,
        )
        self.connection = FeedConnection(
            authorize=authorize or (lambda: authorize_feed(_token())),
            on_frame=self._on_frame,
            on_sent=lambda frame, wall: self.recorder.write(SENT, BINARY, frame, wall),
            on_disconnect=self._on_disconnect,
            market_closed=self._market_closed,
            market_open=lambda: self.market_open() is not False,
            lock=ConnectionLock(cfg.state_dir / "feed.lock"),
            window=ConnectWindow.parse(cfg.connect_start, cfg.connect_end),
            connector=connector,
            now_ms=now_ms,
        )

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        set_overlay(self.overlay.rows)
        self._tasks = [asyncio.create_task(self.hub.run(), name="live-hub")]  # status works even when the feed is off
        if not self.enabled:
            return
        # The server answers at once: the paper catch-up (it replays the day's recording) runs in the background.
        self._resume_expiry_slot()
        self._tasks.append(asyncio.create_task(self._resume_paper_async(), name="paper-resume"))
        if self.ticks is not None:
            self.ticks.start()
        self.refresh_subscriptions()
        self._tasks += [
            asyncio.create_task(self.connection.run(), name="live-feed"),
            asyncio.create_task(self._maintenance(), name="live-maintenance"),
            asyncio.create_task(self._startup_reconcile(), name="live-missed-reconcile"),
        ]

    async def stop(self) -> None:
        self.connection.stop()
        for t in self._tasks:
            t.cancel()
        for t in self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await t
        self._tasks = []
        if self.connection.lock is not None:
            self.connection.lock.release()
        self.recorder.close()
        if self.ticks is not None:
            try:
                await asyncio.to_thread(self.ticks.stop)
            except Exception as exc:  # noqa: BLE001 - shutdown goes on
                log.error("tick recorder stop failed: %s", exc)
        self.close_day_files()
        set_overlay(None)

    def close_day_files(self) -> None:
        """On the way out: the spread report and the paper day file. Once only; called by `stop` and by the exit
        hook, which still runs when a second Ctrl+C makes uvicorn skip the app's shutdown."""
        if self._day_files_closed:
            return
        self._day_files_closed = True
        local = datetime.fromtimestamp(self.now_ms() / 1000, IST)
        if (self.engine.day == local.date() and local.time() < _hhmm(self.cfg.reconcile_at)
                and self._flags.reconciled_day != local.date()):
            log.warning(
                "backend stopped at %s, before %s: today's reconcile, the paper end-of-day check and the full-day "
                "spread report will not run unless the backend is started again before %s",
                local.strftime("%H:%M"), self.cfg.reconcile_at, self.cfg.reconcile_until,
            )
        for name, step in (
            ("spread report", self._close_spreads),
            ("paper day file", self.paper.flush),
            ("expiry straddle", self.expiry_slot.flush),
        ):
            try:
                step()
            except Exception as exc:  # noqa: BLE001 - one failure must not stop the other
                log.error("%s on shutdown failed: %s: %s", name, type(exc).__name__, exc)

    # ------------------------------------------------------------------ feed callbacks (loop thread)
    def _on_frame(self, raw: bytes, wall: int) -> None:
        try:
            self.recorder.write(RECV, BINARY, raw, wall)
        except OSError as exc:  # a full disk must not stop the live view
            log.error("recorder write failed: %s", exc)
        if self.ticks is not None:
            try:
                self.ticks.offer(raw, wall)  # a queue put; parsing and writes happen on the recorder's own thread
            except Exception:  # noqa: BLE001 - the futures tick recorder must never stop the feed
                pass
        self.paper.on_depth(raw)  # before the engine: a bar this frame closes sees this frame's quotes
        with self._elock, timed("engine frame", warn_ms=150):
            self.engine.on_frame(raw, wall)
            now_ms = self.engine.current_ts
            index_ticks = {k: self.engine.ticked[k] for k in _PAPER_INDEX_KEYS if k in self.engine.ticked}
            option_prices = {
                k: v for k, v in self.engine.ticked.items() if k.startswith(_PAPER_FO_PREFIXES)
            }
        with timed("drain", warn_ms=150):
            self._drain()
        if now_ms > 0:
            for index_key, index_price in index_ticks.items():
                # stop orders fire on the live index price; desk routes by slot symbol
                self.paper.on_index_tick(index_price, now_ms=now_ms, index_key=index_key)
            for key, ltp in option_prices.items():
                self.paper.on_option_tick(key, ltp, now_ms=now_ms)  # premium exits on the contract's traded price
            with timed("paper clock", warn_ms=150):
                self.paper.on_clock(now_ms)  # 15:15:00 square-off at this frame's quote (exchange time)
            self._drive_expiry(now_ms, index_ticks, option_prices)
        self._record_spreads(raw)

    def _on_disconnect(self) -> None:
        with self._elock:
            self.engine.on_disconnect()

    def _market_closed(self) -> bool:
        return self.market_open() is False

    def market_open(self) -> bool | None:
        seg = {k: v for k, v in self.engine.segments.items() if k in MARKET_SEGMENTS}
        if not seg:
            return None
        return any(v in OPENISH_STATUSES for v in seg.values())

    def _drain(self) -> None:
        """Move engine output to the overlay / hub / background jobs."""
        with self._elock:
            events = self.engine.take_events()
            diffs = self.engine.take_diffs()
            requests = self.engine.take_backfill_requests()
            finished = self.engine.take_finished()
            day = self.engine.day
        if events:
            with timed("paper bars", warn_ms=150):
                self._feed_paper(events)
            by_dir: dict[str, list[Bar]] = {}
            for ev in events:
                by_dir.setdefault(symbol_dir_name(ev.key), []).append(ev.bar)
            for d, bars in by_dir.items():
                self.overlay.upsert(d, bars)
            idx = current_index(self.cfg.instruments_dir)
            fut = idx.front_future() if idx is not None else None
            sx_fut = idx.front_future(underlying_key=SENSEX_INDEX_KEY) if idx is not None else None
            future_dir = symbol_dir_name(fut.key) if fut is not None else None
            sensex_future_dir = symbol_dir_name(sx_fut.key) if sx_fut is not None else None
            self.hub.mark_dirty(
                symbols_dirtied_by(
                    set(by_dir),
                    future_dir=future_dir,
                    vix_dir=symbol_dir_name(VIX_KEY),
                    sensex_future_dir=sensex_future_dir,
                )
            )
        if diffs and day is not None:
            append_jsonl(self.cfg.recordings_dir / f"{day.isoformat()}.overwrites.jsonl", [x.as_dict() for x in diffs])
        for req in requests:
            self._spawn_backfill(req)
        for d, key in finished:
            asyncio.get_running_loop().create_task(self._persist(d, key))

    def _resume_paper(self) -> None:
        """A restart: a strategy that was running today starts again (warm, catch up, resume its position)."""
        try:
            if self.paper.resume_if_running(ist_date(self.now_ms())):
                log.info("resumed the paper strategy for today from its day file")
        except PaperError as exc:
            log.warning("paper strategy not resumed: %s", exc)
        self._resume_expiry_slot()

    async def _resume_paper_async(self) -> None:
        """`_resume_paper` without holding up the start: each slot's catch-up runs in a worker thread."""
        try:
            if await self.paper.resume_if_running_async(ist_date(self.now_ms())):
                log.info("resumed the paper strategy for today from its day file (background catch-up done)")
        except PaperError as exc:
            log.warning("paper strategy not resumed: %s", exc)
        except Exception:  # noqa: BLE001 - the feed goes on
            log.exception("paper resume failed")

    def _resume_expiry_slot(self) -> None:
        """Slot 9 only reads its day file: cheap, so it stays on the start path."""
        try:
            if self.expiry_slot.resume(ist_date(self.now_ms())):
                log.info("resumed expiry straddle slot 9 from its day file")
        except Exception:
            log.exception("expiry straddle slot not resumed")

    def _paper_catch_up(self, session: Any, day: date) -> Any:
        """Bring a paper session up to now from today's recorded frames: the bars it has not decided yet trade,
        with the quotes that were on the feed at each bar. Without a recording, the saved bars rebuild the state.
        May run in a worker thread (a Start from the API); the returned catch-up's `resume`, called on the loop,
        replays the frames recorded in the meantime."""
        path = recording_path(self.cfg.recordings_dir, day)
        if not path.exists():
            if session.resume_after is not None:
                session.resume_state(session.shown)
            return None
        return replay_into(session, path, on_vix=self.vix.add, open_volume_baseline=self.cfg.open_volume_baseline)

    def _feed_paper(self, events: list[BarEvent]) -> None:
        """VIX feeds the model fallback; exchange-final index minutes feed matching paper slots; exchange-final
        option minutes (NSE_FO and BSE_FO) are read against paper's ticks (shadow exits)."""
        for ev in events:
            if ev.key == VIX_KEY:
                self.vix.add(ev.bar.time_s, ev.bar.close)
            elif ev.key.startswith(_PAPER_FO_PREFIXES) and ev.bar.source in PAPER_BAR_SOURCES:
                self.paper.on_option_minute(ev.key, bar_minute(ev), now_ms=self.engine.current_ts)
            elif ev.key in _PAPER_INDEX_KEYS and ev.bar.source in PAPER_BAR_SOURCES:
                b = ev.bar
                self.paper.on_index_bar(
                    {"time": b.time_s, "open": b.open, "high": b.high, "low": b.low, "close": b.close,
                     "volume": b.volume or 0, "source": b.source},
                    now_ms=self.engine.current_ts,
                    index_key=ev.key,
                )

    def _resend_index_to_paper(self, key: str) -> None:
        """After a backfill (or a release) of an index: every final minute of the day goes to matching paper slots.
        The engine re-sends only its last two bars, and minutes that arrived while the index was withheld were never
        sent; paper ignores the ones it already has and rebuilds the bars the gap left short."""
        if key not in _PAPER_INDEX_KEYS:
            return
        with self._elock:
            minutes = [b for b in self.engine.bars(key) if b.source in PAPER_BAR_SOURCES]
            now_ms = self.engine.current_ts
        for b in minutes:
            self.paper.on_index_bar(
                {"time": b.time_s, "open": b.open, "high": b.high, "low": b.low, "close": b.close,
                 "volume": b.volume or 0, "source": b.source},
                now_ms=now_ms,
                index_key=key,
            )

    def _sync_key(self, key: str) -> None:
        """Replace the overlay for `key` with everything the engine has (after backfill / release)."""
        with self._elock:
            bars = self.engine.bars(key)
        d = symbol_dir_name(key)
        self.overlay.replace(d, bars)
        self.hub.mark_dirty({d})

    # ------------------------------------------------------------------ backfill
    def _spawn_backfill(self, req: BackfillRequest) -> None:
        loop = asyncio.get_running_loop()
        self._first_requested.setdefault(req.key, loop.time())
        if req.key in self._inflight:
            return
        self._inflight.add(req.key)
        loop.create_task(self._backfill(req))

    async def _backfill(self, req: BackfillRequest) -> None:
        loop = asyncio.get_running_loop()
        self._last_attempt[req.key] = loop.time()
        try:
            client = self.client_factory()
            if client is None:
                log.warning("backfill %s skipped: no Upstox token", req.key)
                return
            bars = await asyncio.to_thread(fetch_backfill, client, req.key, req.day, req.first_minute, req.last_minute)
            with self._elock:
                self.engine.apply_backfill(req.key, bars)
            self._drain()
            self._resend_index_to_paper(req.key)
            self._sync_key(req.key)
            await self.hub.broadcast_reload({symbol_dir_name(req.key)})
            log.info("backfilled %s: %d bars for %d..%d", req.key, len(bars), req.first_minute, req.last_minute)
        except Exception as exc:  # noqa: BLE001 - retried by the maintenance loop
            log.warning("backfill %s failed: %s: %s", req.key, type(exc).__name__, exc)
        finally:
            self._inflight.discard(req.key)
            with self._elock:
                still = any(r.key == req.key for r in self.engine.outstanding_backfills())
            if not still:
                self._first_requested.pop(req.key, None)

    # ------------------------------------------------------------------ persistence at session end
    async def _persist(self, day: date, key: str) -> None:
        try:
            with self._elock:
                bars = self.engine.bars(key, include_withheld=True)
            if is_stored(self.cfg.candles_dir, key):
                keep_oi = "_FO" in key.split("|", 1)[0]
                n = await asyncio.to_thread(upsert_bars, self.cfg.candles_dir, key, bars, keep_oi=keep_oi)
                self.state.mark(day, key)
                log.info("persisted %d live bars of %s for %s (unreconciled until the official fetch)", n, key, day)
            self._sync_key(key)
        except Exception as exc:  # noqa: BLE001
            log.error("persisting %s failed: %s: %s", key, type(exc).__name__, exc)
        self._maybe_write_close_log()

    def _maybe_write_close_log(self) -> None:
        with self._elock:
            builders = list(self.engine.builders.values())
            if not builders or not all(b.ended for b in builders) or self._flags.close_log_written:
                return
            self._close_records = self.engine.minute_records()
            summary = self.engine.daily_summary()
            day = self.engine.day
        assert day is not None
        self._flags.close_log_written = True
        write_minute_log(minutes_path(self.cfg.recordings_dir, day.isoformat()), close=self._close_records, reconciled=None, summary=summary)
        self.paper.finish_day()

    # ------------------------------------------------------------------ reconcile
    async def reconcile_now(self) -> list:
        """The 15:45 job (also callable by hand). Ends the session first, then fetches official bars."""
        client = self.client_factory()
        if client is None:
            log.warning("reconcile skipped: no Upstox token")
            return []
        with self._elock:
            self.engine.end_day()
            day = self.engine.day
        self._close_spreads()  # the day's spread report; a backend left running past the close never stops
        self._drain()
        await asyncio.sleep(0)
        if day is None:
            return []
        extra = self.subscription_keys()
        reports = await asyncio.to_thread(
            reconcile_today, self.engine, client,
            candles_dir=self.cfg.candles_dir, log_dir=self.cfg.recordings_dir, state=self.state,
            extra_keys=extra, engine_lock=self._elock, keep=self.reconciles,
        )  # fmt: skip
        for r in reports:
            if r.ok:
                self._sync_key(r.key)
        self._maybe_write_close_log()
        with self._elock:
            records, summary = self.engine.minute_records(), self.engine.daily_summary()
        log_path = minutes_path(self.cfg.recordings_dir, day.isoformat())
        close = self._close_records if self._close_records is not None else read_phase(log_path, "close")
        write_minute_log(log_path, close=close, reconciled=records, summary=summary)
        await self.hub.broadcast_reload({symbol_dir_name(r.key) for r in reports if r.ok})
        if reports and all(r.ok for r in reports):
            self._flags.reconciled_day = day
            # the day's option bars first, so the paper check prices the backtest (and its premium exits) from them
            await self.capture_options(day)
            tapes: dict[str, Any] = {}
            if self.cfg.option_history_dir is not None:
                tapes["NIFTY50"] = OptionHistoryStore(self.cfg.option_history_dir, underlying="NIFTY")
                tapes["SENSEX"] = OptionHistoryStore(self.cfg.option_history_dir, underlying="SENSEX")
            self.paper.reconcile_check(self.store, day=day, tapes=tapes or None)
        return reports

    async def capture_options(self, day: date) -> dict[str, Any] | None:
        """After the close, once a day: nearest weekly 1m option bars (Nifty + Sensex), ATM +/- 5 over each
        index's day range, into the option store so paper-vs-backtest can price from stored bars when available."""
        if self.cfg.option_history_dir is None or self._flags.options_captured_day == day:
            return None
        client = self.client_factory()
        index = current_index(self.cfg.instruments_dir)
        if client is None or index is None:
            log.warning("option capture for %s skipped: %s", day,
                        "no Upstox token" if client is None else "no instrument snapshot")
            return None
        results: list[dict[str, Any]] = []
        for chart_symbol, index_key, underlying in (
            ("NIFTY50", NIFTY_INDEX_KEY, "NIFTY"),
            ("SENSEX", SENSEX_INDEX_KEY, "SENSEX"),
        ):
            with self._elock:
                bars = self.engine.bars(index_key, include_withheld=True)
            if not bars:
                log.warning("option capture %s %s skipped: no index bars", day, underlying)
                continue
            day_range = (min(b.low for b in bars), max(b.high for b in bars))
            try:
                result = await asyncio.to_thread(
                    capture_session, day, day_range, client=client, instruments=index,
                    store=OptionHistoryStore(self.cfg.option_history_dir, underlying=underlying),
                    today=day, underlying=underlying,
                )
            except Exception as exc:  # noqa: BLE001 - the script can be run by hand
                log.warning("option capture %s %s failed: %s: %s", day, underlying, type(exc).__name__, exc)
                continue
            results.append(result)
            level = logging.WARNING if result["failed"] or result["empty"] else logging.INFO
            log.log(level, "option capture %s %s: expiry %s, %d strikes, %d stored, %d empty, %d failed",
                    day, underlying, result["expiry"], len(result["strikes"]), result["fetched"],
                    result["empty"], result["failed"])
        self._flags.options_captured_day = day
        return results[0] if results else None

    async def _startup_reconcile(self) -> None:
        client = self.client_factory()
        if client is None or not self.state.not_final():
            return
        today = datetime.fromtimestamp(self.now_ms() / 1000, IST).date()
        try:
            reports = await asyncio.to_thread(
                reconcile_missed, client,
                candles_dir=self.cfg.candles_dir, log_dir=self.cfg.recordings_dir, state=self.state, today=today,
            )  # fmt: skip
            log.info("startup historical reconcile: %d instrument-days, %d ok", len(reports), sum(r.ok for r in reports))
            await self.hub.broadcast_reload(None)
        except Exception as exc:  # noqa: BLE001
            log.warning("startup reconcile failed: %s: %s", type(exc).__name__, exc)

    # ------------------------------------------------------------------ maintenance loop
    async def _maintenance(self) -> None:
        while True:
            try:
                await self.maintenance_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.error("live maintenance error: %s: %s", type(exc).__name__, exc)
            await self.sleep(MAINTENANCE_EVERY_S)

    async def maintenance_once(self) -> None:
        loop = asyncio.get_running_loop()
        now = loop.time()
        # 1. retry unfinished backfills; stop withholding instruments that have waited too long
        with self._elock:
            outstanding = self.engine.outstanding_backfills()
        for req in outstanding:
            if req.key in self._inflight:
                continue
            waited = now - self._first_requested.get(req.key, now)
            if waited >= BACKFILL_WITHHOLD_MAX_S and not self.engine.publishable(req.key):
                with self._elock:
                    self.engine.release(req.key)
                self._drain()
                self._resend_index_to_paper(req.key)
                self._sync_key(req.key)
                self._warn_backfill_missing(req.key, waited, now)
            if now - self._last_attempt.get(req.key, -1e9) >= BACKFILL_RETRY_S:
                self._spawn_backfill(req)
        # 2. the 15:45 reconcile (retry until 16:30)
        local = datetime.fromtimestamp(self.now_ms() / 1000, IST)
        t = local.time()
        if (
            _hhmm(self.cfg.reconcile_at) <= t < _hhmm(self.cfg.reconcile_until)
            and self.engine.day == local.date()
            and self._flags.reconciled_day != local.date()
            and now >= self._flags.next_reconcile_try
            and self._session_today()
        ):
            self._flags.next_reconcile_try = now + RECONCILE_RETRY_S
            await self.reconcile_now()
        # 2b. 09:00 historical pass for every day that is not yet final (also runs on startup)
        if dtime(9, 0) <= t < dtime(9, 5) and self._flags.historical_ran_on != local.date() and self.state.not_final():
            self._flags.historical_ran_on = local.date()
            await self._startup_reconcile()
        # 3. REST market status as a second source (informational)
        if now >= self._flags.next_rest_poll and self.connection.window.contains(self.now_ms()):
            self._flags.next_rest_poll = now + REST_STATUS_EVERY_S
            client = self.client_factory()
            if client is not None:
                with contextlib.suppress(Exception):
                    self._flags.rest_status = await asyncio.to_thread(client.market_status, "NSE")
        # 4. instrument roll (front future changes) etc.
        if self._spreads is not None:
            self._spreads.flush()
        self.refresh_subscriptions()
        # 5. futures ticks: earlier days' JSONL, and today's after 16:35, become Parquet (off the loop thread)
        if self.ticks is not None:
            await asyncio.to_thread(self.ticks.compact_due, local)

    def _warn_backfill_missing(self, key: str, waited: float, now: float) -> None:
        """At most once a minute per instrument (an unanswered gap is released and withheld again every pass)."""
        if now - self._missing_warned_at.get(key, -1e9) < BACKFILL_WARN_EVERY_S:
            return
        self._missing_warned_at[key] = now
        log.warning("backfill for %s still missing after %.0fs: showing live bars, gap stays marked", key, waited)

    def _session_today(self) -> bool:
        """A listed day, or an unlisted one whose real trades opened a session. Otherwise no 15:45 reconcile."""
        with self._elock:
            day = self.engine.day
            if day is not None and (self.cfg.listed is None or self.cfg.listed(day)):
                return True
            return self.engine.trading_today()

    # ------------------------------------------------------------------ subscriptions
    def key_for_symbol(self, symbol: str) -> str | None:
        if symbol in self._key_cache:
            return self._key_cache[symbol]
        key: str | None = None
        if symbol == symbol_dir_name(NIFTY_INDEX_KEY):
            key = NIFTY_INDEX_KEY
        elif symbol == symbol_dir_name(SENSEX_INDEX_KEY):
            key = SENSEX_INDEX_KEY
        else:
            with contextlib.suppress(SymbolNotFound, OSError):
                k = self.store.meta(symbol).instrument.get("instrument_key")
                key = str(k) if k else None
        self._key_cache[symbol] = key
        return key

    def reconciles(self, key: str) -> bool:
        """A chart key, or a symbol with stored candles. Contracts subscribed only for their depth (the spread
        recorder's set, paper quotes) have no candles of their own and are left out of the reconcile."""
        return key in self._chart_keys() or is_stored(self.cfg.candles_dir, key)

    def _chart_keys(self) -> list[str]:
        """Nifty (+ VIX + Nifty fut) first, then Sensex (+ Sensex fut) when enabled, then watched symbols.
        Cap is 12 chart keys so paper option keys (OPTION_CAP=40) are never crowded out."""
        keys: list[str] = []
        for k in self.cfg.base_keys:
            if k == SENSEX_INDEX_KEY and not self.cfg.sensex_live_enabled:
                continue
            keys.append(k)
        idx = current_index(self.cfg.instruments_dir)
        if idx is not None:
            fut = idx.front_future()
            if fut is not None:
                keys.append(fut.key)
            if self.cfg.sensex_live_enabled:
                sx = idx.front_future(underlying_key=SENSEX_INDEX_KEY)
                if sx is not None:
                    keys.append(sx.key)
        for sym in sorted(self.hub.watched_symbols()):
            k = self.key_for_symbol(sym)
            if k:
                keys.append(k)
        return list(dict.fromkeys(keys))[:MAX_SUBSCRIPTIONS]

    def subscription_keys(self) -> list[str]:
        """Chart keys, then option keys in priority order: the contracts paper holds, each slot's current ATM
        call and put, then the spread recorder's ATM+-2 set. A key the option cap refuses is logged once per set."""
        from app.live.spreads.keys import compose_keys, order_option_keys

        chart = self._chart_keys()
        spread = self._spread_session().keys() if self.cfg.spread_recorder_enabled else []
        held = set(self.paper.held_keys()) | set(getattr(self, "assist_keys", ()))
        slot = getattr(self, "expiry_slot", None)
        if slot is not None:
            held |= set(slot.wanted_keys())
        options = order_option_keys(held, self.paper.atm_keys(), spread)
        scanner = self._scanner_keys()
        if not options and not scanner:
            return chart
        keys = compose_keys(chart, options, enabled=bool(options), scanner=scanner)
        taken = set(keys)
        refused = tuple(k for k in options if k not in taken)
        if refused and refused != self._refused_logged:
            log.warning("option cap refused %d option keys: %s", len(refused), ", ".join(refused))
        self._refused_logged = refused
        return keys

    def _drive_expiry(self, now_ms: int, index_ticks: dict[str, float], option_prices: dict[str, float]) -> None:
        """Slot 9 sees Nifty spot and option LTPs on this connection. A failure stays off the other slots."""
        slot = getattr(self, "expiry_slot", None)
        if slot is None:
            return
        try:
            slot.on_frame(now_ms, spot=index_ticks.get(NIFTY_INDEX_KEY), quotes=option_prices)
        except Exception:
            log.exception("expiry straddle slot")

    def _scanner_keys(self) -> list[str]:
        """Stocks for the scanner. Missing source means the options desk is unchanged."""
        fn = getattr(self, "scanner_key_source", None)
        if fn is None:
            return []
        try:
            return [str(key) for key in fn()]
        except Exception:
            log.exception("scanner keys")
            return []

    def _spread_session(self):
        if self._spreads is None:
            from app.live.spreads.session import SpreadSession
            from app.live.spreads.select import Contract
            from app.upstox.instruments import current_index as load_index

            listed_cache: dict[tuple[int, object], list] = {}

            def listed(expiry):
                idx = load_index(self.cfg.instruments_dir)
                if idx is None:
                    return []
                key = (id(idx), expiry)
                hit = listed_cache.get(key)
                if hit is None:
                    hit = [
                        Contract(i.key, float(i.strike), i.instrument_type, i.expiry)
                        for i in idx.instruments
                        if i.kind == "option" and i.expiry == expiry and i.strike is not None and i.instrument_type in ("CE", "PE")
                    ]
                    listed_cache[key] = hit
                return hit

            directory = self.cfg.spreads_dir or (self.cfg.state_dir.parent / "spreads")
            self._spreads = SpreadSession(directory, listed)
        return self._spreads

    def _record_spreads(self, raw: bytes) -> None:
        if not self.cfg.spread_recorder_enabled:
            return
        session = self._spread_session()
        before = session.keys()
        session.on_frame(raw, market_open=self.market_open() is True, retarget=not catching_up())
        if session.keys() != before:
            self.refresh_subscriptions()

    def _close_spreads(self) -> None:
        if self._spreads is None:
            return
        with self._elock:
            bars = [
                {"time": bar.minute * 60, "high": bar.high, "low": bar.low}
                for bar in self.engine.bars(NIFTY_INDEX_KEY, include_withheld=True)
            ]
        self._spreads.close(bars)

    def set_assist_keys(self, keys: set[str] | frozenset[str]) -> bool:
        """Contracts of open real trades. Resubscribes only when the set changed. True when it changed."""
        new = frozenset(keys)
        if new == self.assist_keys:
            return False
        self.assist_keys = new
        self.refresh_subscriptions()
        return True

    def refresh_subscriptions(self) -> None:
        self.connection.set_keys(self.subscription_keys())
        if self.ticks is not None:
            try:
                self.ticks.set_keys(future_keys(current_index(self.cfg.instruments_dir), self.cfg.sensex_live_enabled,
                                                SENSEX_INDEX_KEY))
            except Exception as exc:  # noqa: BLE001 - the recorder keeps its last keys
                log.error("tick recorder keys: %s", exc)

    # ------------------------------------------------------------------ status
    def _volume_known(self, symbol: str) -> bool:
        key = self.key_for_symbol(symbol)
        if key is None:
            return True
        b = self.engine.builders.get(key)
        if b is None:
            return True
        bars = b.bars()
        return not bars or bars[-1].volume is not None

    def status(self) -> dict[str, Any]:
        now = self.now_ms()
        last = self.engine.last_live_wall_ms
        since = None if last is None else max(0.0, (now - last) / 1000.0)
        nifty_at = self.engine.last_nifty_wall_ms
        nifty_since = None if nifty_at is None else max(0.0, (now - nifty_at) / 1000.0)
        conn_state: State | str = "disabled" if not self.enabled else self.connection.state
        mo = self.market_open()
        return {
            "state": badge_state(conn_state, mo, since),
            "connection": conn_state,
            "since_last_tick_s": None if since is None else round(since, 1),
            "nifty_since_tick_s": None if nifty_since is None else round(nifty_since, 1),
            "market": {None: "unknown", True: "open", False: "closed"}[mo],
            "day": None if self.engine.day is None else self.engine.day.isoformat(),
            "recording": self.recorder.active,
            "futures_ticks": self.ticks.status() if self.ticks is not None else None,
            "keys": self.connection._desired,  # noqa: SLF001 - informational
            "withheld": [k for k in self.engine.keys() if not self.engine.publishable(k)],
            "unreconciled": [[d.isoformat(), k] for d, k, _stage in self.state.not_final()],
            "paper": {"state": self.paper.state, "day": None if self.paper.day is None else self.paper.day.isoformat()},
        }


def _token() -> str:
    from app.config import settings

    t = settings.upstox_token_value()
    if t is None:
        from app.upstox.client import UpstoxAuthError

        raise UpstoxAuthError("no Upstox token configured")
    return t


def build_service() -> LiveService:
    """The production wiring (settings -> LiveService)."""
    from app.config import settings
    from app.routes.candles import get_store
    from app.upstox.deps import make_client

    base = (NIFTY_INDEX_KEY, VIX_KEY)
    if settings.sensex_live_enabled:
        base = (*base, settings.sensex_index_key or SENSEX_INDEX_KEY)
    cfg = LiveConfig(
        candles_dir=settings.candles_dir,
        recordings_dir=settings.feed_recordings_dir,
        state_dir=settings.live_state_dir,
        instruments_dir=settings.instruments_dir,
        open_volume_baseline=settings.live_open_volume_baseline,
        connect_start=settings.live_connect_start,
        connect_end=settings.live_connect_end,
        record_start=settings.live_record_start,
        record_end=settings.live_record_end,
        reconcile_at=settings.live_reconcile_at,
        reconcile_until=settings.live_reconcile_until,
        default_sessions=settings.default_sessions,
        base_keys=base,
        sensex_live_enabled=settings.sensex_live_enabled,
        spread_recorder_enabled=settings.spread_recorder_enabled,
        spreads_dir=settings.data_dir / "spreads",
        tick_recorder_enabled=settings.tick_recorder_enabled,
        ticks_dir=settings.data_dir / "ticks",
        paper_dir=settings.data_dir / "paper",
        option_history_dir=settings.data_dir / "option_history",
    )
    enabled = settings.live_feed_enabled and settings.upstox_token_value() is not None
    service = LiveService(cfg, get_store(), client_factory=make_client, enabled=enabled)
    if settings.scanner_enabled:  # off: no stock keys on the feed, only the index/options desk
        from app.scanner.service import scanner_live_keys

        service.scanner_key_source = scanner_live_keys
    return service
