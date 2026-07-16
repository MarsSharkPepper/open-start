"""Quota tests: per-request cap, daily limit, atomic upsert under concurrency."""
from __future__ import annotations

import asyncio
from datetime import date

import pytest
from httpx import AsyncClient
from sqlalchemy import select, text

from app.db import SessionLocal
from app.quota.models import QuotaRule, UsageLedger
from app.quota.service import record_usage

pytestmark = pytest.mark.asyncio

_ANTHROPIC_REQ = {
    "model": "claude-3-5-haiku-latest",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "hi"}],
}


async def test_per_request_cap_rejects(auth_client: AsyncClient) -> None:
    """Declared max_tokens above max_tokens_per_request -> 400."""
    r = await auth_client.post(
        "/v1/messages",
        json={**_ANTHROPIC_REQ, "max_tokens": 9_999_999},
    )
    assert r.status_code == 400
    assert r.json()["detail"]["type"] == "max_tokens_exceeded"


async def test_daily_token_limit_rejects(
    auth_client: AsyncClient, auth_user_id: int
) -> None:
    """Today's token_count >= daily_token_limit -> 429."""
    async with SessionLocal() as s:
        rule = await s.scalar(select(QuotaRule).where(QuotaRule.user_id == auth_user_id))
        assert rule is not None
        await s.execute(
            text(
                "INSERT INTO usage_ledger (user_id, model, bucket_date, request_count, token_count) "
                "VALUES (:u, 'claude-burner', CURRENT_DATE, 1, :t)"
            ),
            {"u": auth_user_id, "t": rule.daily_token_limit},
        )
        await s.commit()

    r = await auth_client.post("/v1/messages", json=_ANTHROPIC_REQ)
    assert r.status_code == 429
    assert r.json()["detail"]["type"] == "quota_exceeded"


async def test_record_usage_atomic_upsert_no_lost_updates(
    auth_user_id: int,
) -> None:
    """Concurrent record_usage calls must both land (sum, not last-write-wins).

    This is the property the plan calls out: ON CONFLICT DO UPDATE with
    ``+ stmt.excluded.token_count`` must not lose updates under concurrency.
    Requires real Postgres (mocks can't reproduce ON CONFLICT semantics).
    """
    # 10 concurrent increments of 10 tokens each -> total 100, count 10.
    sessions = [SessionLocal() for _ in range(10)]
    try:
        await asyncio.gather(
            *(record_usage(s, auth_user_id, "concurrent-model", 10) for s in sessions)
        )
    finally:
        for s in sessions:
            await s.close()

    async with SessionLocal() as s:
        row = await s.scalar(
            select(UsageLedger).where(
                UsageLedger.user_id == auth_user_id,
                UsageLedger.model == "concurrent-model",
            )
        )
    assert row is not None
    assert row.token_count == 100, row.token_count
    assert row.request_count == 10, row.request_count


async def test_quota_today_requires_auth(client: AsyncClient) -> None:
    """No bearer -> 401. The quota endpoint must not leak usage without auth."""
    r = await client.get("/v1/quota/today")
    assert r.status_code == 401


async def test_quota_today_defaults(auth_client: AsyncClient) -> None:
    """Fresh user: used=0, limits match the seeded wildcard rule."""
    r = await auth_client.get("/v1/quota/today")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["used"] == 0
    assert body["daily_token_limit"] == 100_000
    assert body["max_tokens_per_request"] == 4096
    # window is an ISO date string sourced from the DB.
    assert body["window"] == date.today().isoformat()


async def test_quota_today_reflects_usage(
    auth_client: AsyncClient, auth_user_id: int
) -> None:
    """record_usage must surface in the total returned by /v1/quota/today."""
    async with SessionLocal() as s:
        await record_usage(s, auth_user_id, "claude-burner", 1234)

    r = await auth_client.get("/v1/quota/today")
    assert r.status_code == 200, r.text
    assert r.json()["used"] == 1234
