"""Estimated futures footprint for Learn: side of each update, grouping, and reading recordings."""

from __future__ import annotations

import gzip
import json
import struct
from datetime import date, datetime
from zoneinfo import ZoneInfo

from google.protobuf.json_format import ParseDict

from app.learn_footprint import (
    FootprintService,
    MinuteBook,
    bar_start,
    classify,
    delta_check,
    future_key,
    group,
    read_ticks,
)
from app.upstox.feed import MarketDataFeedV3_pb2 as pb

IST = ZoneInfo("Asia/Kolkata")
KEY = "NSE_FO|58875"
DAY = date(2026, 11, 27)


def ms(h: int, m: int, s: int = 0) -> int:
    return int(datetime(2026, 11, 27, h, m, s, tzinfo=IST).timestamp() * 1000)


# ---------------------------------------------------------------- classify
def test_at_the_ask_is_a_buy_and_at_the_bid_is_a_sell():
    assert classify(100.5, 100.0, 100.5, 100.0, 0) == 1
    assert classify(100.0, 100.0, 100.5, 100.5, 0) == -1


def test_inside_the_spread_falls_back_to_the_tick_rule():
    assert classify(100.2, 100.0, 100.5, 100.1, -1) == 1
    assert classify(100.2, 100.0, 100.5, 100.3, 1) == -1
    assert classify(100.2, 100.0, 100.5, 100.2, -1) == -1


# ---------------------------------------------------------------- minute book
def test_vtt_rise_is_booked_on_the_side_of_the_quote_before_the_update():
    book = MinuteBook()
    book.add(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0)  # baseline, nothing booked
    book.add(ms(9, 15, 2), 100.0, 1065, 99.9, 100.1)  # 65 at the old ask -> buy
    book.add(ms(9, 15, 3), 99.9, 1195, 99.8, 99.9)  # 130 at the old bid -> sell
    minute = ms(9, 15) // 1000
    assert book.cells[minute][round(100.0 / 0.05)] == [0, 65]
    assert book.cells[minute][round(99.9 / 0.05)] == [130, 0]
    assert book.ohlc[minute] == [100.0, 100.0, 99.9, 99.9]


def test_pre_open_and_a_reconnect_gap_book_nothing():
    book = MinuteBook()
    book.add(ms(9, 7), 100.0, 500, 99.9, 100.0)
    book.add(ms(9, 15, 5), 100.0, 5000, 99.9, 100.0)  # auction jump after a long gap
    book.add(ms(9, 15, 6), 100.0, 5065, 99.9, 100.0)
    book.add(ms(9, 20), 100.0, 9000, 99.9, 100.0)  # silent for 4 minutes
    total = sum(sum(v) for rows in book.cells.values() for v in rows.values())
    assert total == 65


def test_nonsense_closing_quote_is_ignored():
    book = MinuteBook()
    book.add(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0)
    book.add(ms(9, 15, 2), 100.0, 1000, 120.0, 80.0)  # bid above ask
    assert (book.bid, book.ask) == (99.9, 100.0)


def test_book_survives_a_json_round_trip():
    book = MinuteBook()
    book.add(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0)
    book.add(ms(9, 15, 2), 100.0, 1065, 99.9, 100.1)
    again = MinuteBook.from_json(json.loads(json.dumps(book.to_json())))
    assert again.cells == book.cells and again.ohlc == book.ohlc


# ---------------------------------------------------------------- grouping
def _book(cells: dict[int, dict[float, list[int]]], ohlc: dict[int, list[float]]) -> MinuteBook:
    book = MinuteBook()
    book.cells = {m: {round(p / 0.05): v for p, v in rows.items()} for m, rows in cells.items()}
    book.ohlc = ohlc
    return book


def test_bars_anchor_to_0915():
    assert bar_start(ms(9, 19) // 1000, 5) == ms(9, 15) // 1000
    assert bar_start(ms(9, 20) // 1000, 5) == ms(9, 20) // 1000
    assert bar_start(ms(9, 44) // 1000, 15) == ms(9, 30) // 1000


def test_group_sums_rows_delta_poc_and_cvd():
    m1, m2, m3 = ms(9, 15) // 1000, ms(9, 16) // 1000, ms(9, 20) // 1000
    book = _book(
        {
            m1: {100.0: [10, 30], 100.5: [5, 5]},
            m2: {101.0: [45, 10]},
            m3: {101.0: [0, 20]},
        },
        {m1: [100.0, 100.5, 100.0, 100.5], m2: [100.5, 101.0, 100.5, 101.0], m3: [101.0, 101.0, 101.0, 101.0]},
    )
    bars = group(book, 5, 1.0)
    assert [b["t"] for b in bars] == [m1, m3]
    first = bars[0]
    assert (first["o"], first["h"], first["l"], first["c"]) == (100.0, 101.0, 100.0, 101.0)
    assert [(c["p"], c["s"], c["b"]) for c in first["rows"]] == [(100.0, 15, 35), (101.0, 45, 10)]
    assert first["vol"] == 105 and first["delta"] == -15 and first["poc"] == 101.0
    assert bars[1]["delta"] == 20 and bars[1]["cvd"] == 5


def test_diagonal_and_stacked_imbalances():
    m = ms(9, 15) // 1000
    book = _book(
        {m: {100.0: [10, 0], 101.0: [2, 40], 102.0: [3, 50], 103.0: [1, 60], 104.0: [0, 0]}},
        {m: [100.0, 104.0, 100.0, 103.0]},
    )
    rows = group(book, 5, 1.0)[0]
    by_price = {c["p"]: c["imb"] for c in rows["rows"]}
    assert by_price[101.0] == "buy"  # 40 bought vs 10 sold one row lower
    assert by_price[102.0] == "buy" and by_price[103.0] == "buy"
    assert by_price[100.0] is None  # lowest row has no row below
    assert rows["stacked"] == "buy"


# ---------------------------------------------------------------- delta check
def test_delta_check_needs_the_trade_side_and_ten_percent():
    t = ms(10, 0) // 1000
    bars = [{"t": t, "vol": 1000, "delta": 150}]
    assert delta_check(bars, t + 300, "buy") == "yes"
    assert delta_check(bars, t + 300, "sell") == "no"
    assert delta_check([{"t": t, "vol": 1000, "delta": 50}], t + 300, "buy") == "no"
    assert delta_check(bars, t + 900, "buy") == ""


# ---------------------------------------------------------------- recordings
def _frame(ltt: int, ltp: float, vtt: int, bid: float, ask: float, key: str = KEY) -> bytes:
    msg = pb.FeedResponse()
    ParseDict(
        {
            "type": "live_feed",
            "currentTs": str(ltt),
            "feeds": {
                key: {
                    "fullFeed": {
                        "marketFF": {
                            "ltpc": {"ltp": ltp, "ltt": str(ltt), "ltq": "65"},
                            "marketLevel": {"bidAskQuote": [{"bidQ": "65", "bidP": bid, "askQ": "65", "askP": ask}]},
                            "vtt": str(vtt),
                        }
                    }
                }
            },
        },
        msg,
    )
    return msg.SerializeToString()


def _write(path, frames: list[bytes], tail: bytes = b"") -> None:
    with path.open("wb") as fh:
        fh.write(b"TBFEED1\n")
        for raw in frames:
            fh.write(struct.pack(">BBQI", 0, 0, 0, len(raw)) + raw)
        fh.write(tail)


def test_read_ticks_filters_the_key_and_follows_a_growing_file(tmp_path):
    path = tmp_path / "2026-11-27.bin"
    one = _frame(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0)
    other = _frame(ms(9, 15, 1), 5.0, 10, 4.9, 5.0, key="NSE_FO|1")
    two = _frame(ms(9, 15, 2), 100.0, 1065, 99.9, 100.1)
    half = struct.pack(">BBQI", 0, 0, 0, len(two)) + two[:5]
    _write(path, [one, other], tail=half)
    ticks, offset = read_ticks(path, KEY)
    assert ticks == [(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0)]
    _write(path, [one, other, two])
    more, end = read_ticks(path, KEY, offset)
    assert more == [(ms(9, 15, 2), 100.0, 1065, 99.9, 100.1)] and end == path.stat().st_size


def _instruments(root, day: str) -> None:
    folder = root / day
    folder.mkdir(parents=True)
    rows = [
        {"instrument_key": KEY, "trading_symbol": "NIFTY FUT 29 DEC 26", "instrument_type": "FUT",
         "underlying_symbol": "NIFTY", "expiry": 1798568999000, "lot_size": 65},
        {"instrument_key": "NSE_FO|54749", "trading_symbol": "NIFTY FUT 25 JAN 27", "instrument_type": "FUT",
         "underlying_symbol": "NIFTY", "expiry": 1800901799000},
        {"instrument_key": "NSE_FO|47835", "trading_symbol": "NIFTY 25700 CE", "instrument_type": "CE",
         "underlying_symbol": "NIFTY", "expiry": 1796000000000},
    ]
    (folder / "NSE.json.gz").write_bytes(gzip.compress(json.dumps(rows).encode()))


def test_future_key_picks_the_near_month(tmp_path):
    _instruments(tmp_path, "2026-11-26")
    assert future_key(tmp_path, DAY, "NIFTY") == (KEY, "NIFTY FUT 29 DEC 26", 65)
    assert future_key(tmp_path, date(2026, 11, 25), "NIFTY") is None


def test_service_builds_and_caches_a_past_day(tmp_path):
    rec, ins, cache = tmp_path / "rec", tmp_path / "ins", tmp_path / "cache"
    rec.mkdir()
    _instruments(ins, "2026-11-27")
    _write(rec / "2026-11-27.bin", [
        _frame(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0),
        _frame(ms(9, 15, 2), 100.0, 1065, 99.9, 100.1),
        _frame(ms(9, 16, 0), 99.9, 1195, 99.8, 99.9),
    ])
    service = FootprintService(rec, ins, cache)
    body = service.footprint("NIFTY50", DAY, 5, 1.0, today=date(2026, 11, 28))
    assert body["future"] == "NIFTY FUT 29 DEC 26" and body["lot"] == 65
    assert len(body["bars"]) == 1 and body["bars"][0]["buy"] == 65 and body["bars"][0]["sell"] == 130
    assert list(cache.iterdir())
    (rec / "2026-11-27.bin").unlink()
    again = FootprintService(rec, ins, cache).footprint("NIFTY50", DAY, 5, 1.0, today=date(2026, 11, 28))
    assert again["bars"] == body["bars"]
    assert service.footprint("SENSEX", DAY, 5, 1.0, today=DAY)["bars"] == []


# ---------------------------------------------------------------- signal tag + stats
def test_review_tags_signals_with_the_footprint_delta(tmp_path):
    from app.learn_signals import stats_book, tag_delta

    _instruments(tmp_path / "instruments", "2026-11-27")
    (tmp_path / "feed-recordings").mkdir()
    _write(tmp_path / "feed-recordings" / "2026-11-27.bin", [
        _frame(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0),
        _frame(ms(9, 16, 0), 100.1, 1650, 100.0, 100.1),  # 650 bought at the ask
    ])
    close_at = ms(9, 20) // 1000
    rows = [
        {"symbol": "NIFTY50", "side": "buy", "time": close_at, "status": "TP", "r": 2},
        {"symbol": "NIFTY50", "side": "sell", "time": close_at, "status": "SL", "r": -1},
        {"symbol": "SENSEX", "side": "buy", "time": close_at, "status": "SL", "r": -1},
    ]
    tag_delta(tmp_path, rows, DAY)
    assert [row["delta"] for row in rows] == ["yes", "no", ""]
    book = stats_book(rows)
    assert book["Δ✓"]["tp"] == 1 and book["Δ✓"]["signals"] == 1
    assert book["Δ✗"]["sl"] == 1 and book["Δ✗"]["signals"] == 1


# ---------------------------------------------------------------- big trades
def test_big_prints_are_kept_with_their_side():
    book = MinuteBook()
    book.add(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0)
    book.add(ms(9, 15, 2), 100.0, 1000 + 6500, 99.9, 100.1)  # 6500 at the ask: big buy
    book.add(ms(9, 15, 3), 100.05, 1000 + 6500 + 65, 100.0, 100.1)  # small, not kept
    book.add(ms(9, 15, 4), 99.9, 1000 + 6500 + 65 + 1950, 99.8, 99.9)  # 1950 at the bid: kept (floor 1300)
    assert book.big == [[ms(9, 15, 2), 100.0, 6500, 1], [ms(9, 15, 4), 99.9, 1950, -1]]
    again = MinuteBook.from_json(json.loads(json.dumps(book.to_json())))
    assert again.big == book.big


def test_big_trades_filter_by_lots_and_move_onto_the_index(tmp_path):
    rec, ins = tmp_path / "rec", tmp_path / "ins"
    rec.mkdir()
    _instruments(ins, "2026-11-27")
    _write(rec / "2026-11-27.bin", [
        _frame(ms(9, 15, 1), 100.0, 1000, 99.9, 100.0),
        _frame(ms(9, 15, 2), 100.0, 7500, 99.9, 100.1),  # 100 lots bought
        _frame(ms(9, 16, 5), 99.9, 9450, 99.8, 99.9),  # 30 lots sold
    ])
    service = FootprintService(rec, ins, tmp_path / "cache")
    minute = ms(9, 15) // 1000
    body = service.big_trades("NIFTY50", DAY, 100, date(2026, 11, 28), {minute: 90.0})
    assert body["future"] == "NIFTY FUT 29 DEC 26" and body["mapped"] is True
    assert body["trades"] == [{"t": ms(9, 15, 2) // 1000, "p": 90.0, "fp": 100.0, "q": 6500, "lots": 100.0, "side": "buy"}]
    small = service.big_trades("NIFTY50", DAY, 20, date(2026, 11, 28), {minute: 90.0})
    assert [t["side"] for t in small["trades"]] == ["buy", "sell"]
    assert small["trades"][1]["p"] == 89.9  # 9:16 has no index close: the 9:15 shift (10) is used
    assert service.big_trades("SENSEX", DAY, 100, DAY)["trades"] == []
