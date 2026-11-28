"""Order-flow confirmation filters from futures 1m candles (research only; nothing live reads this).

A candle is not a footprint, so delta here is an estimate: `volume * (close - open) / max(high - low, tick)`.
Features for a trade are built from the strategy-timeframe bars of the trade day's front future, and only
from bars that ended at least `lag_s` before the fill (live timing fills one minute after the signal bar,
so the signal bar itself is the last one seen). Nothing after that moment is read.

Filters (one direction each; `side` is +1 long, -1 short):
  cd<N>   sum of estimated delta over the last N bars has the trade's sign
  oi<N>   over the last N bars, price moved the trade's way AND open interest rose (long / short build-up)
  vol<x>  the last bar's volume is above x times the mean of the 20 bars before it
  all     cd15 and oi15 and vol1.5 together

The gate compares a filter with random subsets of the same size drawn from the same trades.
"""

from __future__ import annotations

import bisect
import json
import math
import random
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

IST = timezone(timedelta(hours=5, minutes=30))
TICK = 0.05
SESSION_START_MIN = 9 * 60 + 15
VOL_LOOKBACK = 20


# ---------------------------------------------------------------- bars
@dataclass(frozen=True)
class Bar:
    time: int  # bar start, epoch seconds
    end: int  # bar end, epoch seconds (exclusive)
    open: float
    high: float
    low: float
    close: float
    volume: float
    oi: float | None


def est_delta(bar: Bar, tick: float = TICK) -> float:
    return bar.volume * (bar.close - bar.open) / max(bar.high - bar.low, tick)


def _tf_start(ts: int, tf_min: int) -> int:
    """Start of the tf bar holding minute `ts`, anchored to 09:15 IST like the candle store."""
    local = datetime.fromtimestamp(ts, IST)
    mins = local.hour * 60 + local.minute
    offset = (mins - SESSION_START_MIN) % tf_min if mins >= SESSION_START_MIN else mins % tf_min
    return ts - offset * 60 - local.second


def resample(rows: Iterable[dict[str, Any]], tf_min: int) -> list[Bar]:
    """1m rows (time, open, high, low, close, volume, oi) sorted by time -> tf bars. OI is the bar's last value."""
    out: list[Bar] = []
    cur: dict[str, Any] | None = None
    for r in rows:
        start = _tf_start(int(r["time"]), tf_min)
        if cur is None or cur["time"] != start:
            if cur is not None:
                out.append(Bar(**cur))
            cur = {"time": start, "end": start + tf_min * 60, "open": float(r["open"]), "high": float(r["high"]),
                   "low": float(r["low"]), "close": float(r["close"]), "volume": float(r["volume"] or 0.0),
                   "oi": None if r.get("oi") is None else float(r["oi"])}
            continue
        cur["high"] = max(cur["high"], float(r["high"]))
        cur["low"] = min(cur["low"], float(r["low"]))
        cur["close"] = float(r["close"])
        cur["volume"] += float(r["volume"] or 0.0)
        if r.get("oi") is not None:
            cur["oi"] = float(r["oi"])
    if cur is not None:
        out.append(Bar(**cur))
    return out


# ---------------------------------------------------------------- features
@dataclass(frozen=True)
class Features:
    cd: dict[int, float]  # window -> cumulative estimated delta
    d_price: dict[int, float]  # window -> close change
    d_oi: dict[int, float | None]  # window -> OI change
    vol_ratio: float | None


def features_at(bars: Sequence[Bar], ends: Sequence[int], cutoff: int, windows: Iterable[int]) -> Features | None:
    """Features from the bars that ended at or before `cutoff`. `ends` is `[b.end for b in bars]` (sorted).

    None when there are fewer bars than the longest window plus one (no change can be measured)."""
    windows = sorted(set(windows))
    n = bisect.bisect_right(ends, cutoff)  # bars[:n] all ended by the cutoff
    need = max(max(windows) + 1, VOL_LOOKBACK + 1)
    if n < need:
        return None
    seen = bars[:n]
    last = seen[-1]
    cd = {w: sum(est_delta(b) for b in seen[-w:]) for w in windows}
    d_price = {w: last.close - seen[-w - 1].close for w in windows}
    d_oi: dict[int, float | None] = {}
    for w in windows:
        before = seen[-w - 1].oi
        d_oi[w] = None if before is None or last.oi is None else last.oi - before
    prior = [b.volume for b in seen[-VOL_LOOKBACK - 1:-1]]
    mean = sum(prior) / len(prior)
    ratio = last.volume / mean if mean > 0 else None
    return Features(cd, d_price, d_oi, ratio)


# ---------------------------------------------------------------- filters
Filter = Callable[[Features, int], bool]


def cd_filter(window: int) -> Filter:
    return lambda f, side: f.cd[window] * side > 0


def oi_filter(window: int) -> Filter:
    def check(f: Features, side: int) -> bool:
        d_oi = f.d_oi[window]
        return d_oi is not None and d_oi > 0 and f.d_price[window] * side > 0
    return check


def vol_filter(threshold: float) -> Filter:
    return lambda f, side: f.vol_ratio is not None and f.vol_ratio > threshold


def all_filter(cd_w: int, oi_w: int, vol_x: float) -> Filter:
    a, b, c = cd_filter(cd_w), oi_filter(oi_w), vol_filter(vol_x)
    return lambda f, side: a(f, side) and b(f, side) and c(f, side)


@dataclass(frozen=True)
class FilterSpec:
    name: str
    base: Filter
    low: Filter  # thresholds x 0.8
    high: Filter  # thresholds x 1.2


def _w(window: int, scale: float) -> int:
    return max(1, int(round(window * scale)))


def filter_specs() -> list[FilterSpec]:
    """The five filters, each with its -20% / +20% threshold variant (windows and volume multiple)."""
    out = []
    for w in (15, 30):
        out.append(FilterSpec(f"cd{w}", cd_filter(w), cd_filter(_w(w, 0.8)), cd_filter(_w(w, 1.2))))
    out.append(FilterSpec("oi15", oi_filter(15), oi_filter(12), oi_filter(18)))
    out.append(FilterSpec("vol1.5", vol_filter(1.5), vol_filter(1.2), vol_filter(1.8)))
    out.append(FilterSpec("all", all_filter(15, 15, 1.5), all_filter(12, 12, 1.2), all_filter(18, 18, 1.8)))
    return out


#: every window any spec reads, so one feature pass serves all of them
FEATURE_WINDOWS = (12, 15, 18, 24, 30, 36)


# ---------------------------------------------------------------- front future
@dataclass
class FutureContract:
    name: str
    expiry: date
    bars: list[Bar] = field(default_factory=list)
    ends: list[int] = field(default_factory=list)
    days: set[date] = field(default_factory=set)


def load_futures(candles_dir: Path, underlying: str, tf_min: int,
                 read_rows: Callable[[Path], list[dict[str, Any]]]) -> list[FutureContract]:
    """Every stored future of `underlying` (by meta name), resampled to tf. A contract stored twice keeps the
    copy with more rows."""
    best: dict[str, tuple[int, Path, date]] = {}
    for meta_path in sorted(candles_dir.glob("*/meta.json")):
        inst = json.loads(meta_path.read_text()).get("instrument") or {}
        if inst.get("instrument_type") != "FUT" or inst.get("name") != underlying:
            continue
        parquet = meta_path.parent / "1m.parquet"
        if not parquet.is_file():
            continue
        rows = read_rows(parquet)
        symbol = str(inst.get("symbol"))
        if symbol not in best or len(rows) > best[symbol][0]:
            best[symbol] = (len(rows), parquet, date.fromisoformat(inst["expiry"]))
    out = []
    for symbol, (_n, parquet, expiry) in sorted(best.items(), key=lambda kv: kv[1][2]):
        rows = [r for r in read_rows(parquet) if r.get("session_type") in (None, "normal", "weekend_full")]
        bars = resample(rows, tf_min)
        out.append(FutureContract(symbol, expiry, bars, [b.end for b in bars],
                                  {datetime.fromtimestamp(b.time, IST).date() for b in bars}))
    return out


def front_contract(contracts: Sequence[FutureContract], day: date) -> FutureContract | None:
    """The nearest expiry on or after `day` that has bars on that day."""
    for c in sorted(contracts, key=lambda c: c.expiry):
        if c.expiry >= day and day in c.days:
            return c
    return None


# ---------------------------------------------------------------- trades and statistics
@dataclass(frozen=True)
class Trade:
    entry_time: int
    exit_time: int
    side: int
    net: float
    risk: float  # rupees at 1R
    features: Features | None


def trade_stats(trades: Sequence[Trade], base_n: int) -> dict[str, Any]:
    nets = [t.net for t in sorted(trades, key=lambda t: t.exit_time)]
    wins = [v for v in nets if v > 0]
    losses = [v for v in nets if v <= 0]
    peak = equity = dd = 0.0
    for v in nets:
        equity += v
        peak = max(peak, equity)
        dd = max(dd, peak - equity)
    rs = [t.net / t.risk for t in trades if t.risk > 0]
    return {
        "trades": len(nets),
        "kept_pct": 100.0 * len(nets) / base_n if base_n else None,
        "win_pct": 100.0 * len(wins) / len(nets) if nets else None,
        "avg_r": sum(rs) / len(rs) if rs else None,
        "net": sum(nets),
        "pf": profit_factor(nets),
        "max_dd": dd,
    }


def profit_factor(nets: Iterable[float]) -> float | None:
    nets = list(nets)
    gain = sum(v for v in nets if v > 0)
    loss = -sum(v for v in nets if v < 0)
    if loss == 0:
        return math.inf if gain > 0 else None
    return gain / loss


def drop_top(nets: Sequence[float], n: int) -> list[float]:
    return sorted(nets, reverse=True)[n:]


def _pf_num(pf: float | None) -> float:
    return 0.0 if pf is None else pf


def random_baseline(nets: Sequence[float], k: int, runs: int, seed: int, top: int = 0) -> dict[str, list[float]]:
    """`runs` random subsets of size k (no replacement): their net, PF and net after dropping the top `top`."""
    rng = random.Random(seed)
    idx = list(range(len(nets)))
    out: dict[str, list[float]] = {"net": [], "pf": [], "net_top": []}
    for _ in range(runs):
        pick = [nets[i] for i in rng.sample(idx, k)]
        out["net"].append(sum(pick))
        out["pf"].append(_pf_num(profit_factor(pick)))
        out["net_top"].append(sum(drop_top(pick, top)))
    return out


def percentile_of(value: float, sample: Sequence[float]) -> float:
    """Share of `sample` strictly below `value`, in percent (ties count half)."""
    if not sample:
        return float("nan")
    below = sum(1 for s in sample if s < value)
    ties = sum(1 for s in sample if s == value)
    return 100.0 * (below + 0.5 * ties) / len(sample)


def quantile(sample: Sequence[float], q: float) -> float:
    s = sorted(sample)
    if not s:
        return float("nan")
    pos = q * (len(s) - 1)
    lo, hi = math.floor(pos), math.ceil(pos)
    return s[lo] + (s[hi] - s[lo]) * (pos - lo)


def gate(scored: Sequence[Trade], kept: Sequence[Trade], *, runs: int = 1000, seed: int = 7,
         top: int = 10) -> dict[str, Any]:
    """Filter vs random subsets of the same size. Passing needs net and PF above the random 90th percentile,
    and (after dropping the 10 best trades of each) a positive net that is still above the random 90th."""
    nets = [t.net for t in scored]
    k = len(kept)
    if k == 0 or k == len(nets):
        return {"k": k, "n": len(nets), "testable": False}
    rnd = random_baseline(nets, k, runs, seed, top)
    kn = [t.net for t in kept]
    net, pf = sum(kn), _pf_num(profit_factor(kn))
    net_top = sum(drop_top(kn, top))
    p90_net, p90_pf, p90_top = quantile(rnd["net"], 0.9), quantile(rnd["pf"], 0.9), quantile(rnd["net_top"], 0.9)
    return {
        "k": k,
        "n": len(nets),
        "testable": True,
        "net_pctile": percentile_of(net, rnd["net"]),
        "pf_pctile": percentile_of(pf, rnd["pf"]),
        "p90_net": p90_net,
        "p90_pf": p90_pf,
        "beats_random": net > p90_net and pf > p90_pf,
        "net_top": net_top,
        "p90_net_top": p90_top,
        "top_survives": k > top and net_top > 0 and net_top > p90_top,
    }
