"""Quota and usage ORM.

`quota_rules`: per-user/per-model limit. model=NULL means wildcard (applies to all
models for that user). One row is created per user on registration (model=NULL)
with the configured defaults.

`usage_ledger`: one row per (user, model, day). request_count is observational;
token_count is the quota currency. The unique constraint backs the atomic
upsert in record_usage.
"""
from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    BigInteger,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from ..db import Base


class QuotaRule(Base):
    __tablename__ = "quota_rules"
    __table_args__ = (UniqueConstraint("user_id", "model", name="uq_quota_rules_user_model"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    user_id: Mapped[int] = mapped_column(BigInteger, ForeignKey("users.id"), nullable=False)
    # NULL model = wildcard default applicable to every model.
    model: Mapped[str | None] = mapped_column(String(64), nullable=True)
    daily_token_limit: Mapped[int] = mapped_column(BigInteger, nullable=False)
    max_tokens_per_request: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class UsageLedger(Base):
    __tablename__ = "usage_ledger"
    __table_args__ = (
        UniqueConstraint("user_id", "model", "bucket_date", name="uq_usage_ledger_bucket"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    user_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    model: Mapped[str] = mapped_column(String(64), nullable=False)
    bucket_date: Mapped[date] = mapped_column(Date, nullable=False)
    request_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    token_count: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)


Index("idx_usage_ledger_user_date", UsageLedger.user_id, UsageLedger.bucket_date)
