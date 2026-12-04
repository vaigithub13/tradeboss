"""Instrument master: dated daily snapshots of the NSE file + symbol search.

Upstox publishes the instrument master as a public gzipped JSON (refreshed ~6 AM IST; the file for
the day does not contain expired contracts). We keep EVERY day's raw file as
    <data>/instruments/YYYY-MM-DD/NSE.json.gz
so lot sizes, expiries and contracts that later expire are preserved for backtests.

The file is public: no token is involved (and none is ever sent to this host).
"""

from __future__ import annotations

import gzip
import json
import re
import threading
import time as _time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

import httpx

from app.data.publish import publish_file

IST = timezone(timedelta(hours=5, minutes=30))
NSE_INSTRUMENTS_URL = "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz"
BSE_INSTRUMENTS_URL = "https://assets.upstox.com/market-quote/instruments/exchange/BSE.json.gz"
SNAPSHOT_FILE = "NSE.json.gz"
BSE_SNAPSHOT_FILE = "BSE.json.gz"
#: the file is refreshed around 6 AM IST; do not snapshot earlier than this (it would be yesterday's)
SNAPSHOT_AFTER = time(6, 30)
_DATE_DIR = re.compile(r"^\d{4}-\d{2}-\d{2}$")

NIFTY_INDEX_KEY = "NSE_INDEX|Nifty 50"
VIX_KEY = "NSE_INDEX|India VIX"
SENSEX_INDEX_KEY = "BSE_INDEX|SENSEX"
BANKNIFTY_INDEX_KEY = "NSE_INDEX|Nifty Bank"

Kind = Literal["index", "equity", "future", "option"]
KINDS: tuple[Kind, ...] = ("index", "equity", "future", "option")


class SnapshotError(RuntimeError):
    pass


# ------------------------------------------------------------------ download + snapshots
#: waits between download attempts (seconds): a cut connection or a timeout is retried, a 4xx is not
DOWNLOAD_BACKOFF_S = (5.0, 20.0, 60.0)


def download_instruments(
    http: httpx.Client | None = None,
    url: str = NSE_INSTRUMENTS_URL,
    *,
    sleep: Callable[[float], None] = _time.sleep,
) -> bytes:
    """Raw exchange instrument gzip bytes. Public file: no Authorization header is ever sent.

    A transport error (the connection cut mid-body, a timeout) or a 5xx is retried after each wait in
    `DOWNLOAD_BACKOFF_S`."""
    own = http is None
    client = http or httpx.Client(timeout=60.0, follow_redirects=True)
    try:
        for attempt in range(len(DOWNLOAD_BACKOFF_S) + 1):
            try:
                resp = client.get(url, headers={"Accept": "*/*", "User-Agent": "TradeBoss/1.0"})
                resp.raise_for_status()
                return resp.content
            except (httpx.TransportError, httpx.HTTPStatusError) as exc:
                server_side = isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code >= 500
                if attempt == len(DOWNLOAD_BACKOFF_S) or not (isinstance(exc, httpx.TransportError) or server_side):
                    raise
                sleep(DOWNLOAD_BACKOFF_S[attempt])
        raise AssertionError("unreachable")
    finally:
        if own:
            client.close()


def download_nse(
    http: httpx.Client | None = None,
    url: str = NSE_INSTRUMENTS_URL,
    *,
    sleep: Callable[[float], None] = _time.sleep,
) -> bytes:
    """The raw NSE.json.gz bytes (compat wrapper)."""
    return download_instruments(http, url, sleep=sleep)


def download_bse(
    http: httpx.Client | None = None,
    url: str = BSE_INSTRUMENTS_URL,
    *,
    sleep: Callable[[float], None] = _time.sleep,
) -> bytes:
    """The raw BSE.json.gz bytes (includes BSE_INDEX + BSE_FO Sensex F&O)."""
    return download_instruments(http, url, sleep=sleep)


def parse_master(raw: bytes, *, require_key: str = NIFTY_INDEX_KEY) -> list[dict[str, Any]]:
    """Decode + sanity-check a raw instruments gzip. Raises SnapshotError for anything odd."""
    try:
        rows = json.loads(gzip.decompress(raw))
    except (OSError, EOFError, ValueError) as e:
        raise SnapshotError(f"instrument file is not valid gzip JSON: {type(e).__name__}") from None
    if not isinstance(rows, list) or len(rows) < 1000:
        raise SnapshotError("instrument file looks truncated (too few rows)")
    if not any(isinstance(r, dict) and r.get("instrument_key") == require_key for r in rows):
        raise SnapshotError(f"instrument file does not contain {require_key!r}")
    return rows


def snapshot_dir(base: Path, day: date) -> Path:
    return base / day.isoformat()


def snapshot_path(base: Path, day: date, filename: str = SNAPSHOT_FILE) -> Path:
    return snapshot_dir(base, day) / filename


def bse_snapshot_path(base: Path, day: date) -> Path:
    return snapshot_path(base, day, BSE_SNAPSHOT_FILE)


def list_snapshots(base: Path) -> list[date]:
    """Days that have an NSE snapshot. Served from the in-memory index; never walks the folder."""
    return list(_snapshot_days(base))


def latest_snapshot(base: Path) -> tuple[date, Path] | None:
    """Newest NSE snapshot. Served from the in-memory index; never walks the folder."""
    return _snapshot_latest(base)


def ist_now() -> datetime:
    return datetime.now(IST)


SnapshotOutcome = Literal["saved", "unchanged", "exists"]
#: written instead of NSE.json.gz when the file is identical to the previous snapshot
UNCHANGED_MARKER = "UNCHANGED"

#: filled only by refresh_snapshot_index. Frame and request paths read these and do not list the folder.
_MISSING = object()
_index_lock = threading.Lock()
_days_cache: dict[str, list[date]] = {}
_decisions_cache: dict[str, list[date]] = {}
_latest_cache: dict[str, tuple[date, Path] | None] = {}
_index_cache: dict[str, InstrumentIndex | None] = {}


def _base_key(base: Path) -> str:
    try:
        return str(base.resolve())
    except OSError:
        return str(base)


def _scan_snapshots(base: Path) -> tuple[list[date], list[date]]:
    """One walk of the dated snapshot folders. Not for the frame path."""
    files: list[date] = []
    decisions: list[date] = []
    if not base.is_dir():
        return files, decisions
    for p in base.iterdir():
        if not p.is_dir() or not _DATE_DIR.match(p.name):
            continue
        day = date.fromisoformat(p.name)
        if (p / SNAPSHOT_FILE).is_file():
            files.append(day)
            decisions.append(day)
        elif (p / UNCHANGED_MARKER).is_file():
            decisions.append(day)
    files.sort()
    decisions.sort()
    return files, decisions


def refresh_snapshot_index(base: Path) -> list[date]:
    """Rebuild the in-memory snapshot index. Call at startup and after the 08:30 download, not per frame."""
    files, decisions = _scan_snapshots(base)
    key = _base_key(base)
    latest = (files[-1], snapshot_path(base, files[-1])) if files else None
    with _index_lock:
        _days_cache[key] = files
        _decisions_cache[key] = decisions
        _latest_cache[key] = latest
        _index_cache.pop(key, None)
    return list(files)


def _remember(base: Path) -> str:
    key = _base_key(base)
    with _index_lock:
        if key not in _latest_cache:
            missing = True
        else:
            missing = False
    if missing:
        refresh_snapshot_index(base)
    return key


def _snapshot_days(base: Path) -> list[date]:
    key = _remember(base)
    with _index_lock:
        return _days_cache.get(key, [])


def _snapshot_decisions(base: Path) -> list[date]:
    key = _remember(base)
    with _index_lock:
        return _decisions_cache.get(key, [])


def _snapshot_latest(base: Path) -> tuple[date, Path] | None:
    key = _remember(base)
    with _index_lock:
        return _latest_cache.get(key)


@dataclass(frozen=True)
class SnapshotResult:
    day: date
    #: the file that holds today's content (for "unchanged": the earlier identical snapshot)
    path: Path
    outcome: SnapshotOutcome
    #: for "unchanged": the date of the snapshot it is identical to
    same_as: date | None = None

    @property
    def created(self) -> bool:
        return self.outcome == "saved"


def _same_content(a: bytes, b: bytes) -> bool:
    """Byte-identical, or identical once un-gzipped (the gzip header can carry a timestamp that
    differs between downloads of the very same file)."""
    if a == b:
        return True
    try:
        return gzip.decompress(a) == gzip.decompress(b)
    except (OSError, EOFError):
        return False


def snapshot_marker(base: Path, day: date) -> Path:
    return snapshot_dir(base, day) / UNCHANGED_MARKER


def snapshot_done(base: Path, day: date) -> bool:
    """Is there a decision for this day? (a snapshot, or a note that it equals an earlier one)"""
    return snapshot_path(base, day).is_file() or snapshot_marker(base, day).is_file()


def take_snapshot(
    base: Path,
    *,
    now: datetime | None = None,
    fetch: Callable[[], bytes] = download_nse,
    force: bool = False,
) -> SnapshotResult:
    """Save today's (IST) raw instrument file unless it already exists. Atomic; validated first.

    If the download is identical to the most recent earlier snapshot (weekends / holidays) it is
    NOT saved again: a tiny `UNCHANGED` note naming that snapshot is written instead, so "did
    today's job run" stays answerable and the startup fallback does not retry all day.
    `force` re-downloads and always writes the file."""
    day = (now or ist_now()).astimezone(IST).date()
    path = snapshot_path(base, day)
    if not force and snapshot_done(base, day):
        existing = path if path.is_file() else _marker_target(base, day)
        refresh_snapshot_index(base)
        return SnapshotResult(day, existing, "exists")
    raw = fetch()
    parse_master(raw)  # refuse to store garbage
    previous = [d for d in list_snapshots(base) if d < day]
    if not force and previous:
        prev_day = previous[-1]
        prev_path = snapshot_path(base, prev_day)
        if _same_content(raw, prev_path.read_bytes()):
            marker = snapshot_marker(base, day)
            note = f"{prev_day.isoformat()}\n"
            if not publish_file(marker, lambda tmp: tmp.write_text(note), accept=lambda tmp: tmp.stat().st_size > 0):
                raise SnapshotError("refusing to publish an empty snapshot note")
            refresh_snapshot_index(base)
            return SnapshotResult(day, prev_path, "unchanged", same_as=prev_day)
    if not raw:
        raise SnapshotError("refusing to publish an empty instrument file")
    if not publish_file(path, lambda tmp: tmp.write_bytes(raw), accept=lambda tmp: tmp.stat().st_size == len(raw)):
        raise SnapshotError("refusing to publish an empty instrument file")
    marker = snapshot_marker(base, day)
    if marker.exists():  # a forced re-download that turned out different from the earlier note
        marker.unlink()
    refresh_snapshot_index(base)
    return SnapshotResult(day, path, "saved")


def _marker_target(base: Path, day: date) -> Path:
    try:
        same = date.fromisoformat(snapshot_marker(base, day).read_text().strip())
        return snapshot_path(base, same)
    except (OSError, ValueError):
        return snapshot_path(base, day)


def snapshot_age(base: Path, today: date, is_trading_day: Callable[[date], bool]) -> tuple[date | None, int | None]:
    """The newest day with a snapshot decision (a file, or an `UNCHANGED` note) and how many trading days after
    it, up to and including `today`. (None, None) when there is no snapshot at all."""
    done = [d for d in _snapshot_decisions(base) if d <= today]
    if not done:
        return None, None
    latest = max(done)
    age, d = 0, latest
    while d < today:
        d += timedelta(days=1)
        if is_trading_day(d):
            age += 1
    return latest, age


def snapshot_due(base: Path, now: datetime | None = None) -> bool:
    """Startup fallback rule: nothing decided for today yet and it is past 06:30 IST."""
    n = (now or ist_now()).astimezone(IST)
    return n.time() >= SNAPSHOT_AFTER and not snapshot_done(base, n.date())


# ------------------------------------------------------------------ instruments + search
@dataclass(frozen=True)
class Instrument:
    key: str
    symbol: str  # trading_symbol, e.g. RELIANCE / NIFTY 27000 CE 29 DEC 26
    name: str
    kind: Kind
    segment: str
    instrument_type: str  # INDEX / EQ / FUT / CE / PE
    expiry: date | None = None
    strike: float | None = None
    lot_size: int | None = None
    underlying_key: str | None = None

    @property
    def has_oi(self) -> bool:
        return self.kind in ("future", "option")

    def as_dict(self) -> dict[str, Any]:
        return {
            "instrument_key": self.key,
            "symbol": self.symbol,
            "name": self.name,
            "kind": self.kind,
            "segment": self.segment,
            "instrument_type": self.instrument_type,
            "expiry": self.expiry.isoformat() if self.expiry else None,
            "strike": self.strike,
            "lot_size": self.lot_size,
            "underlying_key": self.underlying_key,
        }


def _expiry_date(ms: Any) -> date | None:
    if isinstance(ms, bool) or not isinstance(ms, int | float):
        return None
    return datetime.fromtimestamp(ms / 1000, IST).date()


def instrument_of(row: dict[str, Any]) -> Instrument | None:
    """One master row -> Instrument, or None if it is not something we offer:
    NSE indices/stocks + Nifty F&O + BankNifty futures (research volume), and BSE Sensex + Sensex F&O."""
    seg, typ, key = row.get("segment"), row.get("instrument_type"), row.get("instrument_key")
    if not isinstance(key, str) or not key:
        return None
    symbol = str(row.get("trading_symbol") or "")
    name = str(row.get("name") or row.get("short_name") or symbol)
    lot = row.get("lot_size")
    lot_size = int(lot) if isinstance(lot, int | float) and not isinstance(lot, bool) else None
    if seg == "NSE_INDEX" and typ == "INDEX":
        return Instrument(key, symbol or name, name, "index", seg, typ)
    if seg == "BSE_INDEX" and typ == "INDEX" and key == SENSEX_INDEX_KEY:
        return Instrument(key, symbol or name, name, "index", seg, typ)
    if seg == "NSE_EQ" and typ == "EQ":
        return Instrument(key, symbol, name, "equity", seg, typ, lot_size=lot_size)
    if seg in ("NSE_FO", "BSE_FO") and typ in ("FUT", "CE", "PE"):
        underlying = row.get("underlying_key")
        if seg == "NSE_FO":
            if underlying == NIFTY_INDEX_KEY:
                pass  # Nifty futures and options
            elif underlying == BANKNIFTY_INDEX_KEY and typ == "FUT":
                pass  # research: front BankNifty future for volume (options stay out)
            else:
                return None
        elif seg == "BSE_FO" and underlying != SENSEX_INDEX_KEY:
            return None
        strike = row.get("strike_price")
        return Instrument(
            key,
            symbol,
            name,
            "future" if typ == "FUT" else "option",
            seg,
            typ,
            expiry=_expiry_date(row.get("expiry")),
            strike=float(strike) if isinstance(strike, int | float) and typ != "FUT" else None,
            lot_size=lot_size,
            underlying_key=str(underlying) if isinstance(underlying, str) else None,
        )
    return None


def load_instruments(path: Path, *, require_key: str = NIFTY_INDEX_KEY) -> list[Instrument]:
    rows = parse_master(path.read_bytes(), require_key=require_key)
    return [i for r in rows if isinstance(r, dict) and (i := instrument_of(r)) is not None]


def load_instruments_day(base: Path, day: date) -> list[Instrument]:
    """NSE offerings for `day`, plus BSE/Sensex when that day's BSE snapshot (or marker) exists."""
    nse_path = snapshot_path(base, day)
    if not nse_path.is_file():
        nse_path = _marker_target(base, day)
    out = load_instruments(nse_path) if nse_path.is_file() else []
    bse_path = bse_snapshot_path(base, day)
    if not bse_path.is_file():
        # UNCHANGED note for BSE is stored as BSE.UNCHANGED next to BSE.json.gz
        marker = snapshot_dir(base, day) / f"BSE.{UNCHANGED_MARKER}"
        if marker.is_file():
            try:
                same = date.fromisoformat(marker.read_text().strip())
                bse_path = bse_snapshot_path(base, same)
            except (OSError, ValueError):
                bse_path = Path()
    if bse_path.is_file():
        out.extend(load_instruments(bse_path, require_key=SENSEX_INDEX_KEY))
    return out


_KIND_RANK = {"index": 0, "equity": 1, "future": 2, "option": 3}


class InstrumentIndex:
    """In-memory view of one snapshot."""

    def __init__(self, instruments: Iterable[Instrument], snapshot_day: date | None = None) -> None:
        self.snapshot_day = snapshot_day
        self.instruments = list(instruments)
        self._by_key = {i.key: i for i in self.instruments}

    def get(self, key: str) -> Instrument | None:
        return self._by_key.get(key)

    def search(
        self,
        query: str = "",
        kind: Kind | None = None,
        limit: int = 30,
        today: date | None = None,
        prefer: Callable[[Instrument], bool] | None = None,
    ) -> list[Instrument]:
        """Every whitespace-separated token must appear in symbol or name (case-insensitive).
        Ranking: exact symbol, symbol prefix, name prefix, other; then index < stock < future <
        option; derivatives by expiry then strike. Expired contracts are never offered.
        With an empty query, instruments for which `prefer` is true (e.g. data already stored)
        come first."""
        today = today or ist_now().date()
        tokens = query.lower().split()
        q = " ".join(tokens)
        scored: list[tuple[tuple[Any, ...], Instrument]] = []
        for i in self.instruments:
            if kind and i.kind != kind:
                continue
            if i.expiry is not None and i.expiry < today:
                continue
            sym, nm = i.symbol.lower(), i.name.lower()
            hay = f"{sym} {nm}"
            if any(t not in hay for t in tokens):
                continue
            if not tokens:
                rank = 4 if not (prefer and prefer(i)) else -1
            elif sym == q:
                rank = 0
            elif sym.startswith(q):
                rank = 1
            elif nm.startswith(q):
                rank = 2
            else:
                rank = 3
            scored.append(
                (
                    (
                        rank,
                        _KIND_RANK[i.kind],
                        i.expiry or date.max,
                        i.strike or 0.0,
                        i.instrument_type,
                        i.symbol,
                    ),
                    i,
                )
            )
        scored.sort(key=lambda p: p[0])
        return [i for _, i in scored[: max(1, limit)]]

    def front_future(
        self,
        today: date | None = None,
        *,
        underlying_key: str = NIFTY_INDEX_KEY,
    ) -> Instrument | None:
        """Nearest unexpired futures for `underlying_key` (Nifty by default; Sensex via SENSEX_INDEX_KEY)."""
        today = today or ist_now().date()
        futs = [
            i
            for i in self.instruments
            if i.kind == "future"
            and i.expiry
            and i.expiry >= today
            and (i.underlying_key or NIFTY_INDEX_KEY) == underlying_key
        ]
        return min(futs, key=lambda i: i.expiry or date.max) if futs else None


def current_index(base: Path) -> InstrumentIndex | None:
    """Index of the newest snapshot, from memory. The folder is listed only by refresh_snapshot_index."""
    key = _remember(base)
    with _index_lock:
        latest = _latest_cache.get(key)
        hit = _index_cache.get(key, _MISSING)
        if hit is not _MISSING:
            return hit
    if latest is None:
        with _index_lock:
            if _latest_cache.get(key) is None:
                _index_cache[key] = None
        return None
    day, _path = latest
    idx = InstrumentIndex(load_instruments_day(base, day), day)
    with _index_lock:
        if _latest_cache.get(key) == latest:
            _index_cache[key] = idx
        else:
            idx = _index_cache.get(key) or idx
    return idx


def index_on(base: Path, day: date) -> InstrumentIndex | None:
    """Index of the newest snapshot dated on or before `day` (a replay of a past day needs that day's contracts)."""
    days = [d for d in list_snapshots(base) if d <= day]
    if not days:
        return None
    d = days[-1]
    return InstrumentIndex(load_instruments_day(base, d), d)


def take_bse_snapshot(
    base: Path,
    *,
    now: datetime | None = None,
    fetch: Callable[[], bytes] = download_bse,
    force: bool = False,
) -> SnapshotResult:
    """Save today's BSE instrument master (Sensex index + BSE_FO) beside the NSE snapshot."""
    day = (now or ist_now()).astimezone(IST).date()
    path = bse_snapshot_path(base, day)
    marker = snapshot_dir(base, day) / f"BSE.{UNCHANGED_MARKER}"
    if not force and (path.is_file() or marker.is_file()):
        existing = path if path.is_file() else _bse_marker_target(base, day)
        refresh_snapshot_index(base)
        return SnapshotResult(day, existing, "exists")
    raw = fetch()
    parse_master(raw, require_key=SENSEX_INDEX_KEY)
    previous = [d for d in list_snapshots(base) if d < day and bse_snapshot_path(base, d).is_file()]
    if not force and previous:
        prev_day = previous[-1]
        prev_path = bse_snapshot_path(base, prev_day)
        if _same_content(raw, prev_path.read_bytes()):
            note = f"{prev_day.isoformat()}\n"
            snapshot_dir(base, day).mkdir(parents=True, exist_ok=True)
            if not publish_file(marker, lambda tmp: tmp.write_text(note), accept=lambda tmp: tmp.stat().st_size > 0):
                raise SnapshotError("refusing to publish an empty BSE snapshot note")
            refresh_snapshot_index(base)
            return SnapshotResult(day, prev_path, "unchanged", same_as=prev_day)
    if not raw:
        raise SnapshotError("refusing to publish an empty BSE instrument file")
    snapshot_dir(base, day).mkdir(parents=True, exist_ok=True)
    if not publish_file(path, lambda tmp: tmp.write_bytes(raw), accept=lambda tmp: tmp.stat().st_size == len(raw)):
        raise SnapshotError("refusing to publish an empty BSE instrument file")
    if marker.exists():
        marker.unlink()
    refresh_snapshot_index(base)
    return SnapshotResult(day, path, "saved")


def _bse_marker_target(base: Path, day: date) -> Path:
    try:
        same = date.fromisoformat((snapshot_dir(base, day) / f"BSE.{UNCHANGED_MARKER}").read_text().strip())
        return bse_snapshot_path(base, same)
    except (OSError, ValueError):
        return bse_snapshot_path(base, day)
