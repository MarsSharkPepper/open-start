"""Auth dependency: resolves the user_id from the access JWT.

Returns the user_id (int) directly — the JWT `sub` claim is the principal
identity. We do not reload the User row on every request; a deleted user's JWT
stays valid until its 15-minute expiry (acceptable for this gateway; documented
in the plan under JWT-only limitations).
"""
from __future__ import annotations

import jwt
from fastapi import Depends, Header, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_session
from . import jwt as jwt_util


async def current_principal(
    authorization: str | None = Header(default=None),
) -> int:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "unauthenticated", "message": "missing bearer token"},
        )
    token = authorization.split(" ", 1)[1].strip()
    try:
        payload = jwt_util.decode(token)
    except jwt.PyJWTError:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "invalid_token", "message": "token invalid or expired"},
        )
    if payload.get("type") != "access":
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "invalid_token", "message": "access token required"},
        )
    try:
        return int(payload["sub"])
    except (KeyError, ValueError):
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "invalid_token", "message": "malformed subject"},
        )


# Convenience alias for routes: principal + DB session in one place.
async def current_user_id(user_id: int = Depends(current_principal)) -> int:
    return user_id
