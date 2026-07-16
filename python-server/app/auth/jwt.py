"""JWT issue/decode. HS256, access (15m) + refresh (7d).

Claims: ``{sub, type, iat, exp, jti}``. The ``jti`` is a fresh random UUID per
issued token so that two tokens minted for the same subject within the same
second (e.g. login followed by refresh) are still distinct — without it JWTs
are deterministic and a same-second rotation would hand back identical tokens.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import jwt

from ..config import settings


def _encode(user_id: int, token_type: str, ttl: timedelta) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user_id),
        "type": token_type,
        "iat": now,
        "exp": now + ttl,
        "jti": uuid.uuid4().hex,
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def issue_access(user_id: int) -> str:
    return _encode(user_id, "access", timedelta(minutes=settings.access_ttl_minutes))


def issue_refresh(user_id: int) -> str:
    return _encode(user_id, "refresh", timedelta(days=settings.refresh_ttl_days))


def decode(token: str) -> dict:
    return jwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])
