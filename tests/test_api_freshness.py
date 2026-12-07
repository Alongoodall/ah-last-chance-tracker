"""Bargain freshness and recent history remain accurate without changing list payloads."""

from datetime import UTC, datetime, timedelta, timezone

import pytest
from app.api.schemas import ProductHistoryEntry
from app.config import Settings
from app.db.models import BargainItem, Base, Product, Snapshot, Store
from app.db.session import get_db
from app.main import create_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine


@pytest.fixture
async def freshness_api():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    settings = Settings(
        _env_file=None, ah_store_ids="1", collection_interval_minutes=7,
        database_url="sqlite+aiosqlite:///:memory:",
    )
    app = create_app(settings)
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            async def database_override():
                yield session

            app.dependency_overrides[get_db] = database_override
            # Avoid the real scheduler and saved token store in these isolated API tests.
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                yield client, session, app
    finally:
        await engine.dispose()


async def _seed(session, timestamps, *, store_id=1, with_items=True):
    session.add(Store(id=store_id, name=f"Store {store_id}"))
    product_id = 100 * store_id
    if with_items:
        session.add(Product(id=product_id, title="AH Product"))
    await session.flush()
    snapshots = []
    for index, timestamp in enumerate(timestamps):
        snapshot = Snapshot(
            store_id=store_id, fetched_at=timestamp, item_count=1 if with_items else 0,
        )
        session.add(snapshot)
        await session.flush()
        if with_items:
            session.add(BargainItem(
                snapshot_id=snapshot.id, product_id=product_id,
                price_now_cents=500 - index * 100, price_was_cents=600,
                markdown_percentage=25, stock=3,
            ))
        snapshots.append(snapshot)
    await session.commit()
    return snapshots


async def test_bargains_headers_restore_naive_utc_and_use_effective_settings(freshness_api):
    client, session, _ = freshness_api
    timestamp = datetime(2026, 12, 3, 10, 4, 5, 123456)
    snapshots = await _seed(session, [timestamp])

    response = await client.get("/api/stores/1/bargains")

    assert response.status_code == 200
    assert response.headers["X-Snapshot-Fetched-At"] == "2026-12-03T10:04:05.123456Z"
    assert response.headers["X-Collection-Interval-Minutes"] == "7"
    assert response.headers["X-Store-Tracked"] == "1"
    assert isinstance(response.json(), list)
    assert response.json()[0]["snapshot_id"] == snapshots[0].id
    assert response.json()[0]["price_now"] == 5


async def test_empty_snapshot_still_reports_exact_collection_time(freshness_api):
    client, session, _ = freshness_api
    await _seed(session, [datetime(2026, 12, 3, 10, tzinfo=UTC)], with_items=False)

    response = await client.get("/api/stores/1/bargains")

    assert response.status_code == 200
    assert response.json() == []
    assert response.headers["X-Snapshot-Fetched-At"] == "2026-12-03T10:00:00Z"


async def test_store_without_snapshots_has_tracking_but_no_fetched_time(freshness_api):
    client, session, _ = freshness_api
    await _seed(session, [], with_items=False)

    response = await client.get("/api/stores/1/bargains")

    assert response.status_code == 200
    assert response.json() == []
    assert "X-Snapshot-Fetched-At" not in response.headers
    assert response.headers["X-Collection-Interval-Minutes"] == "7"
    assert response.headers["X-Store-Tracked"] == "1"


async def test_unconfigured_store_is_designated_as_historical(freshness_api):
    client, session, _ = freshness_api
    await _seed(session, [datetime(2026, 10, 8, 14, tzinfo=UTC)], store_id=2)

    response = await client.get("/api/stores/2/bargains")

    assert response.status_code == 200
    assert response.headers["X-Store-Tracked"] == "0"
    assert response.headers["X-Collection-Interval-Minutes"] == "7"
    assert response.headers["X-Snapshot-Fetched-At"] == "2026-10-08T14:00:00Z"


async def test_requested_snapshot_header_matches_selected_data_and_filters(freshness_api):
    client, session, _ = freshness_api
    timestamps = [datetime(2026, 12, 3, hour, tzinfo=UTC) for hour in (8, 10)]
    snapshots = await _seed(session, timestamps)

    latest = await client.get("/api/stores/1/bargains")
    historical = await client.get(f"/api/stores/1/bargains?snapshot_id={snapshots[0].id}")
    filtered = await client.get(
        f"/api/stores/1/bargains?snapshot_id={snapshots[0].id}&min_discount=70"
    )

    assert latest.headers["X-Snapshot-Fetched-At"] == "2026-12-03T10:00:00Z"
    assert latest.json()[0]["snapshot_id"] == snapshots[1].id
    assert historical.headers["X-Snapshot-Fetched-At"] == "2026-12-03T08:00:00Z"
    assert historical.json()[0]["snapshot_id"] == snapshots[0].id
    assert filtered.json() == []
    assert filtered.headers["X-Snapshot-Fetched-At"] == historical.headers["X-Snapshot-Fetched-At"]


async def test_missing_store_or_snapshot_does_not_claim_successful_snapshot_time(freshness_api):
    client, session, _ = freshness_api
    await _seed(session, [datetime(2026, 12, 3, 10, tzinfo=UTC)])
    for path in ("/api/stores/999/bargains", "/api/stores/1/bargains?snapshot_id=999"):
        response = await client.get(path)
        assert response.status_code == 404
        assert "X-Snapshot-Fetched-At" not in response.headers


@pytest.mark.parametrize("limit", [1, 2])
async def test_history_limit_keeps_newest_observations_in_order(freshness_api, limit):
    client, session, _ = freshness_api
    timestamps = [datetime(2026, 12, 3, hour) for hour in range(5)]
    snapshots = await _seed(session, timestamps)

    response = await client.get(f"/api/products/100/history?store_id=1&limit={limit}")

    assert response.status_code == 200
    entries = response.json()["entries"]
    assert [entry["snapshot_id"] for entry in entries] == [s.id for s in snapshots[-limit:]]
    assert entries[-1]["price_now"] == 1
    assert entries[-1]["fetched_at"] == "2026-12-03T04:00:00Z"
    assert [entry["fetched_at"] for entry in entries] == sorted(e["fetched_at"] for e in entries)


async def test_history_tied_timestamps_keep_newest_snapshot_ids(freshness_api):
    client, session, _ = freshness_api
    snapshots = await _seed(session, [datetime(2026, 12, 3, 10)] * 4)

    response = await client.get("/api/products/100/history?store_id=1&limit=2")

    assert response.status_code == 200
    assert [entry["snapshot_id"] for entry in response.json()["entries"]] == [
        snapshot.id for snapshot in snapshots[-2:]
    ]
    latest = await client.get("/api/stores/1/bargains")
    assert latest.json()[0]["snapshot_id"] == snapshots[-1].id


def test_history_schema_normalizes_aware_times_to_utc():
    entry = ProductHistoryEntry(
        snapshot_id=1, fetched_at=datetime(2026, 12, 3, 10, tzinfo=timezone(timedelta(hours=2))),
        price_now=1, price_was=2, markdown_percentage=50, stock=1,
    )
    assert entry.model_dump(mode="json")["fetched_at"] == "2026-12-03T08:00:00Z"
