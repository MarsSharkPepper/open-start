"""Quota query route: ``GET /v1/quota/today``.

Read-only view of today's usage against the wildcard daily limit, so clients
can render a budget bar. Enforcement stays in :func:`service.check_quota`;
this endpoint never mutates state.

Why the wildcard rule (``model IS NULL``) and not a per-model lookup:
``daily_token_limit`` is a per-user *across-all-models* daily budget (see the
module docstring in ``service.py`` — ``check_quota`` gates on the same
cross-model total). Surfacing a per-model number here would understate the
real budget a user cares about. If per-model breakdown is needed later, add
``GET /v1/quota/today?model=...`` rather than repurposing this endpoint.
"""
from __future__ import annotations

from datetime import date

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..auth.dependencies import current_principal
from ..config import settings
from ..db import get_session
from .models import QuotaRule
from .service import _today_total_tokens

router = APIRouter(prefix="/v1/quota", tags=["quota"])


class QuotaToday(BaseModel):
    used: int
    daily_token_limit: int
    max_tokens_per_request: int
    # The usage window, taken from the DB (not the app server) so it matches
    # the ``current_date`` that ``usage_ledger.bucket_date`` is written against.
    window: date


@router.get("/today", response_model=QuotaToday)
async def quota_today(
    user_id: int = Depends(current_principal),
    db: AsyncSession = Depends(get_session),
) -> QuotaToday:
    rule = await db.scalar(
        select(QuotaRule).where(
            QuotaRule.user_id == user_id, QuotaRule.model.is_(None)
        )
    )
    if rule is not None:
        daily_limit = int(rule.daily_token_limit)
        max_per_request = rule.max_tokens_per_request
    else:
        # No wildcard rule (shouldn't happen post-registration). Fall back to
        # the configured defaults, mirroring check_quota's defensive branch.
        daily_limit = settings.default_daily_token_limit
        max_per_request = settings.default_max_tokens_per_request

    used = int(await _today_total_tokens(db, user_id) or 0)
    window = await db.scalar(select(func.current_date()))
    return QuotaToday(
        used=used,
        daily_token_limit=daily_limit,
        max_tokens_per_request=max_per_request,
        window=window,
    )
