"""Inference logging helper (used by both native routes)."""
from __future__ import annotations

from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from .models import InferenceLog


async def record_inference(
    db: AsyncSession,
    user_id: int,
    model: str,
    provider: str,
    prompt_tokens: int,
    completion_tokens: int,
    latency_ms: int,
    status: str,
    request: dict[str, Any] | None,
    response: dict[str, Any] | None,
) -> None:
    db.add(
        InferenceLog(
            user_id=user_id,
            model=model,
            provider=provider,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
            latency_ms=latency_ms,
            status=status,
            request=request,
            response=response,
        )
    )
    await db.commit()
