"""Estimated footprint (bid x ask volume per price) for Learn. Read-only, never trades.

Source: the raw feed recordings (`data/feed-recordings/YYYY-MM-DD.bin`). The Nifty index has no
volume, so the footprint uses the near-month NIFTY future, which is recorded in full mode with the
5-level depth.

Upstox sends snapshots, not every exchange trade. Between two updates of the future, the rise in
`vtt` (volume traded today) is the volume that traded; it is booked at the update's `ltp`. Its side
comes from the quote that stood *before* that update:

* ltp >= previous best ask  -> bought at the ask (buyer aggressive)
* ltp <= previous best bid  -> sold at the bid (seller aggressive)
* in between                -> tick rule (up = buy, down = sell, same = last side)

So this is an estimate. Several trades between two snapshots land on one price and one side.

Base data is kept per IST minute at the exchange tick, then grouped into the chart timeframe and the
row size on request. Past days are cached under `data/learn/footprint/` (untracked).
"""

from __future__ import annotations

import bisect
import gzip
import json
import logging
import struct
import threading
from dataclasses import dataclass, field
from datetime import date, datetime, time
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

log = logging.getLogger("tradeboss.learn.footprint")
IST = ZoneInfo("Asia/Kolkata")
MAGIC = b"TBFEED1\n"
_REC = struct.Struct(">BBQI")
MAX_PAYLOAD = 16 * 1024 * 1024
TICK = 0.05
OPEN = time(9, 15)
CLOSE = time(15, 30)
GAP_MS = 120_000  # a longer silence (reconnect) does not book the vtt jump
IMBALANCE = 3.0
CACHE_VERSION = 2
BIG_FLOOR = 1300  # quantity: updates at least this big are kept for the Big trades bubbles

UNDERLYING = {"NIFTY50": "NIFTY", "BANKNIFTY": "BANKNIFTY"}


def _px(p: float) -> int:
    """Price in exchange ticks (integer) so float noise never splits a row."""
    return int(round(p / TICK))


# ---------------------------------------------------------------- side of one update
def classify(ltp: float, bid: float | None, ask: float | None, prev_ltp: float | None, last_side: int) -> int:
    """+1 buyer aggressive, -1 seller aggressive."""
    if ask is not None and ask > 0 and ltp >= ask:
        return 1
    if bid is not None and bid > 0 and ltp <= bid:
        return -1
    if prev_ltp is not None:
        if ltp > prev_ltp:
            return 1
        if ltp < prev_ltp:
            return -1
    return last_side or 1


# ---------------------------------------------------------------- per-minute builder
@dataclass
class MinuteBook:
    """Volume per (IST minute start epoch, price tick) as [sell at bid, buy at ask]."""

    cells: dict[int, dict[int, list[int]]] = field(default_factory=dict)
    ohlc: dict[int, list[float]] = field(default_factory=dict)
    prev_vtt: int | None = None
    prev_ltp: float | None = None
    prev_ms: int | None = None
    bid: float | None = None
    ask: float | None = None
    side: int = 0
    #: [ltt_ms, ltp, quantity, side] of each update of at least BIG_FLOOR
    big: list[list[float]] = field(default_factory=list)

    def add(self, ltt_ms: int, ltp: float, vtt: int, bid: float | None, ask: float | None) -> None:
        """One update of the future. `bid`/`ask` are this update's best quote (used for the next)."""
        traded = 0
        if self.prev_vtt is not None and vtt > self.prev_vtt:
            if self.prev_ms is None or ltt_ms - self.prev_ms <= GAP_MS:
                traded = vtt - self.prev_vtt
        if self.prev_vtt is None or vtt >= self.prev_vtt:
            self.prev_vtt = vtt
        if traded > 0 and _in_session(ltt_ms):
            side = classify(ltp, self.bid, self.ask, self.prev_ltp, self.side)
            self.side = side
            minute = (ltt_ms // 60_000) * 60
            row = self.cells.setdefault(minute, {}).setdefault(_px(ltp), [0, 0])
            row[0 if side < 0 else 1] += traded
            if traded >= BIG_FLOOR:
                self.big.append([ltt_ms, ltp, traded, side])
            bar = self.ohlc.get(minute)
            if bar is None:
                self.ohlc[minute] = [ltp, ltp, ltp, ltp]
            else:
                bar[1] = max(bar[1], ltp)
                bar[2] = min(bar[2], ltp)
                bar[3] = ltp
        elif self.prev_ltp is not None and ltp != self.prev_ltp:
            self.side = 1 if ltp > self.prev_ltp else -1
        if ltt_ms:
            self.prev_ms = ltt_ms
        self.prev_ltp = ltp
        if bid and ask and 0 < bid < ask:  # closing snapshots carry nonsense quotes (bid above ask)
            self.bid, self.ask = bid, ask

    def to_json(self) -> dict[str, Any]:
        return {
            "v": CACHE_VERSION,
            "cells": {str(m): {str(p): v for p, v in rows.items()} for m, rows in self.cells.items()},
            "ohlc": {str(m): v for m, v in self.ohlc.items()},
            "big": self.big,
        }

    @classmethod
    def from_json(cls, body: dict[str, Any]) -> "MinuteBook":
        book = cls()
        book.cells = {int(m): {int(p): list(v) for p, v in rows.items()} for m, rows in body["cells"].items()}
        book.ohlc = {int(m): list(v) for m, v in body["ohlc"].items()}
        book.big = [list(v) for v in body.get("big", [])]
        return book


def _in_session(ltt_ms: int) -> bool:
    t = datetime.fromtimestamp(ltt_ms / 1000, IST).time()
    return OPEN <= t < CLOSE


# ---------------------------------------------------------------- grouping
def bar_start(minute: int, tf_min: int) -> int:
    """Start of the tf bar holding `minute`, anchored to 09:15 IST like the candle store."""
    local = datetime.fromtimestamp(minute, IST)
    anchor = int(datetime.combine(local.date(), OPEN, IST).timestamp())
    step = tf_min * 60
    return anchor + ((minute - anchor) // step) * step


def group(book: MinuteBook, tf_min: int, row: float) -> list[dict[str, Any]]:
    """Footprint bars: rows of [sell, buy] per price row, delta, POC, imbalances, running CVD."""
    row_ticks = max(1, int(round(row / TICK)))
    bars: dict[int, dict[str, Any]] = {}
    for minute in sorted(book.ohlc):
        start = bar_start(minute, tf_min)
        o, h, l, c = book.ohlc[minute]
        bar = bars.get(start)
        if bar is None:
            bar = bars[start] = {"t": start, "o": o, "h": h, "l": l, "c": c, "rows": {}}
        else:
            bar["h"] = max(bar["h"], h)
            bar["l"] = min(bar["l"], l)
            bar["c"] = c
        for p, (sell, buy) in book.cells.get(minute, {}).items():
            key = (p // row_ticks) * row_ticks
            cell = bar["rows"].setdefault(key, [0, 0])
            cell[0] += sell
            cell[1] += buy
    out: list[dict[str, Any]] = []
    cvd = 0
    for start in sorted(bars):
        bar = bars[start]
        rows = bar["rows"]
        keys = sorted(rows)
        sell = sum(v[0] for v in rows.values())
        buy = sum(v[1] for v in rows.values())
        delta = buy - sell
        cvd += delta
        poc = max(keys, key=lambda k: (rows[k][0] + rows[k][1], -k)) if keys else None
        cells = []
        for k in keys:
            s, b = rows[k]
            # diagonal: buyers at this row vs sellers one row lower, sellers vs buyers one row higher
            below = rows.get(k - row_ticks, [0, 0]) if k != keys[0] else None
            above = rows.get(k + row_ticks, [0, 0]) if k != keys[-1] else None
            buy_imb = below is not None and b > 0 and b >= IMBALANCE * max(below[0], 1)
            sell_imb = above is not None and s > 0 and s >= IMBALANCE * max(above[1], 1)
            imb = None
            if buy_imb and sell_imb:
                imb = "buy" if b >= s else "sell"
            elif buy_imb:
                imb = "buy"
            elif sell_imb:
                imb = "sell"
            cells.append({"p": round(k * TICK, 2), "s": s, "b": b, "imb": imb})
        out.append(
            {
                "t": start,
                "o": bar["o"],
                "h": bar["h"],
                "l": bar["l"],
                "c": bar["c"],
                "vol": buy + sell,
                "buy": buy,
                "sell": sell,
                "delta": delta,
                "cvd": cvd,
                "poc": round(poc * TICK, 2) if poc is not None else None,
                "stacked": _stacked(cells),
                "rows": cells,
            }
        )
    return out


def _stacked(cells: list[dict[str, Any]]) -> str | None:
    """Three or more imbalances of one side on neighbouring rows."""
    best: str | None = None
    run_side, run = None, 0
    for cell in cells:
        side = cell["imb"]
        if side is not None and side == run_side:
            run += 1
        else:
            run_side, run = side, 1 if side else 0
        if run_side and run >= 3:
            best = run_side
    return best


# ---------------------------------------------------------------- delta check for a signal
def delta_check(bars: list[dict[str, Any]], close_at: int, side: str, tf_min: int = 5, share: float = 0.10) -> str:
    """'yes' when the signal candle's futures delta points the trade's way with at least `share` of
    its volume, 'no' when it does not, '' when the footprint has no such candle."""
    start = close_at - tf_min * 60
    bar = next((b for b in bars if b["t"] == start), None)
    if bar is None or not bar["vol"]:
        return ""
    want = 1 if side == "buy" else -1
    ok = bar["delta"] * want > 0 and abs(bar["delta"]) >= share * bar["vol"]
    return "yes" if ok else "no"


# ---------------------------------------------------------------- reading recordings
def future_key(instruments_dir: Path, day: date, underlying: str) -> tuple[str, str, int] | None:
    """Near-month future (key, trading symbol, lot size) for `underlying` on `day`, from the saved instrument list."""
    from app.upstox.instruments import list_snapshots, snapshot_path

    days = [d for d in list_snapshots(instruments_dir) if d.isoformat() <= day.isoformat()]
    for folder_day in reversed(days):
        path = snapshot_path(instruments_dir, folder_day)
        if not path.is_file():
            continue
        rows = json.loads(gzip.decompress(path.read_bytes()))
        day_end = int(datetime.combine(day, time(23, 59), IST).timestamp() * 1000)
        futs = [
            r
            for r in rows
            if r.get("instrument_type") == "FUT"
            and r.get("underlying_symbol") == underlying
            and int(r.get("expiry") or 0) >= day_end - 86_400_000
        ]
        if futs:
            best = min(futs, key=lambda r: int(r["expiry"]))
            return (
                str(best["instrument_key"]),
                str(best.get("trading_symbol", best["instrument_key"])),
                int(best.get("lot_size") or 1),
            )
        return None
    return None


def read_ticks(path: Path, key: str, offset: int = 0) -> tuple[list[tuple[int, float, int, float | None, float | None]], int]:
    """(ltt_ms, ltp, vtt, best bid, best ask) of `key` from byte `offset`; returns the offset after the
    last complete record so a growing file can be followed."""
    from app.upstox.feed import MarketDataFeedV3_pb2 as pb

    needle = key.encode()
    ticks: list[tuple[int, float, int, float | None, float | None]] = []
    with path.open("rb") as fh:
        if offset == 0:
            if fh.read(len(MAGIC)) != MAGIC:
                raise ValueError(f"{path.name}: not a TradeBoss feed recording")
            offset = len(MAGIC)
        fh.seek(offset)
        while True:
            head = fh.read(_REC.size)
            if len(head) < _REC.size:
                break
            direction, kind, _wall, n = _REC.unpack(head)
            if n > MAX_PAYLOAD:
                raise ValueError(f"{path.name}: corrupt record at byte {offset}")
            payload = fh.read(n)
            if len(payload) < n:
                break
            offset += _REC.size + n
            if direction != 0 or kind != 0 or needle not in payload:
                continue
            msg = pb.FeedResponse()
            try:
                msg.ParseFromString(payload)
            except Exception:  # noqa: BLE001 - a bad frame is skipped, as the live engine does
                continue
            feed = msg.feeds.get(key)
            if feed is None or feed.WhichOneof("FeedUnion") != "fullFeed":
                continue
            if feed.fullFeed.WhichOneof("FullFeedUnion") != "marketFF":
                continue
            m = feed.fullFeed.marketFF
            quotes = m.marketLevel.bidAskQuote
            bid = quotes[0].bidP if quotes and quotes[0].bidP > 0 else None
            ask = quotes[0].askP if quotes and quotes[0].askP > 0 else None
            ticks.append((int(m.ltpc.ltt), float(m.ltpc.ltp), int(m.vtt), bid, ask))
    return ticks, offset


# ---------------------------------------------------------------- service with cache
class FootprintService:
    """Builds and caches the minute book per (day, key). Today's file is followed from its last offset."""

    def __init__(self, recordings_dir: Path, instruments_dir: Path, cache_dir: Path) -> None:
        self.recordings_dir = recordings_dir
        self.instruments_dir = instruments_dir
        self.cache_dir = cache_dir
        self._live: dict[tuple[str, str], tuple[MinuteBook, int]] = {}
        self._lock = threading.Lock()
        self._days: list[str] | None = None
        self._days_stamp: float | None = None

    def days(self) -> list[str]:
        try:
            stamp = self.recordings_dir.stat().st_mtime
        except OSError:
            stamp = None
        if self._days is not None and stamp == self._days_stamp:
            return list(self._days)
        found = sorted(p.stem for p in self.recordings_dir.glob("????-??-??.bin")) if self.recordings_dir.is_dir() else []
        self._days = found
        self._days_stamp = stamp
        return list(found)

    def _cache_path(self, day: date, key: str) -> Path:
        return self.cache_dir / f"{day.isoformat()}_{key.replace('|', '_')}.json.gz"

    def book(self, day: date, key: str, today: date) -> MinuteBook | None:
        path = self.recordings_dir / f"{day.isoformat()}.bin"
        cached = self._cache_path(day, key)
        if day < today and cached.is_file():
            body = json.loads(gzip.decompress(cached.read_bytes()))
            if body.get("v") == CACHE_VERSION:
                return MinuteBook.from_json(body)
        if not path.is_file():
            return None
        with self._lock:
            book, offset = self._live.get((day.isoformat(), key), (MinuteBook(), 0))
            ticks, offset = read_ticks(path, key, offset)
            for tick in ticks:
                book.add(*tick)
            if day < today:
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                cached.write_bytes(gzip.compress(json.dumps(book.to_json()).encode()))
                self._live.pop((day.isoformat(), key), None)
            else:
                self._live = {k: v for k, v in self._live.items() if k[0] == day.isoformat()}
                self._live[(day.isoformat(), key)] = (book, offset)
        return book

    def footprint(self, symbol: str, day: date, tf_min: int, row: float, today: date) -> dict[str, Any]:
        underlying = UNDERLYING.get(symbol)
        base = {"symbol": symbol, "day": day.isoformat(), "tf": tf_min, "row": row, "bars": []}
        if underlying is None:
            return {**base, "note": f"No futures footprint for {symbol}."}
        found = future_key(self.instruments_dir, day, underlying)
        if found is None:
            return {**base, "note": "No instrument list for that day."}
        key, name, lot = found
        book = self.book(day, key, today)
        if book is None:
            return {**base, "key": key, "future": name, "lot": lot, "note": "No feed recording for that day."}
        bars = group(book, tf_min, row)
        note = None if bars else "The recording has no traded updates of the future for that day."
        return {**base, "key": key, "future": name, "lot": lot, "bars": bars, "note": note}

    def big_trades(
        self,
        symbol: str,
        day: date,
        min_lots: float,
        today: date,
        index_closes: dict[int, float] | None = None,
    ) -> dict[str, Any]:
        """Updates of the future of at least `min_lots` lots, with the side of the aggressor. `index_closes`
        (minute start -> index close) moves each price onto the index chart: price - (future - index) of
        that minute (or the last minute before it with both)."""
        base: dict[str, Any] = {"symbol": symbol, "day": day.isoformat(), "minLots": min_lots, "trades": []}
        underlying = UNDERLYING.get(symbol)
        if underlying is None:
            return {**base, "note": f"No futures for {symbol}."}
        found = future_key(self.instruments_dir, day, underlying)
        if found is None:
            return {**base, "note": "No instrument list for that day."}
        key, name, lot = found
        book = self.book(day, key, today)
        if book is None:
            return {**base, "future": name, "lot": lot, "note": "No feed recording for that day."}
        basis: dict[int, float] = {}
        if index_closes:
            for minute, bar in book.ohlc.items():
                close = index_closes.get(minute)
                if close is not None:
                    basis[minute] = bar[3] - close
        known = sorted(basis)
        trades = []
        for ltt_ms, price, qty, side in book.big:
            if qty < min_lots * lot:
                continue
            minute = (int(ltt_ms) // 60_000) * 60
            shift = None
            if known:
                at = bisect.bisect_right(known, minute) - 1
                shift = basis[known[at]] if at >= 0 else basis[known[0]]
            trades.append(
                {
                    "t": int(ltt_ms) // 1000,
                    "p": round(price - shift, 2) if shift is not None else price,
                    "fp": price,
                    "q": int(qty),
                    "lots": round(qty / lot, 1),
                    "side": "buy" if side > 0 else "sell",
                }
            )
        return {**base, "future": name, "lot": lot, "mapped": bool(known), "trades": trades}

