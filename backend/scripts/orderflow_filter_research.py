"""Order-flow confirmation filters on paper slots 2, 4, 5, 6 and 7. Research only: no slot, assist or live change.

    cd backend && uv run python -m scripts.orderflow_filter_research [--runs 1000] [--workers 4]

Each slot runs as configured (real premiums from 2024-10-03, dated costs and lots, live timing). Every trade
gets candle-based order-flow features from the front future of its index (`app/research/orderflow.py`),
built from bars that ended by the signal bar's close. Filters keep or drop trades; nothing is re-simulated.

Windows. The futures 1m tape starts 2024-10-01 (Upstox's expired-contract history), so DEV is
2024-10-01..2024-12-31 and only the covered part of 2022-2024 can be filtered. OOS is 2025-01-01..2026-06-30
plus the forward period 2026-10-02..2026-11-27. The holdout 2026-07-01..2026-10-01 is not run.

Writes data/research/orderflow/{report.md, results.json, trades_<slot>.csv}.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from concurrent.futures import ProcessPoolExecutor
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from app.backtest.catalog import NIFTY_SYMBOL, parse_config
from app.backtest.execute import execute_run
from app.backtest.holdout import load_holdout, overlaps_holdout
from app.config import settings
from app.data.sessions import DEFAULT_INCLUDED_SESSION_TYPES
from app.research.orderflow import (
    FEATURE_WINDOWS,
    IST,
    FutureContract,
    Trade,
    features_at,
    filter_specs,
    front_contract,
    gate,
    load_futures,
    trade_stats,
)

LAG_S = 60  # live timing: the order works one minute after the signal bar ends
SESSION_BLOCK = (9 * 60, 16 * 60 + 10)

DD = {"use_wr": True, "max_trades_per_day": 10, "last_entry": "15:10"}
SLOTS: dict[str, dict[str, Any]] = {
    "2": {"label": "slot 2 · Price Channel 20", "underlying": "NIFTY", "tf": 5, "stop": 0.20, "body": {
        "strategy": "price_channel", "params": {"length": 20}, "symbol": NIFTY_SYMBOL, "timeframe": "5m",
        "sessions": list(DEFAULT_INCLUDED_SESSION_TYPES), "mode": "options", "strike_offset": 0,
        "slippage_points": 0.2, "live_timing": True, "option_fill": "delta_adjusted"}},
    "4": {"label": "slot 4 · PC20 + premium exits", "underlying": "NIFTY", "tf": 5, "stop": 0.20, "body": {
        "strategy": "price_channel", "params": {"length": 20}, "symbol": NIFTY_SYMBOL, "timeframe": "5m",
        "sessions": list(DEFAULT_INCLUDED_SESSION_TYPES), "mode": "options", "strike_offset": 0,
        "slippage_points": 0.2, "live_timing": True, "option_fill": "delta_adjusted", "exit_rule": "premium_1to2"}},
    "5": {"label": "slot 5 · dd_five_confirm long", "underlying": "NIFTY", "tf": 3, "stop": 0.10, "body": {
        "strategy": "dd_five_confirm", "params": {"mode": "long_only", **DD}, "symbol": NIFTY_SYMBOL,
        "timeframe": "3m", "sessions": ["normal"], "mode": "options", "strike_offset": 0, "strike_premium": 250,
        "slippage_points": 0.2, "live_timing": True, "exit_rule": "premium_trail_10"}},
    "6": {"label": "slot 6 · dd_five short", "underlying": "NIFTY", "tf": 3, "stop": 0.10, "body": {
        "strategy": "dd_five_confirm", "params": {"mode": "short_only", **DD}, "symbol": NIFTY_SYMBOL,
        "timeframe": "3m", "sessions": ["normal"], "mode": "options", "strike_offset": 0, "strike_premium": 250,
        "slippage_points": 0.2, "live_timing": True, "exit_rule": "premium_trail_10"}},
    "7": {"label": "slot 7 · SENSEX dd_five long", "underlying": "SENSEX", "tf": 3, "stop": 0.10, "body": {
        "strategy": "dd_five_confirm", "params": {"mode": "long_only", **DD}, "symbol": "SENSEX",
        "timeframe": "3m", "sessions": ["normal"], "mode": "options", "strike_offset": 0, "strike_premium": 800,
        "slippage_points": 0.65, "live_timing": True, "exit_rule": "premium_trail_10"}},
}
WINDOWS: dict[str, list[tuple[date, date]]] = {
    "dev": [(date(2024, 10, 1), date(2024, 12, 31))],
    "oos": [(date(2025, 1, 1), date(2026, 6, 30)), (date(2026, 10, 2), date(2026, 11, 27))],
}


def clock_block(now: datetime) -> str | None:
    local = now.astimezone(IST)
    minutes = local.hour * 60 + local.minute
    if local.weekday() < 5 and SESSION_BLOCK[0] <= minutes <= SESSION_BLOCK[1]:
        return "Research does not run from 09:00 through 16:10 IST on a weekday."
    return None


def _rows(path: Path) -> list[dict[str, Any]]:
    import duckdb

    con = duckdb.connect()
    try:
        cur = con.execute(
            "select time, open, high, low, close, volume, oi, session_type from read_parquet(?) order by time",
            [str(path)])
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, r)) for r in cur.fetchall()]
    finally:
        con.close()


def _run(spec: tuple[str, str, str, str]) -> tuple[str, str, list[dict[str, Any]], list[str]]:
    slot, window, start, end = spec
    if overlaps_holdout(date.fromisoformat(start), date.fromisoformat(end)):
        raise RuntimeError(f"{start}..{end} touches the holdout")
    body = dict(SLOTS[slot]["body"], start=start, end=end)
    out = execute_run(parse_config(body), lambda _e: None, hash_data=False)
    return slot, window, out["result"]["trades"], list(out.get("warnings") or [])


def _to_trade(row: dict[str, Any], stop: float, contracts: list[FutureContract]) -> tuple[Trade, dict[str, Any]] | None:
    opt = row.get("option") or {}
    if opt.get("net_pnl") is None:
        return None
    entry = int(row["entry_time"])
    side = 1 if str(row["direction"]).upper() == "LONG" else -1
    qty = int((opt.get("contract") or {}).get("lot_size") or row.get("lot_size") or 0) * int(row.get("lots") or 1)
    risk = stop * float(opt.get("entry_fill") or 0.0) * qty
    day = datetime.fromtimestamp(entry, IST).date()
    fut = front_contract(contracts, day)
    feats = features_at(fut.bars, fut.ends, entry - LAG_S, FEATURE_WINDOWS) if fut is not None else None
    t = Trade(entry, int(opt.get("exit_time") or row["exit_time"]), side, float(opt["net_pnl"]), risk, feats)
    info = {
        "entry_ist": datetime.fromtimestamp(entry, IST).strftime("%Y-%m-%d %H:%M"),
        "side": side, "net": t.net, "risk": round(risk, 2), "future": fut.name if fut else "",
        "premium_source": f"{opt.get('entry_source')}/{opt.get('exit_source')}",
    }
    if feats is not None:
        info.update({"cd15": round(feats.cd[15]), "cd30": round(feats.cd[30]), "d_price15": feats.d_price[15],
                     "d_oi15": feats.d_oi[15], "vol_ratio": None if feats.vol_ratio is None else round(feats.vol_ratio, 3)})
    return t, info


def _fmt(v: Any, nd: int = 0, pct: bool = False) -> str:
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return "—"
    if isinstance(v, float) and math.isinf(v):
        return "∞"
    s = f"{v:,.{nd}f}"
    return s + "%" if pct else s


def analyse(trades: dict[str, list[Trade]], runs: int) -> dict[str, Any]:
    """Per window: baseline and each filter on the trades that have features, plus the OOS gate."""
    out: dict[str, Any] = {}
    specs = filter_specs()
    for window, ts in trades.items():
        scored = [t for t in ts if t.features is not None]
        rows = {"all trades": trade_stats(ts, len(ts)), "baseline (scored)": trade_stats(scored, len(scored))}
        gates: dict[str, Any] = {}
        for sp in specs:
            kept = [t for t in scored if sp.base(t.features, t.side)]  # type: ignore[arg-type]
            rows[sp.name] = trade_stats(kept, len(scored))
            if window == "oos":
                g = gate(scored, kept, runs=runs)
                sens = {}
                for tag, fn in (("-20%", sp.low), ("+20%", sp.high)):
                    kv = [t for t in scored if fn(t.features, t.side)]  # type: ignore[arg-type]
                    gv = gate(scored, kv, runs=runs)
                    sens[tag] = {"stats": trade_stats(kv, len(scored)), "beats_random": bool(gv.get("beats_random")),
                                 "net_pctile": gv.get("net_pctile"), "pf_pctile": gv.get("pf_pctile")}
                g["sensitivity"] = sens
                g["passes"] = bool(g.get("beats_random") and g.get("top_survives")
                                   and all(s["beats_random"] for s in sens.values()))
                gates[sp.name] = g
        out[window] = {"n_all": len(ts), "n_scored": len(scored), "rows": rows, "gates": gates}
    return out


def _report(results: dict[str, Any], meta: dict[str, Any]) -> str:
    holdout = load_holdout()
    lines = [
        "# Order-flow filter research (candle proxy)",
        "",
        f"Run {meta['run_at']}. Research only: no paper slot, real assist or live code changed. "
        f"Holdout {holdout[0]}..{holdout[1]} not run. Random gate: {meta['runs']} draws per filter, seed 7.",
        "",
        "**Data limit.** Upstox serves expired futures 1m from 2024-10-01 only, so the order-flow features "
        "exist for DEV 2024-10-01..2024-12-31 (not 2022–2024) and OOS 2025-01-01..2026-06-30 + 2026-10-02..2026-11-27. "
        "SENSEX futures are stored only from 2026-08-31 (one contract, expiry 26 Nov; 38% of its minutes traded), "
        "so slot 7 has no DEV and only the forward weeks of OOS; it is reported but cannot pass.",
        "",
        "**Features** (front future, strategy timeframe bars anchored 09:15, bars ended by the signal bar close): "
        "est Δ = vol·(close−open)/max(high−low, 0.05); cdN = Σ est Δ over N bars has the trade's sign; "
        "oi15 = price moved the trade's way and OI rose over 15 bars (long / short build-up); "
        "vol1.5 = signal-bar volume > 1.5 × mean of the 20 bars before it; all = cd15 ∧ oi15 ∧ vol1.5. "
        "Lookbacks may span the previous session of the same contract.",
        "",
        "**Columns.** Kept % is of trades with features. Net is option P&L after charges and slippage (₹, one lot). "
        "Avg R = net / (stop × entry fill × qty): stop 20% for slots 2 and 4 (slot 2 has no premium stop; 20% is a "
        "nominal unit so it compares with slot 4), 10% for slots 5–7. Max DD from the exit-ordered equity.",
        "",
        "**Gate (OOS only).** Pass = net and PF above the random 90th percentile, after dropping the 10 best trades "
        "the net is still > 0 and above the random 90th percentile (same drop on each draw), and both ±20% "
        "threshold variants (windows 12/18, 24/36; volume 1.2/1.8) also beat the random 90th percentile on net and PF.",
        "",
    ]
    summary = ["## Summary", "", "| Strategy | Filter | OOS kept % | OOS net | OOS PF | net pctile | PF pctile | top-10 | ±20% | Verdict |",
               "|---|---|---:|---:|---:|---:|---:|---|---|---|"]
    detail: list[str] = []
    for slot, res in results.items():
        label = SLOTS[slot]["label"]
        detail += [f"## {label}", ""]
        for window in ("dev", "oos"):
            w = res.get(window)
            if w is None:
                continue
            detail += [f"**{window.upper()}** — {w['n_all']} trades, {w['n_scored']} with futures features.", "",
                       "| Book | Trades | Kept % | Win % | Avg R | Net ₹ | PF | Max DD ₹ |",
                       "|---|---:|---:|---:|---:|---:|---:|---:|"]
            for name, s in w["rows"].items():
                detail.append(f"| {name} | {s['trades']} | {_fmt(s['kept_pct'], 0, True)} | {_fmt(s['win_pct'], 1, True)} | "
                              f"{_fmt(s['avg_r'], 3)} | {_fmt(s['net'])} | {_fmt(s['pf'], 2)} | {_fmt(s['max_dd'])} |")
            detail.append("")
        oos = res.get("oos") or {}
        for name, g in (oos.get("gates") or {}).items():
            s = oos["rows"][name]
            if not g.get("testable"):
                summary.append(f"| {label} | {name} | {_fmt(s['kept_pct'], 0, True)} | {_fmt(s['net'])} | {_fmt(s['pf'], 2)} | — | — | — | — | not testable |")
                continue
            sens = " / ".join(f"{k} {'✓' if v['beats_random'] else '✗'}" for k, v in g["sensitivity"].items())
            verdict = "PASS" if g["passes"] else "fail"
            if slot == "7":
                verdict = "n/a (no DEV, thin SENSEX futures)" if not g["passes"] else "PASS? (thin data, not trusted)"
            summary.append(
                f"| {label} | {name} | {_fmt(s['kept_pct'], 0, True)} | {_fmt(s['net'])} | {_fmt(s['pf'], 2)} | "
                f"{_fmt(g['net_pctile'], 0)} | {_fmt(g['pf_pctile'], 0)} | {'✓' if g['top_survives'] else '✗'} | {sens} | {verdict} |")
    summary.append("")
    return "\n".join(lines + summary + detail)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--runs", type=int, default=1000)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--slots", default="2,4,5,6,7")
    args = ap.parse_args(argv)
    if settings.live_trading:
        print("LIVE_TRADING is true. Research does not run.", file=sys.stderr)
        return 2
    blocked = clock_block(datetime.now(IST))
    if blocked:
        print(blocked, file=sys.stderr)
        return 2
    slots = [s.strip() for s in args.slots.split(",") if s.strip()]
    specs = [(s, w, a.isoformat(), b.isoformat()) for s in slots for w, spans in WINDOWS.items() for a, b in spans
             if not (s == "7" and w == "dev")]
    print(f"{len(specs)} backtests on {args.workers} workers", flush=True)
    raw: dict[str, dict[str, list[dict[str, Any]]]] = {s: {} for s in slots}
    warnings: dict[str, list[str]] = {}
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        for slot, window, rows, warns in pool.map(_run, specs):
            raw[slot].setdefault(window, []).extend(rows)
            warnings.setdefault(slot, []).extend(warns[:3])
            print(f"  slot {slot} {window}: {len(rows)} trades", flush=True)

    out_dir = settings.data_dir / "research" / "orderflow"
    out_dir.mkdir(parents=True, exist_ok=True)
    futures: dict[tuple[str, int], list[FutureContract]] = {}
    results: dict[str, Any] = {}
    for slot in slots:
        cfg = SLOTS[slot]
        key = (cfg["underlying"], cfg["tf"])
        if key not in futures:
            futures[key] = load_futures(settings.candles_dir, cfg["underlying"], cfg["tf"], _rows)
        trades: dict[str, list[Trade]] = {}
        infos: list[dict[str, Any]] = []
        for window, rows in raw[slot].items():
            for row in rows:
                got = _to_trade(row, cfg["stop"], futures[key])
                if got is None:
                    continue
                trades.setdefault(window, []).append(got[0])
                infos.append({"window": window, **got[1]})
        results[slot] = analyse(trades, args.runs)
        if infos:
            cols = sorted({k for i in infos for k in i}, key=lambda c: list(infos[0]).index(c) if c in infos[0] else 99)
            with (out_dir / f"trades_slot{slot}.csv").open("w", newline="") as fh:
                wr = csv.DictWriter(fh, fieldnames=cols)
                wr.writeheader()
                wr.writerows(infos)
        print(f"slot {slot}: analysed", flush=True)

    meta = {"run_at": datetime.now(IST).strftime("%Y-%m-%d %H:%M IST"), "runs": args.runs,
            "windows": {w: [[a.isoformat(), b.isoformat()] for a, b in v] for w, v in WINDOWS.items()},
            "futures": {f"{u}/{tf}m": [{"name": c.name, "expiry": c.expiry.isoformat(), "bars": len(c.bars)} for c in cs]
                        for (u, tf), cs in futures.items()},
            "warnings": warnings}
    (out_dir / "results.json").write_text(json.dumps({"meta": meta, "results": results}, indent=1, default=str))
    text = _report(results, meta)
    (out_dir / "report.md").write_text(text)
    print(text)
    print(f"wrote {out_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
