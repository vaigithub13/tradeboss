"""Futures tick recorder: trade rows and aggressor side, batched JSONL, 16:35 Parquet compaction, and the rule that
a recorder failure never stops the feed. No socket is opened."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import date, datetime
from pathlib import Path

from google.protobuf.json_format import ParseDict

from app.data.store import set_overlay
from app.live.frames import FeedItem, encode_feed
from app.live.model import IST
from app.live.service import LiveConfig, LiveService
from app.live.ticks import FuturesTickRecorder, aggressor, parse_rows
from app.upstox.feed import MarketDataFeedV3_pb2 as pb

FUT = "NSE_FO|58875"
DAY = date(2026, 11, 30)


def ms(h: int, m: int, s: int = 0, day: date = DAY) -> int:
    return int(datetime(day.year, day.month, day.day, h, m, s, tzinfo=IST).timestamp() * 1000)


def fut_frame(ltt: int, ltp: float, vtt: int, bid: float, ask: float, *, ltq: int = 65, oi: float = 1e6,
              key: str = FUT) -> bytes:
    msg = pb.FeedResponse()
    ParseDict({"type": "live_feed", "currentTs": str(ltt), "feeds": {key: {"fullFeed": {"marketFF": {
        "ltpc": {"ltp": ltp, "ltt": str(ltt), "ltq": str(ltq)},
        "marketLevel": {"bidAskQuote": [{"bidQ": "650", "bidP": bid, "askQ": "325", "askP": ask}]},
        "vtt": str(vtt), "oi": oi}}}}}, msg)
    return msg.SerializeToString()


def wait_for(pred, seconds: float = 5.0) -> None:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if pred():
            return
        time.sleep(0.01)
    raise AssertionError("condition not met")


def test_aggressor_prefers_the_standing_quote_then_the_tick_rule() -> None:
    assert aggressor(100.10, 100.0, 100.10, 100.0, 0) == (1, "quote")
    assert aggressor(100.00, 100.0, 100.10, 100.05, 1) == (-1, "quote")
    assert aggressor(100.05, None, None, 100.0, -1) == (1, "tick")
    assert aggressor(100.05, None, None, 100.05, -1) == (-1, "tick")  # unchanged price keeps the last side


def test_rows_only_for_trades_of_wanted_keys_with_the_quote_before_the_trade() -> None:
    keys = {FUT: "NIFTY"}
    state: dict = {}
    first = fut_frame(ms(9, 15, 1), 26000.0, 1000, 25999.9, 26000.1)
    assert parse_rows(first, 1, keys, state) == []  # the first update only sets the day's volume
    buy = fut_frame(ms(9, 15, 2), 26000.1, 1130, 26000.0, 26000.2)  # printed at the ask standing before it
    [(sym, row)] = parse_rows(buy, 2, keys, state)
    assert sym == "NIFTY" and row["qty"] == 130 and row["side"] == 1 and row["rule"] == "quote"
    assert (row["bid"], row["ask"], row["bid_qty"], row["ask_qty"], row["oi"]) == (26000.0, 26000.2, 650, 325, 1e6)
    quote_only = fut_frame(ms(9, 15, 3), 26000.1, 1130, 25999.0, 26001.0)
    assert parse_rows(quote_only, 3, keys, state) == []  # no new volume, no row
    sell = fut_frame(ms(9, 15, 4), 25999.0, 1195, 25998.0, 26000.0)  # at the bid of the previous quote
    [(_, row)] = parse_rows(sell, 4, keys, state)
    assert row["side"] == -1 and row["qty"] == 65
    other = fut_frame(ms(9, 15, 5), 1.0, 99, 0.9, 1.1, key="NSE_FO|1")
    assert parse_rows(other, 5, keys, state) == []
    assert parse_rows(b"not a frame " + FUT.encode(), 6, keys, state) == []


def test_pre_open_rows_take_the_frame_day_and_a_new_day_resets_the_volume() -> None:
    keys = {FUT: "NIFTY"}
    state: dict = {}
    nov27 = date(2026, 11, 27)
    stale = ms(15, 39, 59, day=date(2026, 11, 26))  # pre-open frames still carry yesterday's last trade time
    assert parse_rows(fut_frame(stale, 26033.0, 3_000_000, 26030.0, 26035.0), 1, keys, state) == []
    msg = pb.FeedResponse()
    msg.ParseFromString(fut_frame(stale, 26033.0, 455, 26030.0, 26035.0))
    msg.currentTs = ms(9, 0, 11, day=nov27)
    assert parse_rows(msg.SerializeToString(), 2, keys, state) == []  # new day: 455 is a fresh baseline
    msg.feeds[FUT].fullFeed.marketFF.vtt = 520
    msg.currentTs = ms(9, 0, 16, day=nov27)
    [(_, row)] = parse_rows(msg.SerializeToString(), 3, keys, state)
    assert row["qty"] == 65 and row["ts_ms"] == stale and row["feed_ms"] == ms(9, 0, 16, day=nov27)


def test_recorder_batches_rows_and_compacts_to_parquet_after_1635(tmp_path: Path) -> None:
    import duckdb

    rec = FuturesTickRecorder(tmp_path, flush_every_s=0.05)
    rec.set_keys({FUT: "NIFTY"})
    rec.start()
    for i in range(6):
        rec.offer(fut_frame(ms(10, 0, i), 26000.0 + i * 0.05, 1000 + 65 * i, 25999.9 + i * 0.05, 26000.1 + i * 0.05), ms(10, 0, i))
    wait_for(lambda: rec.stats.rows == 5)
    rec.stop()
    jsonl = tmp_path / "NIFTY" / "2026-11-30.jsonl"
    assert len(jsonl.read_text().splitlines()) == 5
    assert rec.compact_due(datetime(2026, 11, 30, 16, 30, tzinfo=IST)) == []  # not yet 16:35
    assert jsonl.exists()
    [pq] = rec.compact_due(datetime(2026, 11, 30, 16, 35, tzinfo=IST))
    assert pq == tmp_path / "NIFTY" / "2026-11-30.parquet" and not jsonl.exists()
    rows = duckdb.connect().execute(f"select ts_ms, qty, side, rule from read_parquet('{pq}') order by ts_ms").fetchall()
    assert len(rows) == 5 and all(r[1] == 65 and r[2] == 1 for r in rows)
    # a later JSONL for the same day (a restart after the close) is merged, not lost
    jsonl.write_text(json.dumps({"ts_ms": ms(15, 29), "feed_ms": ms(15, 29), "recv_ms": 0, "key": FUT, "ltp": 1.0, "ltq": 65, "qty": 65,
                                 "vtt": 9999, "bid": None, "bid_qty": None, "ask": None, "ask_qty": None, "oi": 0.0,
                                 "side": -1, "rule": "tick"}) + "\n")
    rec.compact_due(datetime(2026, 12, 1, 9, 0, tzinfo=IST))  # an earlier day: compacted whatever the time
    assert duckdb.connect().execute(f"select count(*) from read_parquet('{pq}')").fetchone()[0] == 6


def test_a_failing_writer_is_counted_and_the_worker_keeps_going(tmp_path: Path) -> None:
    blocker = tmp_path / "ticks"
    blocker.write_text("a file where the folder should be")  # every write fails
    rec = FuturesTickRecorder(blocker, flush_every_s=0.02)
    rec.set_keys({FUT: "NIFTY"})
    rec.start()
    rec.offer(fut_frame(ms(10, 0), 26000.0, 1000, 25999.9, 26000.1), 1)
    rec.offer(fut_frame(ms(10, 1), 26000.1, 1065, 26000.0, 26000.2), 2)
    wait_for(lambda: rec.stats.errors > 0)
    rec.offer(fut_frame(ms(10, 2), 26000.2, 1130, 26000.1, 26000.3), 3)
    wait_for(lambda: rec.stats.rows == 2)  # still parsing after the failure
    assert rec._thread is not None and rec._thread.is_alive()  # noqa: SLF001
    rec.stop()


def test_offer_never_blocks_or_raises_when_the_queue_is_full(tmp_path: Path) -> None:
    rec = FuturesTickRecorder(tmp_path, max_queue=2)
    rec.set_keys({FUT: "NIFTY"})
    rec._thread = object()  # type: ignore[assignment]  # noqa: SLF001 - a worker that never drains
    t0 = time.monotonic()
    frame = b"x" * 50 + FUT.encode() + b"x" * 50
    for _ in range(1000):
        rec.offer(frame, 1)
    assert time.monotonic() - t0 < 0.5
    assert rec.stats.dropped == 998
    rec._thread = None  # noqa: SLF001


def test_frames_without_a_wanted_future_are_never_queued(tmp_path: Path) -> None:
    """Stock and option frames are dropped on the feed thread with a byte search: nothing is queued or parsed."""
    rec = FuturesTickRecorder(tmp_path, max_queue=10)
    rec.set_keys({FUT: "NIFTY"})
    rec._thread = object()  # type: ignore[assignment]  # noqa: SLF001 - a worker that never drains
    for _ in range(100):
        rec.offer(b"NSE_EQ|INE002A01018 and other keys" * 20, 1)
    assert rec._q.qsize() == 0  # noqa: SLF001
    assert rec.stats.skipped == 100 and rec.stats.dropped == 0
    rec.offer(b"..." + FUT.encode() + b"...", 1)
    assert rec._q.qsize() == 1  # noqa: SLF001
    rec._thread = None  # noqa: SLF001


def test_off_by_default_and_a_broken_recorder_never_stops_the_feed(tmp_path: Path) -> None:
    def cfg(on: bool) -> LiveConfig:
        return LiveConfig(candles_dir=tmp_path / "c", recordings_dir=tmp_path / "r", state_dir=tmp_path / "s",
                          instruments_dir=tmp_path / "i", tick_recorder_enabled=on, ticks_dir=tmp_path / "ticks")

    from app.data.store import CandleStore

    (tmp_path / "c").mkdir()
    assert LiveService(cfg(False), CandleStore(tmp_path / "c"), client_factory=lambda: None, enabled=False).ticks is None

    async def go() -> int:
        svc = LiveService(cfg(True), CandleStore(tmp_path / "c"), client_factory=lambda: None, enabled=False)
        assert svc.ticks is not None

        def boom(*_a: object) -> None:
            raise RuntimeError("disk on fire")

        svc.ticks.offer = boom  # type: ignore[method-assign]
        nifty = FeedItem("NSE_INDEX|Nifty 50", 26000.0, ms(10, 0, 5), 0, None, None, None, False)
        before = svc.engine.frames
        svc._on_frame(encode_feed([nifty], ms(10, 0, 5)), ms(10, 0, 5))  # noqa: SLF001
        return svc.engine.frames - before

    try:
        assert asyncio.run(go()) == 1
    finally:
        set_overlay(None)
