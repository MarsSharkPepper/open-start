"""Prompt augmentation — the only "fine-tuning" path.

Selects the user's top-N dataset rows (optionally by tag) and renders them as an
``<examples>`` block prepended to the base system prompt. Selection today is
simple (by dataset order, optionally filtered by tag). Embedding-based retrieval
is future work.
"""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config import settings
from .models import Dataset, DatasetRow


async def build_augmented_system_prompt(
    db: AsyncSession,
    user_id: int,
    base_prompt: str | None,
    tag: str | None = None,
) -> str:
    """Return the base prompt with a top-N examples block prepended (if any)."""
    stmt = (
        select(DatasetRow.content)
        .join(Dataset, DatasetRow.dataset_id == Dataset.id)
        .where(Dataset.user_id == user_id)
        .order_by(DatasetRow.dataset_id, DatasetRow.idx)
        .limit(settings.augment_top_n)
    )
    if tag is not None:
        stmt = stmt.where(Dataset.tag == tag)

    contents = (await db.execute(stmt)).scalars().all()
    if not contents:
        return base_prompt or ""

    blocks = []
    for content in contents:
        inp = content.get("input")
        out = content.get("output")
        if inp is None and out is None:
            continue
        blocks.append(f"<example>\n<input>{inp}</input>\n<output>{out}</output>\n</example>")

    if not blocks:
        return base_prompt or ""

    examples = "<examples>\n" + "\n".join(blocks) + "\n</examples>"
    return f"{examples}\n\n{base_prompt}" if base_prompt else examples
