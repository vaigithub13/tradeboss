"""Futures tick recorder for footprint research: `data/ticks/<SYMBOL>/<YYYY-MM-DD>.parquet`.

The feed thread only calls `offer(raw, wall_ms)`: a non-blocking put of the raw frame on a bounded queue.
A full queue drops the frame and counts it; any error is counted and logged once. It never raises, so a
recorder failure cannot stop the feed. A worker thread parses the frames, keeps one row per trade update
of the wanted futures (traded volume went up), and appends rows in batches to
`<SYMBOL>/<day>.jsonl`. After `compact_at` (16:35 IST) the day's JSONL becomes Parquet (DuckDB), merged with
a Parquet already there, and the JSONL is removed. Earlier days left as JSONL are compacted on the next pass.

Row: ts_ms (exchange ltt of the last trade), feed_ms (the frame's exchange timestamp; names the day, because
pre-open frames still carry the previous close's ltt), recv_ms (wall), key, ltp, ltq, qty (vtt increase since the last row), vtt, bid,
bid_qty, ask, ask_qty, oi, side (+1 buyer / -1 seller aggressor), rule ("quote" when the trade printed at or
through the quote standing before it, else "tick" for the tick rule).

The Upstox feed sends snapshots, not every trade: one row can cover several trades (qty above ltq).

Exchange time names the file; the wall clock is only stored alongside it.
"""

from __future__ import annotations

import json
import logging
import queue
import threading
import time as _time
from dataclasses import dataclass, field
from datetime import date, datetime, time as dtime
from pathlib import Path
from typing import Any

from app.live.model import IST

log = logging.getLogger("tradeboss.live.ticks")

COLUMNS = ("ts_ms", "feed_ms", "recv_ms", "key", "ltp", "ltq", "qty", "vtt", "bid", "bid_qty", "ask", "ask_qty", "oi",
           "side", "rule")
_STOP = object()


def aggressor(ltp: float, bid: float | None, ask: float | None, prev_ltp: float | None, last_side: int) -> tuple[int, str]:
    """Side of a trade from the quote standing before it, else the tick rule (same rule as the Learn footprint)."""
    if ask is not None and ask > 0 and ltp >= ask:
        return 1, "quote"
    if bid is not None and bid > 0 and ltp <= bid:
        return -1, "quote"
    if prev_ltp is not None and ltp != prev_ltp:
        return (1 if ltp > prev_ltp else -1), "tick"
    return (last_side or 1), "tick"


@dataclass
class _KeyState:
    vtt: int | None = None
    ltp: float | None = None
    bid: float | None = None
    ask: float | None = None
    side: int = 0
    day: date | None = None


def parse_rows(raw: bytes, wall_ms: int, keys: dict[str, str], state: dict[str, _KeyState]) -> list[tuple[str, dict[str, Any]]]:
    """(symbol, row) for each wanted future in the frame whose traded volume went up. Updates `state`."""
    if not keys or not any(k.encode() in raw for k in keys):
        return []
    from app.upstox.feed import MarketDataFeedV3_pb2 as pb

    msg = pb.FeedResponse()
    try:
        msg.ParseFromString(raw)
    except Exception:  # noqa: BLE001 - a bad frame is skipped, as the engine does
        return []
    feed_ms = int(msg.currentTs) or int(wall_ms)
    day = datetime.fromtimestamp(feed_ms / 1000, IST).date()
    out: list[tuple[str, dict[str, Any]]] = []
    for key, symbol in keys.items():
        feed = msg.feeds.get(key)
        if feed is None or feed.WhichOneof("FeedUnion") != "fullFeed":
            continue
        if feed.fullFeed.WhichOneof("FullFeedUnion") != "marketFF":
            continue
        m = feed.fullFeed.marketFF
        st = state.setdefault(key, _KeyState())
        if st.day != day:  # a new session: volume traded today starts again
            state[key] = st = _KeyState(day=day)
        ltp, vtt = float(m.ltpc.ltp), int(m.vtt)
        quotes = m.marketLevel.bidAskQuote
        bid = float(quotes[0].bidP) if quotes and quotes[0].bidP > 0 else None
        ask = float(quotes[0].askP) if quotes and quotes[0].askP > 0 else None
        traded = vtt - st.vtt if st.vtt is not None and vtt > st.vtt else 0
        if traded > 0 and ltp > 0:
            side, rule = aggressor(ltp, st.bid, st.ask, st.ltp, st.side)
            st.side = side
            out.append((symbol, {
                "ts_ms": int(m.ltpc.ltt), "feed_ms": feed_ms, "recv_ms": int(wall_ms), "key": key, "ltp": ltp, "ltq": int(m.ltpc.ltq),
                "qty": traded, "vtt": vtt, "bid": bid, "bid_qty": int(quotes[0].bidQ) if quotes else None,
                "ask": ask, "ask_qty": int(quotes[0].askQ) if quotes else None, "oi": float(m.oi),
                "side": side, "rule": rule,
            }))
        if st.vtt is None or vtt >= st.vtt:
            st.vtt = vtt
        if ltp > 0:
            st.ltp = ltp
        if bid and ask and 0 < bid < ask:  # closing snapshots carry crossed quotes
            st.bid, st.ask = bid, ask
    return out


@dataclass
class TickRecorderStats:
    frames: int = 0
    #: frames offered that carry no wanted future (filtered on the feed thread with a byte search)
    skipped: int = 0
    rows: int = 0
    dropped: int = 0
    errors: int = 0
    last_error: str | None = None
    files: dict[str, int] = field(default_factory=dict)


class FuturesTickRecorder:
    def __init__(
        self,
        directory: Path,
        *,
        max_queue: int = 50_000,
        flush_rows: int = 5_000,
        flush_every_s: float = 2.0,
        compact_at: str = "16:35",
    ) -> None:
        self.directory = directory
        self.flush_rows = flush_rows
        self.flush_every_s = flush_every_s
        h, m = compact_at.split(":")
        self.compact_at = dtime(int(h), int(m))
        self.stats = TickRecorderStats()
        self._q: queue.Queue[Any] = queue.Queue(maxsize=max_queue)
        self._keys: dict[str, str] = {}
        self._wanted: tuple[dict[str, str], tuple[bytes, ...]] = ({}, ())  # keys and their bytes, swapped together
        self._state: dict[str, _KeyState] = {}
        self._buf: dict[tuple[str, date], list[dict[str, Any]]] = {}
        self._thread: threading.Thread | None = None
        self._io = threading.Lock()  # appends and compaction never overlap on one file
        self._warned = False

    # ---------------------------------------------------------------- loop thread (must never raise or block)
    def set_keys(self, keys: dict[str, str]) -> None:
        """{instrument key: symbol folder}. Swapped whole, so the worker sees an old or a new map, never half."""
        self._keys = dict(keys)
        self._wanted = (self._keys, tuple(k.encode() for k in self._keys))

    def offer(self, raw: bytes, wall_ms: int) -> None:
        try:
            keys, needles = self._wanted
            if self._thread is None or not keys:
                return
            if not any(n in raw for n in needles):  # no wanted future in this frame: never queued or parsed
                self.stats.skipped += 1
                return
            self._q.put_nowait((raw, wall_ms, keys))
        except queue.Full:
            self.stats.dropped += 1
        except Exception as exc:  # noqa: BLE001 - the feed goes on whatever happens here
            self._note(exc)

    # ---------------------------------------------------------------- lifecycle
    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="futures-ticks", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 10.0) -> None:
        thread, self._thread = self._thread, None
        if thread is None:
            return
        try:
            self._q.put(_STOP, timeout=timeout)
        except queue.Full:
            log.error("tick recorder queue full on stop; the last frames are lost")
        thread.join(timeout)

    # ---------------------------------------------------------------- worker
    def _note(self, exc: BaseException) -> None:
        self.stats.errors += 1
        self.stats.last_error = f"{type(exc).__name__}: {exc}"
        if not self._warned:
            self._warned = True
            log.error("futures tick recorder: %s (the feed is not affected; further errors are counted)",
                      self.stats.last_error)

    def _run(self) -> None:
        last_flush = _time.monotonic()
        while True:
            try:
                item = self._q.get(timeout=self.flush_every_s)
            except queue.Empty:
                item = None
            if item is _STOP:
                self._safe_flush()
                return
            if item is not None:
                raw, wall_ms, keys = item
                try:
                    self.stats.frames += 1
                    for symbol, row in parse_rows(raw, wall_ms, keys, self._state):
                        day = datetime.fromtimestamp(row["feed_ms"] / 1000, IST).date()
                        self._buf.setdefault((symbol, day), []).append(row)
                        self.stats.rows += 1
                except Exception as exc:  # noqa: BLE001
                    self._note(exc)
            pending = sum(len(v) for v in self._buf.values())
            if pending >= self.flush_rows or (pending and _time.monotonic() - last_flush >= self.flush_every_s):
                self._safe_flush()
                last_flush = _time.monotonic()

    def _safe_flush(self) -> None:
        try:
            self.flush()
        except Exception as exc:  # noqa: BLE001 - rows stay buffered and are tried again
            self._note(exc)

    def jsonl_path(self, symbol: str, day: date) -> Path:
        return self.directory / symbol / f"{day.isoformat()}.jsonl"

    def parquet_path(self, symbol: str, day: date) -> Path:
        return self.directory / symbol / f"{day.isoformat()}.parquet"

    def flush(self) -> None:
        with self._io:
            for (symbol, day), rows in list(self._buf.items()):
                if not rows:
                    continue
                path = self.jsonl_path(symbol, day)
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("a") as fh:
                    fh.write("".join(json.dumps(r, separators=(",", ":")) + "\n" for r in rows))
                self.stats.files[f"{symbol}/{day.isoformat()}"] = self.stats.files.get(f"{symbol}/{day.isoformat()}", 0) + len(rows)
                del self._buf[(symbol, day)]

    # ---------------------------------------------------------------- compaction (worker thread or a job thread)
    def compact_due(self, now: datetime) -> list[Path]:
        """Compact every JSONL of a day before today, and today's once the clock is past `compact_at`."""
        local = now.astimezone(IST)
        out: list[Path] = []
        for path in sorted(self.directory.glob("*/*.jsonl")):
            try:
                day = date.fromisoformat(path.stem)
            except ValueError:
                continue
            if day < local.date() or (day == local.date() and local.time() >= self.compact_at):
                try:
                    out.append(self.compact(path.parent.name, day))
                except Exception as exc:  # noqa: BLE001 - the JSONL stays and is tried again
                    log.error("tick compaction failed for %s: %s: %s", path, type(exc).__name__, exc)
        return out

    def compact(self, symbol: str, day: date) -> Path:
        import duckdb

        src, dst = self.jsonl_path(symbol, day), self.parquet_path(symbol, day)
        with self._io:
            if not src.exists():
                return dst
            tmp = dst.with_suffix(".parquet.tmp")
            cols = ", ".join(COLUMNS)
            types = ("{'ts_ms':'BIGINT','feed_ms':'BIGINT','recv_ms':'BIGINT','key':'VARCHAR','ltp':'DOUBLE','ltq':'BIGINT','qty':'BIGINT',"
                     "'vtt':'BIGINT','bid':'DOUBLE','bid_qty':'BIGINT','ask':'DOUBLE','ask_qty':'BIGINT','oi':'DOUBLE',"
                     "'side':'TINYINT','rule':'VARCHAR'}")
            new = f"select {cols} from read_json('{_q(src)}', format='newline_delimited', columns={types})"
            union = f"{new} union all select {cols} from read_parquet('{_q(dst)}')" if dst.exists() else new
            con = duckdb.connect()
            try:
                con.execute(f"copy (select distinct * from ({union}) order by ts_ms, vtt) to '{_q(tmp)}' "
                            "(format parquet, compression zstd)")
            finally:
                con.close()
            tmp.replace(dst)
            src.unlink()
        return dst

    def status(self) -> dict[str, Any]:
        s = self.stats
        return {"running": self._thread is not None, "keys": sorted(self._keys.values()), "frames": s.frames,
                "rows": s.rows, "skipped": s.skipped, "dropped": s.dropped, "errors": s.errors, "last_error": s.last_error,
                "queued": self._q.qsize()}


def _q(path: Path) -> str:
    return str(path).replace("'", "''")


def future_keys(index: Any, sensex: bool, sensex_key: str) -> dict[str, str]:
    """{key: folder} for the front Nifty future and, when Sensex is live, the front Sensex future."""
    out: dict[str, str] = {}
    if index is None:
        return out
    fut = index.front_future()
    if fut is not None:
        out[fut.key] = "NIFTY"
    if sensex:
        sx = index.front_future(underlying_key=sensex_key)
        if sx is not None:
            out[sx.key] = "SENSEX"
    return out

