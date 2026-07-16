"""User registration / authentication.

Emails are stored lowercased for case-insensitive uniqueness (avoids needing the
citext extension). Passwords hashed with bcrypt directly (passlib 1.7.4 has a
hard incompatibility with bcrypt >= 4.x — its backend init raises a misleading
``ValueError`` that a route's broad ``except ValueError`` would misclassify).
"""
from __future__ import annotations

import bcrypt
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..quota.service import create_default_quota
from .models import User

# bcrypt truncates inputs at 72 bytes; we reject longer passwords explicitly
# so users get a clear error instead of a silently weakened hash.
_MAX_PASSWORD_BYTES = 72


class EmailTakenError(Exception):
    """Raised when registration is attempted for an already-claimed email."""


def hash_password(password: str) -> str:
    if len(password.encode()) > _MAX_PASSWORD_BYTES:
        raise ValueError("password too long (max 72 bytes for bcrypt)")
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()


def verify_password(password: str, hashed: str) -> bool:
    return bcrypt.checkpw(password.encode(), hashed.encode())


async def get_user_by_email(db: AsyncSession, email: str) -> User | None:
    stmt = select(User).where(User.email == email.lower())
    res = await db.execute(stmt)
    return res.scalar_one_or_none()


async def get_user(db: AsyncSession, user_id: int) -> User | None:
    return await db.get(User, user_id)


async def register(db: AsyncSession, email: str, password: str) -> User:
    normalized = email.lower()
    existing = await get_user_by_email(db, normalized)
    if existing is not None:
        raise EmailTakenError(normalized)

    user = User(email=normalized, password_hash=hash_password(password))
    db.add(user)
    await db.flush()  # populate user.id without committing
    await create_default_quota(db, user.id)
    await db.commit()
    await db.refresh(user)
    return user


async def authenticate(db: AsyncSession, email: str, password: str) -> User | None:
    user = await get_user_by_email(db, email)
    if user is None or not verify_password(password, user.password_hash):
        return None
    return user
