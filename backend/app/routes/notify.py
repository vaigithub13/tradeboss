"""Phone alerts: forwards the app's desktop popups to the ntfy app on your phone.

Read-only with respect to trading: this only sends text to ntfy.sh. Nothing here places orders.
The same popup can arrive from several browser tabs; a key seen in the last hour is sent once.
"""

from __future__ import annotations

import json
import threading
import time
import urllib.request

from fastapi import APIRouter
from typing import Literal

from pydantic import BaseModel, Field

from app.config import settings

router = APIRouter(prefix="/api/notify", tags=["notify"])

_DEDUPE_S = 3600
_sent: dict[str, float] = {}
_lock = threading.Lock()


class PhoneAlert(BaseModel):
    title: str = Field(..., max_length=200)
    body: str = Field("", max_length=1000)
    key: str | None = Field(None, max_length=300)
    #: ntfy priority 1-5: REAL trades send 5, PAPER 3; other popups keep 4
    priority: int = Field(4, ge=1, le=5)
    #: trade popups: PAPER or REAL, and the slot. A PAPER popup from a slot not in NOTIFY_PAPER_SLOTS is dropped.
    mode: Literal["PAPER", "REAL"] | None = None
    slot: str | None = Field(None, max_length=8)


#: the real-assist slots: their REAL alerts always send
REAL_SLOTS = ("5", "7")


def paper_slot_allowed(slot: str | None) -> bool:
    return slot is not None and slot in settings.notify_paper_slot_list


@router.get("/config")
def notify_config() -> dict:
    """Which slots may notify: the browser reads this once and mutes the other paper slots."""
    return {"paper_slots": settings.notify_paper_slot_list, "real_slots": list(REAL_SLOTS)}


def _send(server: str, topic: str, title: str, body: str, priority: int = 4) -> None:
    payload = json.dumps({"topic": topic, "title": title, "message": body or title,
                          "priority": priority, "tags": ["bell"]}).encode()
    req = urllib.request.Request(server.rstrip("/"), data=payload, method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10):
            pass
    except Exception:  # noqa: BLE001 - a lost phone alert must never break the app
        pass


def _first_time(key: str, now: float) -> bool:
    with _lock:
        for k, t in list(_sent.items()):
            if now - t > _DEDUPE_S:
                del _sent[k]
        if key in _sent:
            return False
        _sent[key] = now
        return True


@router.post("/phone")
def phone_alert(alert: PhoneAlert) -> dict:
    topic = (settings.phone_alert_topic or "").strip()
    if not topic:
        return {"sent": False, "reason": "phone alerts are off (PHONE_ALERT_TOPIC not set)"}
    if alert.mode == "PAPER" and not paper_slot_allowed(alert.slot):
        return {"sent": False, "reason": f"paper slot {alert.slot} is muted (NOTIFY_PAPER_SLOTS)"}
    if not _first_time(alert.key or f"{alert.title}|{alert.body}", time.time()):
        return {"sent": False, "reason": "duplicate"}
    threading.Thread(target=_send, args=(settings.phone_alert_server, topic, alert.title, alert.body, alert.priority),
                     daemon=True).start()
    return {"sent": True}
