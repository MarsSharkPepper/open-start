"""Quota enforcement.

Model:
  - `daily_token_limit` is the user's **daily token budget across all models**
    (summed over the day). The `model` column on quota_rules only selects *which*
    rule's numbers apply to a request (model-specific overrides wildcard=NULL).
  - `max_tokens_per_request` caps a single request's declared max_tokens,
    bounding the worst-case overshoot to (that request's input + the cap).

Pre-request gate (`check_quota`):
  1. declared max_tokens > cap            -> 400 (per-request cap exceeded)
  2. today's total usage >= daily budget  -> 429 (quota exceeded)

Post-request (`record_usage`): atomic upsert of real provider-reported tokens.
Tokens are never estimated locally — only the provider's real usage is counted.
"""
from __future__ import annotations

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from ..config import settings
from .models import QuotaRule, UsageLedger


async def create_default_quota(db: AsyncSession, user_id: int) -> None:
    """Seed the wildcard (model=NULL) rule at registration."""
    db.add(
        QuotaRule(
            user_id=user_id,
            model=None,
            daily_token_limit=settings.default_daily_token_limit,
            max_tokens_per_request=settings.default_max_tokens_per_request,
        )
    )
    await db.flush()


async def get_rule(db: AsyncSession, user_id: int, model: str) -> QuotaRule | None:
    """Most-specific matching rule: model-specific row, else wildcard."""
    specific = await db.scalar(
        select(QuotaRule).where(QuotaRule.user_id == user_id, QuotaRule.model == model)
    )
    if specific is not None:
        return specific
    return await db.scalar(
        select(QuotaRule).where(QuotaRule.user_id == user_id, QuotaRule.model.is_(None))
    )


async def _today_total_tokens(db: AsyncSession, user_id: int) -> int:
    """Total tokens consumed by the user today, across all models."""
    return await db.scalar(
        select(func.coalesce(func.sum(UsageLedger.token_count), 0)).where(
            UsageLedger.user_id == user_id,
            UsageLedger.bucket_date == func.current_date(),
        )
    ) or 0


async def check_quota(
    db: AsyncSession, user_id: int, model: str, req_max_tokens: int | None
) -> None:
    """Pre-request gate. Raises HTTPException on violation."""
    rule = await get_rule(db, user_id, model)
    if rule is not None:
        cap = rule.max_tokens_per_request
        daily_limit = int(rule.daily_token_limit)
    else:
        # No rule yet (shouldn't happen post-registration) — fall back to defaults.
        cap = settings.default_max_tokens_per_request
        daily_limit = settings.default_daily_token_limit

    declared = req_max_tokens if req_max_tokens is not None else cap
    if declared > cap:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            detail={
                "type": "max_tokens_exceeded",
                "message": (
                    f"max_tokens {declared} exceeds per-request cap {cap}; "
                    "reduce max_tokens or ask the admin to raise max_tokens_per_request."
                ),
                "max_tokens_per_request": cap,
                "declared": declared,
            },
        )

    # SUM(BIGINT) returns NUMERIC -> Decimal; coerce to int for JSON safety.
    used = int(await _today_total_tokens(db, user_id) or 0)
    if used >= daily_limit:
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "type": "quota_exceeded",
                "message": "daily token limit reached",
                "used": used,
                "daily_token_limit": daily_limit,
            },
        )


async def record_usage(
    db: AsyncSession, user_id: int, model: str, real_tokens: int
) -> None:
    """Post-request atomic upsert of real usage."""
    stmt = pg_insert(UsageLedger).values(
        user_id=user_id,
        model=model,
        bucket_date=func.current_date(),
        request_count=1,
        token_count=real_tokens,
    )
    stmt = stmt.on_conflict_do_update(
        constraint="uq_usage_ledger_bucket",
        set_={
            "request_count": UsageLedger.request_count + 1,
            "token_count": UsageLedger.token_count + stmt.excluded.token_count,
        },
    )
    await db.execute(stmt)
    await db.commit()

