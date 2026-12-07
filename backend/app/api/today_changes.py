"""Infer changes from nearby successful polls in the current Amsterdam day."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from itertools import groupby
from math import isfinite
from zoneinfo import ZoneInfo

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import DiscountIncreaseToday, _as_utc
from app.db.models import BargainItem, Snapshot

_AMSTERDAM = ZoneInfo("Europe/Amsterdam")


def _now_utc() -> datetime:
    return datetime.now(UTC)


@dataclass
class TodayChanges:
    first_seen_today_at: datetime | None = None
    discount_increase_today: DiscountIncreaseToday | None = None


def _numeric(value: float | None) -> bool:
    return value is not None and isfinite(value)


async def observed_today_changes(
    db: AsyncSession,
    snapshot: Snapshot,
    product_ids: set[int],
    collection_interval_minutes: int,
) -> tuple[dict[int, TodayChanges], bool]:
    """Replay this store's day without interpreting the first poll as new stock.

    Empty polls are preserved by the outer join. Only an offer still present
    in the latest snapshot can retain a badge; historical views never do.
    """
    today = _now_utc().astimezone(_AMSTERDAM).date()
    day_start = datetime.combine(today, time.min, tzinfo=_AMSTERDAM).astimezone(UTC)
    day_end = datetime.combine(
        today + timedelta(days=1), time.min, tzinfo=_AMSTERDAM
    ).astimezone(UTC)
    selected_time = _as_utc(snapshot.fetched_at)
    if not day_start <= selected_time < day_end:
        return {}, False

    latest_id = await db.scalar(
        select(Snapshot.id)
        .where(Snapshot.store_id == snapshot.store_id)
        .order_by(Snapshot.fetched_at.desc(), Snapshot.id.desc())
        .limit(1)
    )
    if snapshot.id != latest_id:
        return {}, False

    rows = (await db.execute(
        select(
            Snapshot.id.label("snapshot_id"),
            Snapshot.fetched_at,
            BargainItem.product_id,
            BargainItem.markdown_expiration_date,
            BargainItem.markdown_type,
            BargainItem.markdown_percentage,
        )
        .outerjoin(BargainItem, and_(
            BargainItem.snapshot_id == Snapshot.id,
            BargainItem.product_id.in_(product_ids),
        ))
        .where(
            Snapshot.store_id == snapshot.store_id,
            Snapshot.fetched_at >= day_start,
            Snapshot.fetched_at < day_end,
            or_(
                Snapshot.fetched_at < snapshot.fetched_at,
                and_(Snapshot.fetched_at == snapshot.fetched_at, Snapshot.id <= snapshot.id),
            ),
        )
        .order_by(Snapshot.fetched_at, Snapshot.id)
    )).all()

    max_gap = timedelta(minutes=2 * collection_interval_minutes)
    previous_time: datetime | None = None
    previous: dict = {}
    changes: dict[int, TodayChanges] = {}
    nearby = False
    for _, poll_rows in groupby(rows, key=lambda row: row.snapshot_id):
        poll = list(poll_rows)
        observed_at = _as_utc(poll[0].fetched_at)
        nearby = previous_time is not None and observed_at - previous_time <= max_gap
        current = {row.product_id: row for row in poll if row.product_id is not None}
        next_changes = {}
        for product_id, observation in current.items():
            earlier = previous.get(product_id)
            same_offer = earlier is not None and (
                earlier.markdown_expiration_date == observation.markdown_expiration_date
                and earlier.markdown_type == observation.markdown_type
            )
            if nearby and same_offer:
                episode = changes[product_id]
                before, after = earlier.markdown_percentage, observation.markdown_percentage
                if not (_numeric(before) and _numeric(after)) or after < before:
                    # A reduction or unknown discount cannot retain an earlier increase badge.
                    episode.discount_increase_today = None
                elif after > before:
                    episode.discount_increase_today = DiscountIncreaseToday(
                        from_percentage=before, to_percentage=after, observed_at=observed_at,
                    )
            else:
                different_known_expiry = earlier is not None and (
                    bool(earlier.markdown_expiration_date)
                    and bool(observation.markdown_expiration_date)
                    and earlier.markdown_expiration_date != observation.markdown_expiration_date
                )
                first_seen = nearby and (earlier is None or different_known_expiry)
                episode = TodayChanges(first_seen_today_at=observed_at if first_seen else None)
            next_changes[product_id] = episode

        previous_time = observed_at
        previous = current
        changes = next_changes

    return changes, nearby
