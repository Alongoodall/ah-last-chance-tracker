"""Today's offer badges describe observed changes, with gaps and batches respected."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from app.config import Settings
from app.db.models import BargainItem, Base, Product, Snapshot, Store
from app.db.session import get_db
from app.main import create_app
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

NOW = datetime(2026, 12, 3, 12, tzinfo=UTC)
START = datetime(2026, 12, 3, 10, tzinfo=UTC)
PATH = "/api/stores/1/bargains?include_today_changes=true"


@pytest.fixture
async def today_api(monkeypatch):
    monkeypatch.setattr("app.api.today_changes._now_utc", lambda: NOW)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    app = create_app(Settings(
        _env_file=None, ah_store_ids="1", collection_interval_minutes=10,
        database_url="sqlite+aiosqlite:///:memory:",
    ))
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            session.add_all([Store(id=1), Store(id=2)])
            session.add_all(Product(id=i, title=f"Product {i}") for i in range(1, 21))
            await session.commit()

            async def database_override():
                yield session

            app.dependency_overrides[get_db] = database_override
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                yield SimpleNamespace(client=client, session=session, app=app, engine=engine)
    finally:
        await engine.dispose()


def offer(discount=25, *, product_id=1, expiry="2026-12-04", kind="EXPIRATION", stock=3):
    return dict(
        product_id=product_id, markdown_percentage=discount,
        markdown_expiration_date=expiry, markdown_type=kind, stock=stock,
        price_now_cents=100, price_was_cents=200,
    )


async def poll(api, minute, offers, *, store_id=1, start=START):
    snapshot = Snapshot(
        store_id=store_id, fetched_at=start + timedelta(minutes=minute), item_count=len(offers),
    )
    api.session.add(snapshot)
    await api.session.flush()
    api.session.add_all(BargainItem(snapshot_id=snapshot.id, **item) for item in offers)
    await api.session.commit()
    return snapshot


def assert_no_changes(item):
    assert item["first_seen_today_at"] is None
    assert item["discount_increase_today"] is None


async def test_default_payload_preserves_existing_keys_and_opt_in_is_nullable(today_api):
    await poll(today_api, 0, [offer()])
    default = await today_api.client.get("/api/stores/1/bargains")
    opted_in = await today_api.client.get(PATH)

    assert default.status_code == opted_in.status_code == 200
    item = default.json()[0]
    assert set(item) == {
        "id", "snapshot_id", "product_id", "price_now", "price_was", "markdown_percentage",
        "markdown_type", "markdown_expiration_date", "stock", "product",
    }
    assert set(item["product"]) == {
        "id", "title", "brand", "category", "sales_unit_size", "webshop_id", "image_url",
    }
    assert "X-Today-Comparable" not in default.headers
    assert opted_in.headers["X-Today-Comparable"] == "0"
    enriched = opted_in.json()[0]
    assert_no_changes(enriched)
    assert {key: value for key, value in enriched.items() if key in item} == item


async def test_arrival_after_empty_poll_and_increase_survive_equal_polls(today_api):
    await poll(today_api, 0, [])
    await poll(today_api, 10, [offer(25)])
    await poll(today_api, 20, [offer(40)])
    await poll(today_api, 30, [offer(40)])

    response = await today_api.client.get(PATH)
    assert response.headers["X-Today-Comparable"] == "1"
    item = response.json()[0]
    assert item["first_seen_today_at"] == "2026-12-03T10:10:00Z"
    assert item["discount_increase_today"] == {
        "from_percentage": 25, "to_percentage": 40, "observed_at": "2026-12-03T10:20:00Z",
    }


async def test_only_most_recent_increase_is_reported(today_api):
    for minute, discount in [(0, 25), (10, 40), (20, 70), (30, 70)]:
        await poll(today_api, minute, [offer(discount)])
    item = (await today_api.client.get(PATH)).json()[0]
    assert item["first_seen_today_at"] is None
    assert item["discount_increase_today"] == {
        "from_percentage": 40, "to_percentage": 70, "observed_at": "2026-12-03T10:20:00Z",
    }


@pytest.mark.parametrize("discounts", [[25, 70, 40, 40], [25, None, 70], [25, 70, None]])
async def test_decrease_or_unknown_discount_clears_earlier_increase(today_api, discounts):
    for index, discount in enumerate(discounts):
        await poll(today_api, index * 10, [offer(discount)])
    assert_no_changes((await today_api.client.get(PATH)).json()[0])


async def test_missing_product_breaks_discount_continuity_and_starts_new_appearance(today_api):
    await poll(today_api, 0, [offer(25)])
    await poll(today_api, 10, [])
    await poll(today_api, 20, [offer(70)])
    item = (await today_api.client.get(PATH)).json()[0]
    assert item["first_seen_today_at"] == "2026-12-03T10:20:00Z"
    assert item["discount_increase_today"] is None


async def test_different_known_expiry_starts_appearance_without_comparing_discounts(today_api):
    await poll(today_api, 0, [offer(25, expiry="2026-12-03")])
    await poll(today_api, 10, [offer(70, expiry="2026-12-04")])
    await poll(today_api, 20, [offer(70, expiry="2026-12-04")])
    item = (await today_api.client.get(PATH)).json()[0]
    assert item["first_seen_today_at"] == "2026-12-03T10:10:00Z"
    assert item["discount_increase_today"] is None


@pytest.mark.parametrize("changed", [dict(kind="OTHER"), dict(expiry="")])
async def test_changed_type_or_unknown_expiry_resets_without_claiming_arrival(today_api, changed):
    await poll(today_api, 0, [offer(25)])
    await poll(today_api, 10, [offer(40)])
    await poll(today_api, 20, [offer(70, **changed)])
    assert_no_changes((await today_api.client.get(PATH)).json()[0])


@pytest.mark.parametrize("earlier", [[], [offer(25)]])
async def test_coverage_gap_does_not_create_or_retain_badges(today_api, earlier):
    await poll(today_api, 0, earlier)
    await poll(today_api, 21, [offer(70)])
    response = await today_api.client.get(PATH)
    assert response.headers["X-Today-Comparable"] == "0"
    assert_no_changes(response.json()[0])


@pytest.mark.parametrize("gap,comparable", [(14, "1"), (15, "0")])
async def test_gap_threshold_uses_two_effective_collection_intervals(today_api, gap, comparable):
    today_api.app.state.settings.collection_interval_minutes = 7
    await poll(today_api, 0, [offer(25)])
    await poll(today_api, gap, [offer(40)])
    response = await today_api.client.get(PATH)
    assert response.headers["X-Today-Comparable"] == comparable
    assert bool(response.json()[0]["discount_increase_today"]) == (comparable == "1")


async def test_stock_zero_is_presence_even_when_filtered_out_of_current_responses(today_api):
    await poll(today_api, 0, [offer(25, stock=0)])
    await poll(today_api, 10, [offer(25, stock=3)])
    assert_no_changes((await today_api.client.get(PATH)).json()[0])


async def test_other_store_cannot_supply_comparison_or_arrival_evidence(today_api):
    await poll(today_api, 0, [], store_id=2)
    await poll(today_api, 10, [offer(70)], store_id=1)
    response = await today_api.client.get(PATH)
    assert response.headers["X-Today-Comparable"] == "0"
    assert_no_changes(response.json()[0])


async def test_historical_and_implicit_old_snapshot_never_claim_today(today_api):
    old_start = START - timedelta(days=1)
    await poll(today_api, 0, [], start=old_start)
    old = await poll(today_api, 10, [offer(25)], start=old_start)
    stale = await today_api.client.get(PATH)
    assert stale.headers["X-Today-Comparable"] == "0"
    assert_no_changes(stale.json()[0])

    await poll(today_api, 0, [])
    historical_today = await poll(today_api, 10, [offer(40)])
    await poll(today_api, 20, [offer(70)])
    for snapshot in (old, historical_today):
        response = await today_api.client.get(f"{PATH}&snapshot_id={snapshot.id}")
        assert response.headers["X-Today-Comparable"] == "0"
        assert_no_changes(response.json()[0])


async def test_empty_polls_and_missing_snapshots_have_correct_comparison_header(today_api):
    no_snapshot = await today_api.client.get(PATH)
    assert no_snapshot.json() == []
    assert no_snapshot.headers["X-Today-Comparable"] == "0"
    await poll(today_api, 0, [])
    await poll(today_api, 10, [])
    empty_latest = await today_api.client.get(PATH)
    assert empty_latest.json() == []
    assert empty_latest.headers["X-Today-Comparable"] == "1"


async def test_gap_clears_previously_retained_arrival_and_increase(today_api):
    await poll(today_api, 0, [])
    await poll(today_api, 10, [offer(25)])
    await poll(today_api, 20, [offer(40)])
    await poll(today_api, 41, [offer(40)])
    response = await today_api.client.get(PATH)
    assert response.headers["X-Today-Comparable"] == "0"
    assert_no_changes(response.json()[0])


async def test_changes_survive_more_than_fifty_successful_polls(today_api):
    start = datetime(2026, 12, 3, 0, tzinfo=UTC)
    await poll(today_api, 0, [], start=start)
    await poll(today_api, 10, [offer(25)], start=start)
    for index in range(2, 55):
        await poll(today_api, index * 10, [offer(40)], start=start)

    item = (await today_api.client.get(PATH)).json()[0]
    assert item["first_seen_today_at"] == "2026-12-03T00:10:00Z"
    assert item["discount_increase_today"]["observed_at"] == "2026-12-03T00:20:00Z"


@pytest.mark.parametrize("now,start", [
    # Spring day begins at 23:00 UTC and lasts 23 hours.
    (datetime(2026, 3, 29, 1, 30, tzinfo=UTC), datetime(2026, 3, 28, 23, tzinfo=UTC)),
    # Autumn day begins at 22:00 UTC and lasts 25 hours.
    (datetime(2026, 10, 25, 2, 30, tzinfo=UTC), datetime(2026, 10, 24, 22, tzinfo=UTC)),
])
async def test_amsterdam_midnight_and_dst_boundaries(today_api, monkeypatch, now, start):
    monkeypatch.setattr("app.api.today_changes._now_utc", lambda: now)
    await poll(today_api, -5, [], start=start)
    first = await poll(today_api, 5, [offer(25)], start=start)
    initial = await today_api.client.get(PATH)
    assert initial.headers["X-Today-Comparable"] == "0"
    assert_no_changes(initial.json()[0])
    await poll(today_api, 15, [offer(40)], start=start)
    after = await today_api.client.get(PATH)
    item = after.json()[0]
    assert after.headers["X-Today-Comparable"] == "1"
    assert item["first_seen_today_at"] is None
    assert item["discount_increase_today"]["observed_at"] == (
        first.fetched_at + timedelta(minutes=10)
    ).isoformat().replace("+00:00", "Z")


async def test_change_queries_are_batched_instead_of_one_query_per_product(today_api):
    await poll(today_api, 0, [offer(25, product_id=i) for i in range(1, 13)])
    await poll(today_api, 10, [offer(40, product_id=i) for i in range(1, 13)])
    queries = []

    def count_selects(connection, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            queries.append(statement)

    event.listen(today_api.engine.sync_engine, "before_cursor_execute", count_selects)
    try:
        response = await today_api.client.get(PATH)
    finally:
        event.remove(today_api.engine.sync_engine, "before_cursor_execute", count_selects)

    assert response.status_code == 200
    assert len(response.json()) == 12
    assert all(item["discount_increase_today"] for item in response.json())
    assert len(queries) <= 6
