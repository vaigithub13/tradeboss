"""Estimated futures footprint for the Learn tab. Reads feed recordings only."""

from __future__ import annotations

from datetime import date, datetime, time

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


@router.get("/bigtrades")
def get_big_trades(
    symbol: str = "NIFTY50",
    day: str | None = None,
    min_lots: float = Query(100, gt=0, le=10_000),
) -> dict[str, object]:
    """Big aggressive futures prints (watch only), placed on the index chart."""
    today = datetime.now(IST).date()
    try:
        when = date.fromisoformat(day) if day else today
    except ValueError as exc:
        raise HTTPException(400, "day must be YYYY-MM-DD") from exc
    return service().big_trades(symbol, when, min_lots, today, index_closes(symbol, when))


def index_closes(symbol: str, day: date) -> dict[int, float]:
    """Index 1-minute closes of `day` (live rows included) for the futures-to-index shift."""
    from app.data.service import get_candles
    from app.routes.candles import get_store

    start = int(datetime.combine(day, time(9, 15), IST).timestamp())
    end = int(datetime.combine(day, time(15, 30), IST).timestamp())
    try:
        result = get_candles(get_store(), symbol, "1m", from_time=start, to_time=end, session_types=("normal",))
    except Exception:  # noqa: BLE001 - without index candles the prices stay on the future
        return {}
    return {int(c["time"]): float(c["close"]) for c in result.candles}
