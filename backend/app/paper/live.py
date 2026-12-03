"""The live paper runner the feed service drives: one strategy, one day at a time.

Everything runs on the feed's event loop (frames, bars, the API routes are async), so the state needs no
lock. The runner never places an order: it only records signals and paper fills.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

from app.backtest.catalog import build_strategy
from app.backtest.contracts import Strategy
from app.exits.rules import ExitRule, parse_exit_rule
from app.backtest.costs import load_default_cost_table
from app.backtest.expiry import load_default_calendar, load_sensex_calendar
from app.backtest.lots import load_default_lot_table
from app.live.model import ist_date, ist_ms_of_day
from app.live.spreads.decode import depth_quotes
from app.options.contract import OptionContract, choose_contract
from app.options.strikes import load_default_step_table
from app.data.store import CandleStore
from app.paper.check import end_of_day_check
from app.paper.history import stored_warmup
from app.paper.pricing import MODEL_SLIPPAGE_POINTS, VixSeries, last_stored_vix, model_price_for
from app.paper.quotes import QuoteBook
from app.paper.session import PaperSession
from app.paper.store import load_day, save_day, weekly_summary
from app.upstox.instruments import current_index

#: chart symbols paper can run; SENSEX uses BSE Friday weeklies + lot 20
PAPER_SYMBOLS = ("NIFTY50", "SENSEX")
#: Sensex research scale: Nifty check slip 0.2 × (800/250) → 0.65; also the modelled-fill slip for slot 7
SENSEX_SLIPPAGE_POINTS = 0.65

MakeSession = Callable[[date, str, dict[str, Any]], PaperSession]
SESSION_END_MS = (15 * 60 + 30) * 60_000  # 15:30 IST: a Start after this replays the day, it does not trade it


def session_over(day: date, now_ms: int) -> bool:
    """True when `day`'s session had ended at `now_ms` (a later day, or 15:30 IST passed)."""
    return ist_date(now_ms) > day or (ist_date(now_ms) == day and ist_ms_of_day(now_ms) >= SESSION_END_MS)


class PaperError(RuntimeError):
    pass


class AlreadyRunning(PaperError):
    pass


class NotRunning(PaperError):
    pass


class UnsupportedSettings(PaperError):
    """Settings paper trading cannot honour (a strategy's own target or stop)."""


class SettingsMismatch(PaperError):
    """Today's file was written by another strategy or other parameters; starting would mix them."""


#: slot settings that travel in the params but are not strategy parameters: the bar size ("3m", "5m"), the
#: strike picked by premium (rupees, Quantman's "premium near"), chart symbol, and option slip; the EOD check
#: reads them too
SLOT_KEYS = ("timeframe", "strike_premium", "symbol", "slippage_points")
PAPER_TIMEFRAMES = {"1m": 1, "3m": 3, "5m": 5, "15m": 15}


def slot_settings(params: dict[str, Any]) -> tuple[dict[str, Any], int, float | None, str, float]:
    """(params without the slot keys, bar minutes, strike premium or None, chart symbol, model slippage)."""
    rest = {k: v for k, v in params.items() if k not in SLOT_KEYS}
    tf = params.get("timeframe", "5m")
    if tf not in PAPER_TIMEFRAMES:
        raise PaperError(f"timeframe must be one of {list(PAPER_TIMEFRAMES)}")
    sp = params.get("strike_premium")
    if sp is not None and (isinstance(sp, bool) or not isinstance(sp, (int, float)) or not sp > 0):
        raise PaperError("strike_premium must be a number > 0")
    symbol = params.get("symbol", "NIFTY50")
    if symbol not in PAPER_SYMBOLS:
        raise PaperError(f"symbol must be one of {list(PAPER_SYMBOLS)}")
    slip = params.get("slippage_points")
    if slip is None:
        model_slip = SENSEX_SLIPPAGE_POINTS if symbol == "SENSEX" else MODEL_SLIPPAGE_POINTS
    else:
        if isinstance(slip, bool) or not isinstance(slip, (int, float)) or slip < 0:
            raise PaperError("slippage_points must be a number >= 0")
        model_slip = float(slip)
    return rest, PAPER_TIMEFRAMES[tf], None if sp is None else float(sp), str(symbol), model_slip


def paper_strategy(strategy: str, params: dict[str, Any]) -> tuple[Strategy, ExitRule | None]:
    """The strategy a slot runs and its exit rule. The rule travels in the params (`exit_rule`, e.g.
    "premium_1to2"), so the same-settings check, a restart and the end-of-day backtest all see it; the strategy is
    built exactly as the backtest builds it with that exit_rule."""
    rest, _minutes, _premium, _symbol, _slip = slot_settings(params)
    rule = parse_exit_rule(rest.pop("exit_rule", None))
    built = build_strategy({"strategy": strategy, "params": rest,
                            "exit_rule": None if rule is None else rule.to_dict()})
    return built, rule


def choose_nearest_weekly_atm(direction: str, spot: float, on: date) -> OptionContract:
    return choose_contract(direction, spot, on, calendar=load_default_calendar(),
                           lots=load_default_lot_table(), steps=load_default_step_table())


def choose_for_chart_symbol(symbol: str) -> Callable[[str, float, date], OptionContract]:
    """ATM / premium-nearest weekly for Nifty (Thu) or Sensex (Fri). Lot and step come from the dated tables."""
    if symbol == "SENSEX":
        calendar, underlying = load_sensex_calendar(), "SENSEX"
    else:
        calendar, underlying = load_default_calendar(), "NIFTY"
    lots, steps = load_default_lot_table(), load_default_step_table()

    def choose(direction: str, spot: float, on: date) -> OptionContract:
        return choose_contract(
            direction, spot, on, calendar=calendar, lots=lots, steps=steps, underlying=underlying,
        )

    return choose


def session_factory(instruments_dir: Path, vix: VixSeries, store: CandleStore, symbol: str = "NIFTY50") -> MakeSession:
    """Builds a PaperSession for the live feed: the instrument master for option keys, the model for
    fallback prices, the feed's VIX, and the strategy warmed on the stored bars before the day.

    `symbol` is the factory default when params omit `symbol` (Nifty slots). Sensex slots pass
    `params.symbol=\"SENSEX\"` and get Friday weeklies + scaled slippage.
    """

    def make(day: date, strategy: str, params: dict[str, Any]) -> PaperSession:
        index = current_index(instruments_dir)
        if index is None:
            raise PaperError("no instrument snapshot yet, so option contracts cannot be chosen")
        key_of = {i.symbol: i.key for i in index.instruments}
        built, rule = paper_strategy(strategy, params)
        _rest, bar_minutes, strike_premium, chart_symbol, model_slip = slot_settings(
            {**params, "symbol": params.get("symbol", symbol)}
        )
        session = PaperSession(
            day=day,
            strategy=built,
            exit_rule=rule,
            choose=choose_for_chart_symbol(chart_symbol),
            key_for=key_of.get,
            quotes=QuoteBook(),
            cost_table=load_default_cost_table(),
            model_price=model_price_for(vix.at),
            stale_model_price=_stale_model(store, day),
            symbol=chart_symbol,
            bar_minutes=bar_minutes,
            strike_premium=strike_premium,
            model_slippage=model_slip,
        )
        session.warm(stored_warmup(store, chart_symbol, day, bar_minutes))
        return session

    return make


def _stale_model(store: CandleStore, day: date) -> Any:
    """The model priced at the last stored VIX close before the day, for a square-off with no other price."""
    vix = last_stored_vix(store, day)
    return None if vix is None else model_price_for(lambda _when: vix)


@dataclass
class _Prepared:
    day: date
    strategy: str
    params: dict[str, Any]
    session: PaperSession
    source: str
    replay: bool
    continuation: Any
    start_source: str


class PaperRunner:
    def __init__(self, directory: Path, make_session: MakeSession,
                 on_wanted: Callable[[], None] | None = None,
                 catch_up: Callable[[PaperSession, date], None] | None = None) -> None:
        self.directory = directory
        self._make = make_session
        self._on_wanted = on_wanted
        self._catch_up = catch_up  # replays the day's recorded feed into a session: trades what it has not decided
        self.state = "stopped"  # running | starting | stopped
        self.ended_by: str | None = None
        self.day: date | None = None
        self.strategy: str | None = None
        self.params: dict[str, Any] = {}
        self.session: PaperSession | None = None
        self.eod_check: dict[str, Any] | None = None
        self._wanted_sent: frozenset[str] = frozenset()
        self.source = "live"  # live, or replay: a run started after its day's session ended
        self.start_source: str | None = None  # "auto" (paper_autostart) or "hand" (Paper panel)

    @property
    def save_dir(self) -> Path:
        """Where this run's day file goes: the slot directory when live, its `replay/` folder for a replay, so a
        replay never writes a live day file."""
        return self.directory if self.source == "live" else self.directory / "replay"

    # ------------------------------------------------------------------ control
    def start(self, day: date, strategy: str, params: dict[str, Any], now_ms: int | None = None,
              start_source: str = "hand") -> None:
        """Start (or resume) today's strategy. The session warms on the stored bars, catches up on the day's
        recorded feed, and resumes from today's file if there is one, so the signals do not depend on when
        this was called. What the catch-up decides is marked `replay`. With `now_ms` after the day's session
        ended, the whole run is a replay: it goes to the replay folder and ends when the catch-up is done.

        This runs on the caller's thread (a restart, before the feed connects). The API's Start uses
        `start_async`, which does the same work without holding up the feed."""
        if self.state in ("running", "starting"):
            raise AlreadyRunning("a strategy is already running")
        self._activate(self._prepare(day, strategy, params, now_ms, start_source))

    async def start_async(self, day: date, strategy: str, params: dict[str, Any], *, now_ms: int,
                          clock: Callable[[], int], start_source: str = "hand") -> None:
        """`start` for the event loop (M2, review 2026-10-11): build, warm and catch up in a worker thread while
        the feed goes on, then, on the loop, replay the frames recorded meanwhile and go live. While it starts,
        the runner is `starting`: feed events are ignored and a second Start is refused. `clock` is the feed's
        exchange time when it goes live (a Start that finishes after 15:30 ends the day)."""
        if self.state in ("running", "starting"):
            raise AlreadyRunning("a strategy is already running")
        before = self.state
        self.state = "starting"
        try:
            prepared = await asyncio.to_thread(self._prepare, day, strategy, params, now_ms, start_source)
        except BaseException:
            self.state = before
            raise
        try:
            self._activate(prepared, clock())
        except BaseException:
            if self.state == "starting":
                self.state = before
            raise

    def _prepare(self, day: date, strategy: str, params: dict[str, Any], now_ms: int | None,
                 start_source: str = "hand") -> _Prepared:
        """Everything that takes time, touching no state of the runner (it may run in a worker thread)."""
        replay = now_ms is not None and session_over(day, now_ms)
        source = "replay" if replay else "live"
        saved = load_day(self.directory if not replay else self.directory / "replay", day)
        if saved is not None and (saved.get("requested_strategy") != strategy
                                  or saved.get("requested_params") != dict(params)):
            raise SettingsMismatch(
                f"today already ran {saved.get('requested_strategy')} with other settings; "
                "start the same strategy and settings, or move the file aside"
            )
        session = self._make(day, strategy, params)  # bad strategy names raise here, before any state changes
        if getattr(session.strategy, "use_target", False) or getattr(session.strategy, "use_stop", False):
            raise UnsupportedSettings("paper trading does not apply a strategy's target or stop yet (it acts on BUY/SELL "
                             "signals only); run it without them, or test them in a backtest")
        if saved is not None:
            session.restore(saved)
        if replay:
            session.counted_sources = ("live", "replay")
        continuation = None
        if self._catch_up is not None:
            session.source = "replay"
            try:
                continuation = self._catch_up(session, day)
            finally:
                session.source = source
        return _Prepared(day=day, strategy=strategy, params=dict(params), session=session, source=source,
                         replay=replay, continuation=continuation, start_source=start_source)

    def _activate(self, prepared: _Prepared, now_ms: int | None = None) -> None:
        """On the loop: replay what was recorded since the catch-up, then take the session live."""
        session = prepared.session
        resume = getattr(prepared.continuation, "resume", None)
        if resume is not None:
            session.source = "replay"
            try:
                resume(session)
            finally:
                session.source = prepared.source
        self.source = prepared.source
        self.start_source = prepared.start_source
        self.session = session
        self.day, self.strategy, self.params = prepared.day, prepared.strategy, dict(prepared.params)
        self.eod_check = None
        self.state, self.ended_by = "running", None
        if prepared.replay:
            session.end_of_day()
            self.state, self.ended_by = "stopped", "replay finished"
        elif now_ms is not None and session_over(prepared.day, now_ms):
            session.end_of_day()  # the Start finished after the close: nothing more can trade today
            self.state, self.ended_by = "stopped", "session ended"
        self._save()
        self._sync_wanted()

    def resume_if_running(self, day: date) -> bool:
        """After a restart: if today's strategy was running when the backend stopped, start it again.
        A day that had already ended is loaded as it was, so the panel still shows it."""
        saved = load_day(self.directory, day)
        if saved is None or self.state == "running":
            return False
        if saved.get("state") != "running":
            self._load_ended(day)
            return False
        source = saved.get("start_source") if saved.get("start_source") in ("auto", "hand") else "hand"
        self.start(day, saved["requested_strategy"], saved["requested_params"], start_source=source)
        return True

    async def resume_if_running_async(self, day: date) -> bool:
        """`resume_if_running` for a restart that is already serving: the warm-up and the catch-up on the day's
        recording run in a worker thread while the feed goes on (the runner is `starting`, so feed events are
        ignored and a Start is refused); then, on the loop, the frames recorded meanwhile are replayed and the
        session goes live. The result is the same as the blocking path: it is never turned into a replay."""
        saved = await asyncio.to_thread(load_day, self.directory, day)
        if saved is None or self.state in ("running", "starting"):
            return False
        if saved.get("state") != "running":
            self._load_ended(day)
            return False
        source = saved.get("start_source") if saved.get("start_source") in ("auto", "hand") else "hand"
        before = self.state
        self.state = "starting"
        try:
            prepared = await asyncio.to_thread(
                self._prepare, day, saved["requested_strategy"], saved["requested_params"], None, source
            )
        except BaseException:
            self.state = before
            raise
        try:
            self._activate(prepared)
        except BaseException:
            if self.state == "starting":
                self.state = before
            raise
        return True

    def stop(self, now_ms: int, reason: str = "stopped") -> None:
        if self.state != "running" or self.session is None:
            raise NotRunning("no strategy is running")
        self.session.close_now(now_ms, reason="stop")
        self._end(reason)

    def finish_day(self) -> None:
        """The session has ended: close the book's bars and keep the day's file. Nothing is traded after this."""
        if self.session is None or self.state != "running":
            return
        self.session.end_of_day()
        self._end("session ended")

    def reconcile_check(self, store: CandleStore, symbol: str, day: date | None = None,
                        tape: Any = None) -> dict[str, Any] | None:
        """After the reconcile and the option capture: rerun the normal backtest for the day on the official bars,
        with the option overlay, and keep the trade-level differences with their reasons in the day's file. Only once
        the day has ended. With `day`, always rebuild from the LIVE day file first: a post-close auto-start can leave
        this runner on a replay, and the check must not write `eod_check` only under `replay/`."""
        if day is not None and self.state != "running":
            self._load_ended(day)
        if self.session is None or self.day is None or self.state == "running":
            return None
        s = self.session
        assert self.strategy is not None
        self.eod_check = end_of_day_check(
            day=self.day, signals=s.signals, live_report=s.report_rows(), live_bars=s.live_bars(),
            incomplete=s.bars.incomplete, store=store, symbol=symbol, strategy=self.strategy, params=self.params,
            basis="fill" if s.uses_stops else "decision", tape=tape,
        )
        # Always persist on the live day file (16 Nov 2026: slot 1's eod landed in replay/ after an auto replay).
        prev_source = self.source
        self.source = "live"
        try:
            self._save()
        finally:
            self.source = prev_source
        return self.eod_check

    def _load_ended(self, day: date) -> None:
        """Take an ended day from its file, without running the strategy: the check needs its signals and bars."""
        saved = load_day(self.directory, day)
        if saved is None or saved.get("state") == "running" or "requested_strategy" not in saved:
            return
        strategy, params = saved["requested_strategy"], dict(saved.get("requested_params") or {})
        session = self._make(day, strategy, params)
        session.restore(saved)
        self.session, self.day, self.strategy, self.params = session, day, strategy, params
        self.state, self.ended_by = "stopped", saved.get("ended_by")
        self.eod_check = saved.get("eod_check")
        self.start_source = saved.get("start_source") if saved.get("start_source") in ("auto", "hand") else None
        self.source = saved.get("source") or "live"

    def flush(self) -> None:
        """Write the day's file now (backend shutdown). A running strategy stays `running` in the file, so a
        restart resumes it."""
        self._save()

    def _end(self, reason: str) -> None:
        self.state, self.ended_by = "stopped", reason
        self._save()
        self._sync_wanted()

    # ------------------------------------------------------------------ feed input
    def on_depth(self, raw: bytes) -> None:
        if self.state == "running" and self.session is not None:
            self.session.on_depth(depth_quotes(raw))

    def on_clock(self, now_ms: int) -> None:
        """The feed's exchange time after each frame: squares off at 15:15:00 at that moment's quote."""
        if self.state != "running" or self.session is None or self.day is None or ist_date(now_ms) != self.day:
            return
        if self.session.on_clock(now_ms):
            self._save()
            self._sync_wanted()

    def on_index_tick(self, price: float, *, now_ms: int) -> None:
        """The live index price: fills a working stop it crosses (stop-order strategies), and checks an ATR exit."""
        if self.state != "running" or self.session is None or self.day is None or ist_date(now_ms) != self.day:
            return
        closed = len(self.session.book.trades)
        if self.session.on_index_tick(price, now_ms=now_ms) or len(self.session.book.trades) != closed:
            self._save()
            self._sync_wanted()

    def on_option_tick(self, key: str, price: float, *, now_ms: int) -> None:
        """A traded price of an option: checks a premium exit on the open contract."""
        if self.state != "running" or self.session is None or self.day is None or ist_date(now_ms) != self.day:
            return
        if self.session.on_option_tick(key, price, now_ms=now_ms):
            self._save()
            self._sync_wanted()

    def on_option_minute(self, key: str, bar: dict[str, Any], *, now_ms: int) -> None:
        """An exchange-final option minute: a premium level it crossed that no tick reached is a shadow exit."""
        if self.state != "running" or self.session is None or self.day is None or ist_date(now_ms) != self.day:
            return
        if self.session.on_option_minute(key, bar, now_ms=now_ms):
            self._save()

    def on_index_bar(self, bar: dict[str, Any], *, now_ms: int) -> None:
        if self.state != "running" or self.session is None or self.day is None:
            return
        if ist_date(now_ms) != self.day:
            return  # a stale bar from another day never reaches the strategy
        records = self.session.on_index_minute(bar, now_ms=now_ms)
        self.session.prepare(float(bar["close"]), now_ms=now_ms)
        if records:
            self._save()
        self._sync_wanted()

    def wanted_keys(self) -> frozenset[str]:
        if self.state != "running" or self.session is None:
            return frozenset()
        return frozenset(self.session.wanted)

    def held_keys(self) -> frozenset[str]:
        if self.state != "running" or self.session is None:
            return frozenset()
        return frozenset(self.session.held_keys())

    def atm_keys(self) -> frozenset[str]:
        if self.state != "running" or self.session is None:
            return frozenset()
        return frozenset(self.session.atm_keys())

    def _sync_wanted(self) -> None:
        wanted = self.wanted_keys()
        if wanted != self._wanted_sent:
            self._wanted_sent = wanted
            if self._on_wanted is not None:
                self._on_wanted()

    # ------------------------------------------------------------------ output
    def status(self, now_ms: int) -> dict[str, Any]:
        out: dict[str, Any] = {
            "state": self.state,
            "ended_by": self.ended_by,
            "day": None if self.day is None else self.day.isoformat(),
            "strategy": self.strategy,
            "params": self.params,
            "source": self.source,
            "start_source": self.start_source,
            "wanted_keys": sorted(self.wanted_keys()),
        }
        if self.session is not None:
            snap = self.session.snapshot()
            out.update(signals=snap["signals"], trades=snap["trades"], summary=snap["summary"],
                       position=snap["open"], mark=self.session.mark(now_ms), report=snap["report"],
                       exit_rule=snap["exit_rule"])
        return out

    def day_file(self, day: date) -> dict[str, Any] | None:
        return load_day(self.directory, day)

    def week(self, any_day: date) -> dict[str, Any]:
        return weekly_summary(self.directory, any_day)

    def _save(self) -> None:
        if self.session is None or self.day is None:
            return
        extra = {"eod_check": self.eod_check} if self.eod_check is not None else {}
        save_day(self.save_dir, self.day, {
            "state": self.state,
            "ended_by": self.ended_by,
            "requested_strategy": self.strategy,
            "requested_params": self.params,
            **self.session.snapshot(),
            "source": self.source,
            "start_source": self.start_source,
            **extra,
        })
