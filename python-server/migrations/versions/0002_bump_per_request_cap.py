"""back-fill quota_rules.max_tokens_per_request to 32k

Revision ID: 0002
Revises: 0001
Create Date: 2026-07-17 00:00:00

Context: client DEFAULT_MAX_TOKENS was bumped 16k→32k to align with Claude
Code's documented default (anthropics/claude-code#18963). The default for
*new* registrations was bumped in app/config.py; this migration back-fills
existing ``quota_rules`` rows so users who registered under the old 4096
default aren't capped below what the agent loop asks for (which would
surface as ``max_tokens 32000 exceeds per-request cap 4096``).

Only rows below the new floor are touched — admin-granted higher caps
are preserved.
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op

revision: str = "0002"
down_revision: Union[str, None] = "0001"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute(
        "UPDATE quota_rules "
        "SET max_tokens_per_request = 32000, updated_at = NOW() "
        "WHERE max_tokens_per_request < 32000"
    )


def downgrade() -> None:
    # Only reset rows that exactly match the new default — admin-granted
    # custom values shouldn't be silently downgraded on rollback.
    op.execute(
        "UPDATE quota_rules "
        "SET max_tokens_per_request = 4096, updated_at = NOW() "
        "WHERE max_tokens_per_request = 32000"
    )
