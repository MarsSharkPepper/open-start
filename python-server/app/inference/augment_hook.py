"""Applies prompt augmentation to a request's system prompt (shared by both
native endpoints). Returns the (possibly augmented) system string unchanged in
shape so each route can plug it back into its native request body."""
from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from ..augment.augmentation import build_augmented_system_prompt


async def augment_system(
    db: AsyncSession,
    user_id: int,
    base_system: str | None,
    augment: bool,
    tag: str | None = None,
) -> str:
    if not augment:
        return base_system or ""
    return await build_augmented_system_prompt(db, user_id, base_system, tag)
