"""Order-flow research features: estimated delta, 09:15 anchoring, no lookahead, filters and the random gate."""

from __future__ import annotations

from datetime import datetime

from app.research.orderflow import (
    IST,
    Bar,
    Features,
    Trade,
    cd_filter,
    est_delta,
    features_at,
    filter_specs,
    gate,
    oi_filter,
    percentile_of,
    resample,
    trade_stats,
    vol_filter,
)

DAY0 = int(datetime(2025, 3, 3, 9, 15, tzinfo=IST).timestamp())


def _bar(i: int, o: float, c: float, *, v: float = 100.0, oi: float | None = 1000.0, tf: int = 3) -> Bar:
    t = DAY0 + i * tf * 60
    return Bar(t, t + tf * 60, o, max(o, c) + 1, min(o, c) - 1, c, v, oi)


def test_est_delta_formula_and_tick_floor() -> None:
    b = Bar(0, 60, 100.0, 104.0, 100.0, 103.0, 200.0, None)
    assert est_delta(b) == 200.0 * 3.0 / 4.0
    flat = Bar(0, 60, 100.0, 100.0, 100.0, 100.0, 50.0, None)
    assert est_delta(flat) == 0.0  # no range: the tick floor avoids a division by zero


def test_resample_anchors_to_0915_and_keeps_last_oi() -> None:
    rows = [{"time": DAY0 + 60 * m, "open": 10 + m, "high": 11 + m, "low": 9 + m, "close": 10.5 + m,
             "volume": 1, "oi": 100 + m} for m in range(7)]
    bars = resample(rows, 3)
    assert [b.time for b in bars] == [DAY0, DAY0 + 180, DAY0 + 360]
    first = bars[0]
    assert (first.open, first.high, first.low, first.close, first.volume, first.oi) == (10, 13, 9, 12.5, 3, 102)


def test_features_never_read_a_bar_that_ended_after_the_cutoff() -> None:
    bars = [_bar(i, 100.0, 101.0) for i in range(40)]
    ends = [b.end for b in bars]
    cutoff = bars[30].end
    base = features_at(bars, ends, cutoff, (15, 30))
    # change every bar after the cutoff: a huge down bar right after it must not move anything
    changed = bars[:31] + [_bar(i, 200.0, 50.0, v=1e9, oi=0.0) for i in range(31, 40)]
    after = features_at(changed, [b.end for b in changed], cutoff, (15, 30))
    assert base == after
    # and a cutoff one second before a bar's end excludes that bar exactly
    spiky = bars[:30] + [_bar(30, 100.0, 90.0, v=5000.0, oi=9999.0)] + bars[31:]
    s_ends = [b.end for b in spiky]
    assert features_at(spiky, s_ends, cutoff - 1, (15, 30)) == features_at(bars[:30], ends[:30], cutoff, (15, 30))
    assert features_at(spiky, s_ends, cutoff, (15, 30)) != base


def test_features_need_enough_history() -> None:
    bars = [_bar(i, 100.0, 101.0) for i in range(20)]
    assert features_at(bars, [b.end for b in bars], bars[-1].end, (15,)) is None


def test_vol_ratio_uses_the_twenty_bars_before_the_last() -> None:
    bars = [_bar(i, 100.0, 101.0, v=100.0) for i in range(30)] + [_bar(30, 100.0, 101.0, v=300.0)]
    f = features_at(bars, [b.end for b in bars], bars[-1].end, (15,))
    assert f is not None and f.vol_ratio == 3.0


def test_filters_follow_the_trade_direction() -> None:
    up = Features({15: 500.0}, {15: 20.0}, {15: 300.0}, 2.0)
    assert cd_filter(15)(up, 1) and not cd_filter(15)(up, -1)
    assert oi_filter(15)(up, 1) and not oi_filter(15)(up, -1)  # price up + OI up = long build-up only
    covering = Features({15: 500.0}, {15: 20.0}, {15: -300.0}, 2.0)
    assert not oi_filter(15)(covering, 1)  # short covering is not a long build-up
    short_build = Features({15: -500.0}, {15: -20.0}, {15: 300.0}, 1.0)
    assert oi_filter(15)(short_build, -1) and cd_filter(15)(short_build, -1)
    assert vol_filter(1.5)(up, 1) and not vol_filter(1.5)(short_build, -1)
    names = [s.name for s in filter_specs()]
    assert names == ["cd15", "cd30", "oi15", "vol1.5", "all"]


def _trades(nets: list[float]) -> list[Trade]:
    return [Trade(i, i + 1, 1, v, 100.0, None) for i, v in enumerate(nets)]


def test_stats_and_drawdown() -> None:
    s = trade_stats(_trades([100.0, -50.0, -50.0, 200.0]), base_n=8)
    assert s["trades"] == 4 and s["kept_pct"] == 50.0 and s["win_pct"] == 50.0
    assert s["net"] == 200.0 and s["pf"] == 3.0 and s["max_dd"] == 100.0 and s["avg_r"] == 0.5


def test_gate_is_deterministic_and_rewards_a_perfect_filter() -> None:
    scored = _trades([float(v) for v in range(-50, 50)])
    best = [t for t in scored if t.net > 10]
    g1 = gate(scored, best, runs=200, seed=3)
    g2 = gate(scored, best, runs=200, seed=3)
    assert g1 == g2
    assert g1["beats_random"] and g1["net_pctile"] > 99
    worst = [t for t in scored if t.net < -10]
    assert not gate(scored, worst, runs=200, seed=3)["beats_random"]
    assert gate(scored, scored)["testable"] is False


def test_percentile_counts_ties_half() -> None:
    assert percentile_of(5.0, [1.0, 5.0, 9.0, 10.0]) == 37.5
