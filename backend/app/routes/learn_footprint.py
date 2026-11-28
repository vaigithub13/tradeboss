"""Estimated futures footprint for the Learn tab. Reads feed recordings only."""

from __future__ import annotations

from datetime import date, datetime

from fastapi import APIRouter, HTTPException, Query

from app.config import settings
from app.learn_footprint import IST, FootprintService

router = APIRouter(prefix="/api/learn")
_service: FootprintService | None = None


def service() -> FootprintService:
    global _service
    if _service is None:
        _service = FootprintService(
            settings.feed_recordings_dir, settings.instruments_dir, settings.data_dir / "learn" / "footprint"
        )
    return _service


@router.get("/footprint/days")
def get_days() -> dict[str, object]:
    return {"days": service().days()}


@router.get("/footprint")
def get_footprint(
    symbol: str = "NIFTY50",
    day: str | None = None,
    tf: int = Query(5, ge=1, le=60),
    row: float = Query(2.0, gt=0, le=100),
) -> dict[str, object]:
    today = datetime.now(IST).date()
    try:
        when = date.fromisoformat(day) if day else today
    except ValueError as exc:
        raise HTTPException(400, "day must be YYYY-MM-DD") from exc
    return service().footprint(symbol, when, tf, row, today)
