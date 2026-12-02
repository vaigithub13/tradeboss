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
    monkeypatch.setattr(notify, "_send", lambda server, topic, title, body: sent.append((topic, title, body)))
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
