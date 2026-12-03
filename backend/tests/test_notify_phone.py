from fastapi.testclient import TestClient

from app.config import settings
from app.main import app
from app.routes import notify


def test_phone_alert_off_without_topic(monkeypatch):
    monkeypatch.setattr(settings, "phone_alert_topic", None)
    r = TestClient(app).post("/api/notify/phone", json={"title": "x", "body": "y"})
    assert r.status_code == 200 and r.json()["sent"] is False


def test_phone_alert_sends_once_per_key(monkeypatch):
    sent = []
    monkeypatch.setattr(settings, "phone_alert_topic", "tb-test")
    monkeypatch.setattr(notify, "_send", lambda server, topic, title, body, priority=4: sent.append((topic, title, body)))
    monkeypatch.setattr(notify, "_sent", {})

    class Now:  # run the thread target inline
        def __init__(self, target, args, daemon):
            self.t, self.a = target, args

        def start(self):
            self.t(*self.a)

    monkeypatch.setattr(notify.threading, "Thread", Now)
    c = TestClient(app)
    body = {"title": "Stock Scanner", "body": "RELIANCE BUY entry 1500", "key": "good:1"}
    assert c.post("/api/notify/phone", json=body).json()["sent"] is True
    assert c.post("/api/notify/phone", json=body).json()["sent"] is False      # second tab, same alert
    assert sent == [("tb-test", "Stock Scanner", "RELIANCE BUY entry 1500")]


def test_phone_alert_carries_priority(monkeypatch):
    """REAL trade alerts go out at ntfy priority 5, PAPER at 3; a popup without one keeps 4."""
    sent = []
    monkeypatch.setattr(settings, "phone_alert_topic", "tb-test")
    monkeypatch.setattr(notify, "_send", lambda server, topic, title, body, priority=4: sent.append((title, priority)))
    monkeypatch.setattr(notify, "_sent", {})

    class Now:
        def __init__(self, target, args, daemon):
            self.t, self.a = target, args

        def start(self):
            self.t(*self.a)

    monkeypatch.setattr(notify.threading, "Thread", Now)
    c = TestClient(app)
    c.post("/api/notify/phone", json={"title": "🟢 REAL · Slot 5", "body": "x", "priority": 5})
    c.post("/api/notify/phone", json={"title": "🔔 PAPER · Slot 4", "body": "x", "priority": 3})
    c.post("/api/notify/phone", json={"title": "Stock Scanner", "body": "x"})
    assert sent == [("🟢 REAL · Slot 5", 5), ("🔔 PAPER · Slot 4", 3), ("Stock Scanner", 4)]
    assert c.post("/api/notify/phone", json={"title": "t", "priority": 9}).status_code == 422


def test_paper_slots_outside_notify_paper_slots_are_muted_real_always_sends(monkeypatch):
    """NOTIFY_PAPER_SLOTS (default "4"): a PAPER push from another slot is dropped; REAL slot 5 always sends."""
    sent = []
    monkeypatch.setattr(settings, "phone_alert_topic", "tb-test")
    monkeypatch.setattr(settings, "notify_paper_slots", "4")
    monkeypatch.setattr(notify, "_send", lambda server, topic, title, body, priority=4: sent.append(title))
    monkeypatch.setattr(notify, "_sent", {})

    class Now:
        def __init__(self, target, args, daemon):
            self.t, self.a = target, args

        def start(self):
            self.t(*self.a)

    monkeypatch.setattr(notify.threading, "Thread", Now)
    c = TestClient(app)
    assert type(settings).model_fields["notify_paper_slots"].default == "4"
    assert c.get("/api/notify/config").json() == {"paper_slots": ["4"], "real_slots": ["5", "7"]}
    assert c.post("/api/notify/phone", json={"title": "p4", "mode": "PAPER", "slot": "4"}).json()["sent"] is True
    for slot in ("2", "6", "5"):
        r = c.post("/api/notify/phone", json={"title": f"p{slot}", "mode": "PAPER", "slot": slot}).json()
        assert r["sent"] is False and "muted" in r["reason"]
    assert c.post("/api/notify/phone", json={"title": "r5", "mode": "REAL", "slot": "5", "priority": 5}).json()["sent"] is True
    assert sent == ["p4", "r5"]
    monkeypatch.setattr(settings, "notify_paper_slots", "4, 6")
    assert c.get("/api/notify/config").json()["paper_slots"] == ["4", "6"]
