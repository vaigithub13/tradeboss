"""Run one saved config on the candle store and package the result the UI shows."""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np

from app.backtest.breakdowns import dte_breakdown, flag_breakdown, tag_breakdown
from app.backtest.catalog import NIFTY_SYMBOL, SENSEX_SYMBOL, build_strategy
from app.backtest.costs import get_cost_model, load_default_cost_table
from app.backtest.curve import equity_and_drawdown
from app.backtest.engine import BacktestConfig, run_backtest
from app.backtest.expiry import ExpiryCalendar, load_default_calendar, load_sensex_calendar
from app.backtest.holdout import holdout_record, load_holdout, refuse_holdout_overlap, resolve_period
from app.backtest.lots import load_default_lot_table
from app.backtest.metrics import TradeRecord
from app.backtest.result import BacktestResult, Trade, digest
from app.backtest.runs import RunStore
from app.backtest.sources import StoreSource
from app.backtest.walkforward import child_backtest_config, run_walk_forward
from app.config import settings
from app.data.store import CandleStore
from app.exits.report import reason_counts, report_row
from app.exits.rules import ExitRule, parse_exit_rule
from app.options.history import default_history_store, option_parquet_paths
from app.options.model import OptionModelConfig, canonical_option_fill, load_option_model, overlay_options

IST = timezone(timedelta(hours=5, minutes=30))
VIX_SYMBOL = "NSE_INDEX_India_VIX"
Report = Callable[[dict[str, Any]], None]


def _options_underlying(symbol: str) -> str:
    if symbol == SENSEX_SYMBOL:
        return "SENSEX"
    return "NIFTY"


def _options_calendar(symbol: str) -> ExpiryCalendar:
    return load_sensex_calendar() if symbol == SENSEX_SYMBOL else load_default_calendar()


def execute_run(config: dict[str, Any], report: Report, *, hash_data: bool = True) -> dict[str, Any]:
    """Every saved run, and every replay, comes through here. A single run that overlaps the fixed holdout is
    refused before the engine starts; only `execute_holdout` runs those dates, after recording the peek."""
    if config.get("kind") == "walk_forward":
        return execute_walk_forward(config, report)
    if config.get("kind") == "holdout":
        return execute_holdout(config, report)
    end = config.get("end")
    refuse_holdout_overlap(date.fromisoformat(config["start"]), date.fromisoformat(end) if end else None)
    return _execute_single(config, report, hash_data=hash_data)


def _execute_single(config: dict[str, Any], report: Report, *, hash_data: bool = True) -> dict[str, Any]:
    strategy = build_strategy(config)
    candle_symbol = _candle_symbol(config)
    source = StoreSource(CandleStore(settings.candles_dir), candle_symbol)
    engine_cfg = _engine_config(config)

    def on_bar(done: int, total: int) -> None:
        report({"phase": "index", "done": done, "total": total})

    result = run_backtest(strategy, source, engine_cfg, on_progress=on_bar)
    sizing_stats = None
    if hasattr(strategy, "sizing_stats"):
        try:
            sizing_stats = strategy.sizing_stats()  # type: ignore[operator]
        except Exception:
            sizing_stats = None
    option = None
    vix_bars: list[dict[str, Any]] = []
    if config["mode"] == "options":
        index_bars, vix_bars = _load_underlyings(config)
        model = _model(config)
        cal = _options_calendar(config["symbol"])
        lots = load_default_lot_table()
        report({"phase": "overlay", "done": 0, "total": len(result.trades)})

        def on_trade(done: int, total: int) -> None:
            if done == 1 or done == total or done % 25 == 0:
                report({"phase": "overlay", "done": done, "total": total})

        # Sensex: no option_history files yet → modelled premiums (India VIX as IV proxy).
        tape = None if config["symbol"] == SENSEX_SYMBOL else default_history_store()
        option = overlay_options(
            result,
            index_bars,
            vix_bars,
            config=model,
            calendar=cal,
            lots=lots,
            tape=tape,
            on_trade=on_trade,
        )
        report({"phase": "overlay", "done": len(result.trades), "total": len(result.trades)})

    view = _view(result, option, config)
    view["holdout"] = holdout_record(_peek_count())
    warnings = _warnings(result, option)
    return {
        "run_id": result.run_id,
        "overlay_run_id": None if option is None else option.run_id,
        "model_version": None if option is None else option.option.settings.get("model_version"),
        "cost_rows": [] if option is None else _cost_rows(option.option.trades),
        "data_hash": _data_hash(result, vix_bars, config) if hash_data else None,
        "warnings": warnings,
        "sizing_stats": sizing_stats,
        "result": view,
    }


def execute_walk_forward(config: dict[str, Any], report: Report) -> dict[str, Any]:
    """One saved walk-forward. Inner runs skip the per-combo file hash; the research hash is once."""
    spec = dict(config)
    spec["start"] = date.fromisoformat(config["start"])
    spec["research_end"] = date.fromisoformat(config["research_end"])
    if config.get("include_forward"):
        _first, last = CandleStore(settings.candles_dir).time_range(config["symbol"])
        last_session = datetime.fromtimestamp(last, IST).date()
        period = resolve_period(last_session, include_forward=True)
        spec["forward_end"] = period.forward_end
    peeks = _peek_count()

    def evaluate(params: dict[str, Any], start: date, end: date) -> dict[str, Any]:
        child = child_backtest_config(config, params, start, end)
        payload = execute_run(child, report, hash_data=False)
        view = payload["result"]
        option = view["summary"]["option"]
        ordered = sorted(view["trades"], key=lambda row: (row["exit_time"], row["entry_time"]))
        pnls = [float(row["option"]["net_pnl"]) for row in ordered if row.get("option")]
        return {
            "net_pnl": float(option["net_pnl"]),
            "max_drawdown": float(option["max_drawdown"]),
            "trades": int(option["trades"]),
            "pnls": pnls,
        }

    result = run_walk_forward(spec, evaluate, peeks=peeks, report=report)
    research_end = date.fromisoformat(config["research_end"])
    return {
        "run_id": digest({
            "kind": "walk_forward",
            "config": {key: config.get(key) for key in ("strategy", "grid", "start", "research_end", "slippage_points",
                                                         "timeframe", "live_timing", "exit_rule")},
            "windows": result["windows"],
            "summary": result["summary"]["option"],
        }),
        "overlay_run_id": None,
        "model_version": _shipped_model_version(),
        "cost_rows": _range_cost_rows(date.fromisoformat(config["start"]), research_end),
        "data_hash": research_data_hash(config),
        "warnings": list(result["warnings"]),
        "result": result,
    }


def execute_holdout(config: dict[str, Any], report: Report) -> dict[str, Any]:
    """Peek first, then one frozen run. A failure still leaves the peek recorded."""
    start, end = load_holdout()
    RunStore(settings.data_dir / "backtests.sqlite").accept_holdout(start.isoformat(), end.isoformat())
    child = {key: value for key, value in config.items() if key != "kind"}
    child["start"] = start.isoformat()
    child["end"] = end.isoformat()
    payload = _execute_single(child, report)
    payload["result"]["kind"] = "holdout"
    return payload


def _candle_symbol(config: dict[str, Any]) -> str:
    """Resolve trading symbol → candle folder (research equities use NSE_EQ_* folders)."""
    from app.backtest.instruments import is_cash_or_future_mode, resolve_candle_symbol

    symbol = str(config["symbol"])
    if not is_cash_or_future_mode(str(config.get("mode", ""))):
        return symbol
    try:
        return resolve_candle_symbol(symbol, candles_dir=settings.candles_dir)
    except KeyError:
        return symbol


def _engine_config(config: dict[str, Any]) -> BacktestConfig:
    from app.backtest.costs import Slippage
    from app.backtest.instruments import (
        cost_model_for,
        default_tick,
        is_cash_or_future_mode,
        is_options_mode,
    )

    mode = str(config.get("mode", "index"))
    options_index = config["symbol"] in (NIFTY_SYMBOL, SENSEX_SYMBOL) and is_options_mode(mode)
    # Index-mode Sensex / other symbols: fixed lot 1. Options: dated lot table + weekly contract.
    if options_index:
        underlying = _options_underlying(config["symbol"])
        calendar = _options_calendar(config["symbol"])
        return BacktestConfig(
            timeframe=config["timeframe"],
            start=config["start"],
            end=config["end"],
            session_types=tuple(config["sessions"]),
            underlying=underlying,
            lot_table=load_default_lot_table(),
            lot_size=None,
            contract=lambda day, cal=calendar: (cal.next_expiry(day, "weekly").date, "weekly"),
            cost_model=get_cost_model("zero"),
            live_timing=bool(config.get("live_timing", True)),
        )
    if is_cash_or_future_mode(mode):
        tick = float(config.get("tick_size") or default_tick(mode, str(config["symbol"])))
        ticks = float(config.get("slippage_ticks", 1.0))
        slip_pts = ticks * tick
        # Prefer explicit slippage_points when caller set it above the tick default path
        if "slippage_ticks" not in config and config.get("slippage_points") is not None:
            slip_pts = float(config["slippage_points"])
        lot_size = int(config.get("lot_size", 1))
        return BacktestConfig(
            timeframe=config["timeframe"],
            start=config["start"],
            end=config["end"],
            session_types=tuple(config["sessions"]),
            lot_size=lot_size,
            cost_model=cost_model_for(mode),
            slippage=Slippage.points(slip_pts),
            live_timing=bool(config.get("live_timing", True)),
            square_off="15:15",
        )
    nifty = config["symbol"] == NIFTY_SYMBOL
    calendar = load_default_calendar()
    return BacktestConfig(
        timeframe=config["timeframe"],
        start=config["start"],
        end=config["end"],
        session_types=tuple(config["sessions"]),
        underlying="NIFTY" if nifty else None,
        lot_table=load_default_lot_table() if nifty else None,
        lot_size=None if nifty else 1,
        contract=(lambda day: (calendar.next_expiry(day, "weekly").date, "weekly")) if nifty else None,
        cost_model=get_cost_model("zero"),
        live_timing=bool(config.get("live_timing", True)),
    )


def _model(config: dict[str, Any]) -> OptionModelConfig:
    shipped = load_option_model()
    underlying = _options_underlying(config["symbol"])
    sensex = underlying == "SENSEX"
    return OptionModelConfig(
        underlying=underlying,
        strike_offset=int(config["strike_offset"]),
        cycle=shipped.cycle,
        roll_on_expiry_day=shipped.roll_on_expiry_day,
        r=shipped.r,
        q=shipped.q,
        vix_scale=shipped.vix_scale,
        time_basis=shipped.time_basis,
        slippage_points=float(config["slippage_points"]),
        option_fill=canonical_option_fill(str(config.get("option_fill", "delta_adjusted"))),
        tick=shipped.tick,
        min_premium=shipped.min_premium,
        snap_tick=shipped.snap_tick,
        vix_stale_seconds=shipped.vix_stale_seconds,
        gap_pct=shipped.gap_pct,
        calibration_ref=None if sensex else shipped.calibration_ref,
        rates_note=(
            "SENSEX research: Nifty-calibrated BS + India VIX as IV proxy; no BSE option tape; "
            "Upstox cost table (exchange % NSE-derived, unverified for BSE)."
            if sensex
            else shipped.rates_note
        ),
        model_version=shipped.model_version,
        model_as_of=shipped.model_as_of,
        carry_basis=shipped.carry_basis,
        # No SENSEX_*.parquet in data/option_history — force modelled fills.
        real_premiums=False if sensex else shipped.real_premiums,
        vix_scales=() if sensex else shipped.vix_scales,
        premium_target_pct=_premium_exit(config, "target"),
        premium_stop_pct=_premium_exit(config, "stop"),
        premium_trail_every=_premium_trail(config, "trail_every"),
        premium_trail_by=_premium_trail(config, "trail_by"),
        strike_premium=config.get("strike_premium"),
    )


def _premium_trail(config: dict[str, Any], which: str) -> float | None:
    rule = config.get("exit_rule")
    if rule and rule.get("kind") == "premium" and rule.get(which) is not None:
        return float(rule[which])
    return None


def _premium_exit(config: dict[str, Any], which: str) -> float | None:
    """The option overlay's premium level: from a premium exit rule, else the older premium_* field."""
    rule = config.get("exit_rule")
    if rule and rule.get("kind") == "premium":
        return float(rule[which])
    return config.get(f"premium_{which}_pct")


def _load_underlyings(config: dict[str, Any], *, store: CandleStore | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    start = date.fromisoformat(config["start"])
    from_time = int(datetime(start.year, start.month, start.day, tzinfo=IST).timestamp()) - 2 * 86400
    to_time = None
    if config["end"]:
        end = date.fromisoformat(config["end"]) + timedelta(days=1)
        to_time = int(datetime(end.year, end.month, end.day, tzinfo=IST).timestamp())
    store = store or CandleStore(settings.candles_dir)
    index_symbol = config["symbol"] if config["symbol"] in (NIFTY_SYMBOL, SENSEX_SYMBOL) else NIFTY_SYMBOL
    index_bars, _ = store.load(index_symbol, from_time=from_time, to_time=to_time, session_types=config["sessions"])
    vix, _ = store.load(VIX_SYMBOL, from_time=from_time, to_time=to_time, session_types=config["sessions"])
    return list(index_bars), list(vix)


def _view(result: BacktestResult, option: Any, config: dict[str, Any]) -> dict[str, Any]:
    opt_rows = [] if option is None else option.option.trades
    by_id = {row["index_trade_id"]: row for row in opt_rows}
    trades = [_trade(trade, by_id.get(trade.id)) for trade in result.trades]
    option_records = [TradeRecord(row["entry_time"], row["exit_time"], row["net_pnl"]) for row in opt_rows]
    index_records = [TradeRecord(t.entry_time, t.exit_time, t.net_pnl) for t in result.trades]
    summary_option = None
    if option is not None:
        metrics = option.option.metrics
        source = option.option.premium_source
        summary_option = {
            "net_pnl": metrics["net_pnl"],
            "trades": metrics["trades"],
            "win_rate": metrics["win_rate"],
            "max_drawdown": metrics["max_drawdown"],
            "gross_pnl": metrics.get("gross_pnl"),
            "total_charges": metrics.get("total_charges"),
            "total_slippage": metrics.get("total_slippage"),
            "real_fills": option.option.counters.get("real_fills", 0),
            "modelled_fills": option.option.counters.get("modelled_fills", 0),
            "real_pnl": source.get("real", {}).get("net_pnl"),
            "modelled_pnl": source.get("modelled", {}).get("net_pnl"),
            "real_trades": source.get("real", {}).get("trades"),
            "modelled_trades": source.get("modelled", {}).get("trades"),
            "option_fill": canonical_option_fill(str(config.get("option_fill", "delta_adjusted"))),
        }
    chosen = opt_rows if option is not None else [
        {"entry_time": t.entry_time, "net_pnl": t.net_pnl, "flags": []} for t in result.trades
    ]
    metrics_for_split = option.option.metrics if option is not None else result.metrics
    rule = parse_exit_rule(config.get("exit_rule"))
    report_rows, exit_counts = _report_rows(result.trades, by_id, rule=rule, step=_step_s(config["timeframe"]))
    return {
        "summary": {"index": _index_summary(result), "option": summary_option, "exits": exit_counts},
        "report": report_rows,
        "equity": {
            "index": equity_and_drawdown(index_records),
            "option": equity_and_drawdown(option_records),
        },
        "trades": trades,
        "breakdowns": {
            "weekday": metrics_for_split["pnl_by_weekday"],
            "time_of_day": metrics_for_split["pnl_by_time_of_day"],
            "dte": dte_breakdown(opt_rows) if option is not None else {},
            "flags": flag_breakdown(chosen) if option is not None else {},
            "tags": tag_breakdown(_tag_rows(result.trades, by_id if option is not None else None)),
        },
        "mode": config["mode"],
    }


def _index_r(trade: Trade) -> float | None:
    """Net over the risk to the bracket stop (index points x units); None without a stop."""
    if trade.stop_level is None:
        return None
    risk = abs(trade.entry_price - trade.stop_level) * trade.units
    return trade.net_pnl / risk if risk > 0 else None


def _tag_rows(trades: list[Trade], option_by_id: dict[int, dict[str, Any]] | None) -> list[dict[str, Any]]:
    """Rows for the tag breakdown: the index trade's net and R, or in options mode the option's net (R needs a
    premium stop, so only the index R is not used there)."""
    if option_by_id is None:
        return [{"entry_tag": t.entry_tag, "net_pnl": t.net_pnl, "r": _index_r(t)} for t in trades]
    return [{"entry_tag": t.entry_tag, "net_pnl": option_by_id[t.id]["net_pnl"], "r": None}
            for t in trades if t.id in option_by_id]


def _step_s(timeframe: str) -> int:
    from app.backtest.engine import INTRADAY_MIN

    return 60 * INTRADAY_MIN.get(timeframe, 0)


def _raw_exit(trade: Trade, option: dict[str, Any] | None) -> str:
    """The exit as the report names it before categorising: a premium exit of the option, the index bracket's stop
    or target, the square-off, the session end, or else a reversal (the next signal closed it)."""
    if option is not None and str(option.get("exit_reason", "")).startswith("premium_"):
        return str(option["exit_reason"])
    if trade.exit_tag.endswith(":stop"):
        return "index_stop"
    if trade.exit_tag.endswith(":target"):
        return "index_target"
    if trade.exit_reason in ("square_off", "session_end", "end_of_data"):
        return trade.exit_reason
    return "reversal"


def _report_rows(trades: list[Trade], option_by_id: dict[int, dict[str, Any]], *, rule: ExitRule | None,
                 step: int) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """The trade report (app/exits/report.py), one row per trade, and the exits by kind."""
    rows = []
    for t in trades:
        opt = option_by_id.get(t.id)
        if opt is not None and opt.get("unpriced"):
            opt = None
        rows.append({"id": t.id, **report_row(
            signal_time=None if t.signal_time is None else t.signal_time - step,
            trigger_index=t.entry_price,
            fill_time=t.entry_time,
            contract=opt["contract"]["symbol"] if opt else "index",
            entry_premium=float(opt["entry_fill"]) if opt else t.entry_price,
            entry_source=str(opt["entry_source"]) if opt else "index",
            units=int(opt["units"]) if opt else t.units,
            rule=rule,
            direction=t.direction,
            index_entry=t.entry_price,
            delta=opt.get("entry_delta") if opt else (1.0 if t.direction == "LONG" else -1.0),
            index_stop=t.stop_level,
            index_target=t.target_level,
            exit_time=int(opt["exit_time"]) if opt else t.exit_time,
            exit_premium=float(opt["exit_fill"]) if opt else t.exit_price,
            exit_reason=_raw_exit(t, opt),
            net=float(opt["net_pnl"]) if opt else t.net_pnl,
        )})
    return rows, reason_counts(rows)


def _index_summary(result: BacktestResult) -> dict[str, Any]:
    metrics = result.metrics
    points = 0.0
    for trade in result.trades:
        sign = 1.0 if trade.direction == "LONG" else -1.0
        points += (trade.exit_price - trade.entry_price) * sign * trade.lots
    return {
        "net_pnl": metrics["net_pnl"],
        "points": round(points, 2),
        "trades": metrics["trades"],
        "win_rate": metrics["win_rate"],
        "max_drawdown": metrics["max_drawdown"],
        "gross_pnl": metrics.get("gross_pnl"),
        "total_charges": metrics.get("total_charges"),
        "total_slippage": metrics.get("total_slippage"),
        "late_entries": sum(1 for trade in result.trades if trade.late),
    }


def _trade(trade: Trade, option: dict[str, Any] | None) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": trade.id,
        "direction": trade.direction,
        "entry_time": trade.entry_time,
        "exit_time": trade.exit_time,
        "entry_price": trade.entry_price,
        "exit_price": trade.exit_price,
        "lots": trade.lots,
        "lot_size": trade.lot_size,
        "gross_pnl": trade.gross_pnl,
        "charges": trade.charges,
        "charges_total": trade.charges_total,
        "slippage_cost": trade.slippage_cost,
        "net_pnl": trade.net_pnl,
        "exit_reason": trade.exit_reason,
        "entry_tag": trade.entry_tag,
        "exit_tag": trade.exit_tag,
        "late": trade.late,
    }
    if option is not None:
        row["option"] = {
            "contract": option["contract"],
            "entry_premium": option["entry_premium"],
            "exit_premium": option["exit_premium"],
            "entry_fill": option["entry_fill"],
            "exit_fill": option["exit_fill"],
            "entry_source": option["entry_source"],
            "exit_source": option["exit_source"],
            "gross_pnl": option["gross_pnl"],
            "charges_buy": option["charges_buy"],
            "charges_sell": option["charges_sell"],
            "charges_total": option["charges_total"],
            "slippage_cost": option["slippage_cost"],
            "net_pnl": option["net_pnl"],
            "flags": option["flags"],
            "dte": option.get("dte"),
            "exit_time": option.get("exit_time"),
            "exit_reason": option.get("exit_reason"),
            "max_open_gross": option.get("max_open_gross"),
            "given_back": option.get("given_back"),
        }
    return row


def _warnings(result: BacktestResult, option: Any) -> list[str]:
    seen: list[str] = []
    for item in result.warnings:
        if item not in seen:
            seen.append(item)
    if option is not None:
        for item in option.option.warnings:
            if item not in seen:
                seen.append(item)
    return seen


def _cost_rows(trades: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not trades:
        return []
    table = load_default_cost_table()
    days: set[date] = set()
    for trade in trades:
        days.add(date.fromisoformat(trade["entry_date"]))
        days.add(date.fromisoformat(trade["exit_date"]))
    used = {table.row_for(day).effective_from for day in days}
    return [row for row in table.to_dict()["rows"] if date.fromisoformat(row["effective_from"]) in used]


def _data_hash(result: BacktestResult, vix_bars: list[dict[str, Any]], config: dict[str, Any]) -> str:
    digest = hashlib.sha256()
    digest.update(str(result.data.get("sha256", "")).encode())
    if vix_bars:
        arr = np.array([[b["time"], b["close"]] for b in vix_bars], dtype=np.float64)
        digest.update(arr.tobytes())
    if config["mode"] == "options":
        for path in _option_files(config):
            digest.update(path.name.encode())
            if path.exists():
                digest.update(path.read_bytes())
            else:
                digest.update(b"missing")
    return digest.hexdigest()


def research_data_hash(config: dict[str, Any]) -> str:
    """Hash candles and option files inside the research span. Holdout files are not opened."""
    start = date.fromisoformat(config["start"])
    end = date.fromisoformat(config["research_end"])
    digest_ = hashlib.sha256()
    store = CandleStore(settings.candles_dir)
    from_time = int(datetime(start.year, start.month, start.day, tzinfo=IST).timestamp()) - 2 * 86400
    to_time = int(datetime(end.year, end.month, end.day, tzinfo=IST).timestamp()) + 86400
    for symbol in (NIFTY_SYMBOL, VIX_SYMBOL):
        bars, _minutes = store.load(symbol, from_time=from_time, to_time=to_time, session_types=config["sessions"])
        if bars:
            arr = np.array([[b["time"], b["close"]] for b in bars], dtype=np.float64)
            digest_.update(symbol.encode())
            digest_.update(arr.tobytes())
    for path in research_option_files(start, end):
        digest_.update(path.name.encode())
        if path.exists():
            digest_.update(path.read_bytes())
        else:
            digest_.update(b"missing")
    return digest_.hexdigest()


def research_option_files(start: date, end: date, root: Path | None = None) -> list[Path]:
    """Option files whose expiry falls in the research span. Nothing after `end`."""
    base = default_history_store().base_dir if root is None else root
    out: list[Path] = []
    if base.is_dir():
        for path in option_parquet_paths(base):
            try:
                expiry = date.fromisoformat(path.stem[6:])
            except ValueError:
                continue
            if start - timedelta(days=7) <= expiry <= end:
                out.append(path)
    if root is None:
        missing = base / "NIFTY_2024-12-26.parquet"
        if start <= date(2024, 12, 26) <= end and missing not in out:
            out.append(missing)
    return out


def _peek_count() -> int:
    start, end = load_holdout()
    return RunStore(settings.data_dir / "backtests.sqlite").holdout_peeks(start.isoformat(), end.isoformat())


def _shipped_model_version() -> str | None:
    from app.options.model import load_option_model

    return load_option_model().model_version


def _range_cost_rows(start: date, end: date) -> list[dict[str, Any]]:
    rows = load_default_cost_table().to_dict()["rows"]
    out: list[dict[str, Any]] = []
    for index, row in enumerate(rows):
        effective = date.fromisoformat(row["effective_from"])
        nxt = date.fromisoformat(rows[index + 1]["effective_from"]) if index + 1 < len(rows) else date.max
        if effective <= end and start < nxt:
            out.append(row)
    return out


def _option_files(config: dict[str, Any]) -> list[Path]:
    start = date.fromisoformat(config["start"])
    end = date.fromisoformat(config["end"]) if config["end"] else date.today()
    root = default_history_store().base_dir
    out: list[Path] = []
    if not root.is_dir():
        return out
    for path in option_parquet_paths(root):
        try:
            expiry = date.fromisoformat(path.stem[6:])
        except ValueError:
            continue
        if start - timedelta(days=7) <= expiry <= end + timedelta(days=14):
            out.append(path)
    missing = root / "NIFTY_2024-12-26.parquet"
    if start <= date(2024, 12, 26) <= end + timedelta(days=14) and missing not in out:
        out.append(missing)
    return out
