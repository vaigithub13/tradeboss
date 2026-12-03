"""GET /api/candles and GET /api/symbols."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

from app.data.store import CandleStore
from app.main import app
from app.routes.candles import get_default_sessions, get_store
from tests.conftest import ist_ts

DEFAULT = ("normal", "weekend_full")


@pytest.fixture
def client(store: CandleStore) -> Iterator[TestClient]:
    app.dependency_overrides[get_store] = lambda: store
    app.dependency_overrides[get_default_sessions] = lambda: DEFAULT
    yield TestClient(app)
    app.dependency_overrides.clear()


def test_candles_basic(client: TestClient) -> None:
    res = client.get("/api/candles", params={"symbol": "NIFTY50", "timeframe": "1h"})
    assert res.status_code == 200
    body = res.json()
    assert body["symbol"] == "NIFTY50"
    assert body["timeframe"] == "1h"
    assert body["source_minutes"] == 5
    assert body["sessions"] == ["normal", "weekend_full"]
    assert len(body["candles"]) == 28
    assert body["candles"][0] == {
        "time": ist_ts(2024, 10, 28, 9, 15),
        "open": 100.0, "high": 113.0, "low": 99.0, "close": 112.0,
        "volume": 120.0, "oi": None,
    }  # fmt: skip


def test_candles_from_to_are_unix_seconds(client: TestClient) -> None:
    lo = ist_ts(2024, 10, 29, 9, 15)
    hi = ist_ts(2024, 10, 29, 9, 25)
    res = client.get(
        "/api/candles",
        params={"symbol": "NIFTY50", "timeframe": "5m", "from": lo, "to": hi},
    )
    assert res.status_code == 200
    assert [c["time"] for c in res.json()["candles"]] == [lo, lo + 300, lo + 600]


def test_sessions_param_overrides_default(client: TestClient) -> None:
    base = {"symbol": "NIFTY50", "timeframe": "1D"}
    assert len(client.get("/api/candles", params=base).json()["candles"]) == 4

    only_normal = client.get("/api/candles", params={**base, "sessions": "normal"}).json()
    assert only_normal["sessions"] == ["normal"]
    assert len(only_normal["candles"]) == 3

    everything = client.get(
        "/api/candles",
        params={**base, "sessions": "normal,weekend_full,special_short,muhurat"},
    ).json()
    assert len(everything["candles"]) == 6


def test_default_sessions_come_from_setting(store: CandleStore) -> None:
    app.dependency_overrides[get_store] = lambda: store
    app.dependency_overrides[get_default_sessions] = lambda: ("normal",)
    try:
        res = TestClient(app).get("/api/candles", params={"symbol": "NIFTY50", "timeframe": "1D"})
        assert res.json()["sessions"] == ["normal"]
        assert len(res.json()["candles"]) == 3
    finally:
        app.dependency_overrides.clear()


def test_unknown_session_type_422(client: TestClient) -> None:
    res = client.get(
        "/api/candles",
        params={"symbol": "NIFTY50", "timeframe": "5m", "sessions": "normal,saturday"},
    )
    assert res.status_code == 422
    assert "saturday" in res.json()["detail"]


def test_unknown_symbol_404(client: TestClient) -> None:
    res = client.get("/api/candles", params={"symbol": "NOPE", "timeframe": "5m"})
    assert res.status_code == 404


@pytest.mark.parametrize("tf", ["2m", "4h", "xyz"])
def test_unknown_timeframe_422(client: TestClient, tf: str) -> None:
    res = client.get("/api/candles", params={"symbol": "NIFTY50", "timeframe": tf})
    assert res.status_code == 422


@pytest.mark.parametrize("tf", ["1m", "3m"])
def test_timeframe_finer_than_base_data_422_with_reason(client: TestClient, tf: str) -> None:
    res = client.get("/api/candles", params={"symbol": "NIFTY50", "timeframe": tf})
    assert res.status_code == 422
    assert "5m" in res.json()["detail"]


def test_missing_params_422(client: TestClient) -> None:
    assert client.get("/api/candles").status_code == 422


def test_symbols_lists_available_timeframes_and_session_defaults(client: TestClient) -> None:
    res = client.get("/api/symbols")
    assert res.status_code == 200
    body = res.json()
    assert body["default_sessions"] == ["normal", "weekend_full"]
    assert body["session_types"] == ["normal", "weekend_full", "special_short", "muhurat"]
    assert body["timeframes"] == ["1m", "3m", "5m", "15m", "30m", "1h", "1D", "1W"]
    assert body["symbols"] == [
        {
            "symbol": "NIFTY50",
            "display_name": "NIFTY50",  # no meta.json written for this fixture
            "instrument_key": None,
            "kind": None,
            "base_timeframe": "5m",
            "available_timeframes": ["5m", "15m", "30m", "1h", "1D", "1W"],
            "first_time": ist_ts(2024, 10, 28, 9, 15),
            "last_time": ist_ts(2024, 11, 17, 10, 55),
        }
    ]


def test_stock_candles_run_two_at_a_time_and_never_hold_up_health(tmp_path, monkeypatch) -> None:
    """Six stock (NSE_EQ) candle requests at once: at most two read at a time, in their own threads, while
    /api/health and an index chart's candles still answer at once."""
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor

    from app.data.importer import build_frame, write_parquet
    import app.routes.candles as candles_route
    from tests.conftest import synthetic_raw_bars

    df, _ = build_frame(synthetic_raw_bars())
    for name in ("NIFTY50", "NSE_EQ_INE002A01018"):
        write_parquet(df, tmp_path / "candles" / name / "5m.parquet")
    store = CandleStore(tmp_path / "candles")
    app.dependency_overrides[get_store] = lambda: store
    app.dependency_overrides[get_default_sessions] = lambda: DEFAULT
    monkeypatch.setattr(candles_route, "_STOCK_POOL", ThreadPoolExecutor(max_workers=2, thread_name_prefix="t-eq"))

    release = threading.Event()
    lock = threading.Lock()
    running = {"now": 0, "peak": 0}
    real = candles_route._read_candles

    def slow(store_, sessions_, symbol, *rest):  # noqa: ANN001, ANN002
        if symbol.startswith("NSE_EQ_"):
            with lock:
                running["now"] += 1
                running["peak"] = max(running["peak"], running["now"])
            release.wait(10)
            with lock:
                running["now"] -= 1
        return real(store_, sessions_, symbol, *rest)

    monkeypatch.setattr(candles_route, "_read_candles", slow)
    try:
        with TestClient(app) as client:
            results: list[int] = []
            threads = [
                threading.Thread(target=lambda: results.append(client.get(
                    "/api/candles", params={"symbol": "NSE_EQ_INE002A01018", "timeframe": "5m", "limit": 50}).status_code))
                for _ in range(6)
            ]
            for t in threads:
                t.start()
            deadline = time.monotonic() + 5
            while running["now"] < 2 and time.monotonic() < deadline:
                time.sleep(0.01)
            time.sleep(0.2)  # the other four are queued, not reading
            assert running["now"] == 2

            t0 = time.perf_counter()
            assert client.get("/api/health").status_code == 200
            index = client.get("/api/candles", params={"symbol": "NIFTY50", "timeframe": "5m", "limit": 50})
            assert index.status_code == 200 and index.json()["candles"]
            assert time.perf_counter() - t0 < 2.0

            release.set()
            for t in threads:
                t.join(10)
            assert results == [200] * 6
            assert running["peak"] == 2
    finally:
        release.set()
        app.dependency_overrides.clear()


def test_a_symbol_can_never_leave_the_candles_folder(store: CandleStore, tmp_path) -> None:
    from app.data.store import SymbolNotFound

    for bad in ("..", "../candles/NIFTY50", "NIFTY50/../NIFTY50", ".hidden", "", "a\\b", "NIFTY50\x00"):
        with pytest.raises(SymbolNotFound):
            store.base_minutes(bad)
        with pytest.raises(SymbolNotFound):
            store.meta(bad)
    (store.base_dir / "EMPTY").mkdir()
    with pytest.raises(SymbolNotFound):
        store.base_minutes("EMPTY")  # a folder without candle files is not a symbol
    assert store.base_minutes("NIFTY50") == 5
