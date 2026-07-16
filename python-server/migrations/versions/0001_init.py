"""initial schema: users, quota_rules, usage_ledger, inference_logs, datasets, dataset_rows

Revision ID: 0001
Revises:
Create Date: 2025-01-01 00:00:00

The six tables below are the entire schema for the Python model gateway. There
is no schema overlap with the Java ingest service — this migration owns
``opencontext_python`` exclusively. Idempotent re-runs are not needed: Alembic
tracks this revision in ``alembic_version`` and only applies it once.
"""
from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0001"
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # users
    op.create_table(
        "users",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("email", sa.String(length=255), nullable=False),
        sa.Column("password_hash", sa.String(length=255), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
    )
    op.create_unique_constraint("uq_users_email", "users", ["email"])

    # quota_rules — per-user/per-model limit; model=NULL is the wildcard default.
    op.create_table(
        "quota_rules",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("user_id", sa.BigInteger(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("model", sa.String(length=64), nullable=True),
        sa.Column("daily_token_limit", sa.BigInteger(), nullable=False),
        sa.Column("max_tokens_per_request", sa.Integer(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.UniqueConstraint("user_id", "model", name="uq_quota_rules_user_model"),
    )

    # usage_ledger — one row per (user, model, day); backs the atomic metering upsert.
    op.create_table(
        "usage_ledger",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("model", sa.String(length=64), nullable=False),
        sa.Column("bucket_date", sa.Date(), nullable=False),
        sa.Column("request_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("token_count", sa.BigInteger(), server_default=sa.text("0"), nullable=False),
        sa.UniqueConstraint(
            "user_id", "model", "bucket_date", name="uq_usage_ledger_bucket"
        ),
    )
    op.create_index(
        "idx_usage_ledger_user_date",
        "usage_ledger",
        ["user_id", "bucket_date"],
    )

    # inference_logs — every proxied request, for reconciliation + replay.
    op.create_table(
        "inference_logs",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("model", sa.String(length=64), nullable=False),
        sa.Column("provider", sa.String(length=32), nullable=False),
        sa.Column("prompt_tokens", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("completion_tokens", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("total_tokens", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("latency_ms", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column(
            "status", sa.String(length=16), server_default=sa.text("'success'"), nullable=False
        ),
        sa.Column("request", sa.dialects.postgresql.JSONB(), nullable=True),
        sa.Column("response", sa.dialects.postgresql.JSONB(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
    )
    op.create_index(
        "idx_inference_logs_user_created",
        "inference_logs",
        ["user_id", "created_at"],
    )

    # datasets — user-managed example pools for prompt augmentation.
    op.create_table(
        "datasets",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("user_id", sa.BigInteger(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("tag", sa.String(length=64), nullable=True),
        sa.Column(
            "format", sa.String(length=16), server_default=sa.text("'messages'"), nullable=False
        ),
        sa.Column("row_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.UniqueConstraint("user_id", "name", name="uq_datasets_user_name"),
    )

    # dataset_rows — the example content, ordered by idx within a dataset.
    op.create_table(
        "dataset_rows",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column(
            "dataset_id",
            sa.BigInteger(),
            sa.ForeignKey("datasets.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("idx", sa.Integer(), nullable=False),
        sa.Column("content", sa.dialects.postgresql.JSONB(), nullable=False),
    )
    op.create_index(
        "idx_dataset_rows_dataset_idx",
        "dataset_rows",
        ["dataset_id", "idx"],
    )


def downgrade() -> None:
    op.drop_index("idx_dataset_rows_dataset_idx", table_name="dataset_rows")
    op.drop_table("dataset_rows")
    op.drop_table("datasets")
    op.drop_index("idx_inference_logs_user_created", table_name="inference_logs")
    op.drop_table("inference_logs")
    op.drop_index("idx_usage_ledger_user_date", table_name="usage_ledger")
    op.drop_table("usage_ledger")
    op.drop_table("quota_rules")
    op.drop_table("users")
