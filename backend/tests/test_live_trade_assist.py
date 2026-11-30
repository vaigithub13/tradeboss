"""Live-trade visibility for the real assist: the +1R lock setting, the lock row in the journal, the open real
contract held on the feed, and the read-only premium view. No broker, no network."""

from __future__ import annotations

from types import SimpleNamespace

from app.live.model import Bar
from app.paper.assist import AssistJournal, normalise_settings, rule_followed
from app.paper.real import paper_trade_key
from app.routes import paper as paper_routes
from tests.test_option_key_priority import service

DAY = "2026-11-27"
FILL_TIME = 1_795_000_000


def test_the_lock_setting_defaults_on_and_can_be_turned_off() -> None:
    assert normalise_settings({})["lock_1r_at_2r"] is True
    assert normalise_settings({"lock_1r_at_2r": False})["lock_1r_at_2r"] is False


def _taken(journal: AssistJournal) -> str:
    key = paper_trade_key(slot="5", day=DAY, fill_time=FILL_TIME)
    journal.take({
        "key": key, "slot": "5", "day": DAY, "fill_time": FILL_TIME, "fill_price": 200.0,
        "entry_time": FILL_TIME + 20, "lot_size": 65, "sl_set": True, "trailing": True, "stop_frac": 0.10,
        "contract": "NIFTY 25700 CE 01 DEC 26",
    })
    return key


def test_a_lock_row_moves_the_stop_and_does_not_count_as_a_late_paper_trail(tmp_path) -> None:
    journal = AssistJournal(tmp_path)
    key = _taken(journal)
    saved = journal.log_trail({
        "key": key, "paper_stop": 0.0, "real_stop": 220.0, "moved_at": FILL_TIME + 600,
        "updated_at": FILL_TIME + 605, "kind": "lock_1r",
    })
    assert saved["stop"] == 220.0
    assert saved["trails"][-1]["kind"] == "lock_1r"
    assert rule_followed(saved)["trails_on_time"] is True


def test_an_open_real_contract_is_held_on_the_feed(tmp_path) -> None:
    svc = service(tmp_path)
    svc.paper = SimpleNamespace(held_keys=lambda: set(), atm_keys=lambda: set())
    sent: list[list[str]] = []
    svc.connection = SimpleNamespace(set_keys=lambda keys: sent.append(list(keys)))
    assert svc.set_assist_keys({"NSE_FO|REAL"}) is True
    assert "NSE_FO|REAL" in svc.subscription_keys()
    assert sent and "NSE_FO|REAL" in sent[-1]
    assert svc.set_assist_keys({"NSE_FO|REAL"}) is False  # the same set does not resubscribe
    assert len(sent) == 1
    svc.set_assist_keys(set())
    assert "NSE_FO|REAL" not in svc.subscription_keys()


def test_the_premium_view_reads_engine_bars_for_the_contract(tmp_path, monkeypatch) -> None:
    svc = service(tmp_path)
    index = SimpleNamespace(instruments=[SimpleNamespace(symbol="NIFTY 25700 CE 01 DEC 26", key="NSE_FO|77")])
    monkeypatch.setattr(paper_routes, "current_index", lambda _dir: index)
    minute = FILL_TIME // 60
    bars = [
        Bar(minute=minute, open=200, high=210, low=198, close=205, volume=10, oi=None, source="i1"),
        Bar(minute=minute + 1, open=205, high=230, low=204, close=228.5, volume=12, oi=None, source="tick"),
    ]
    svc.engine.bars = lambda key, include_withheld=False: bars if key == "NSE_FO|77" else []  # type: ignore[method-assign]
    view = paper_routes.premium_view(svc, "NIFTY 25700 CE 01 DEC 26")
    assert view["key"] == "NSE_FO|77"
    assert view["ltp"] == 228.5
    assert [b["time"] for b in view["bars"]] == [minute * 60, (minute + 1) * 60]
    missing = paper_routes.premium_view(svc, "NIFTY 99999 CE 01 DEC 26")
    assert missing == {"symbol": "NIFTY 99999 CE 01 DEC 26", "key": None, "ltp": None, "bars": []}
