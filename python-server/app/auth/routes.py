"""Auth routes: /v1/auth/{register,login,refresh}.

Registration returns a token pair (auto-login). Refresh issues a fresh access
AND a fresh refresh token (rotation). Note: with stateless JWTs the old refresh
token remains technically valid until its own expiry — see the plan's JWT-only
limitation note. A refresh-token blocklist is a future addition if needed.
"""
from __future__ import annotations

import jwt
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_session
from . import jwt as jwt_util
from . import service
from .service import EmailTakenError

router = APIRouter(prefix="/v1/auth", tags=["auth"])

# Minimal email shape; avoids the email-validator dependency.
_EMAIL_RE = r"^[^@\s]+@[^@\s]+\.[^@\s]+$"


class RegisterIn(BaseModel):
    email: str = Field(pattern=_EMAIL_RE)
    password: str = Field(min_length=8, max_length=128)


class LoginIn(BaseModel):
    email: str = Field(pattern=_EMAIL_RE)
    password: str


class TokenPair(BaseModel):
    access: str
    refresh: str


class RefreshIn(BaseModel):
    refresh: str


@router.post("/register", response_model=TokenPair, status_code=status.HTTP_201_CREATED)
async def register(body: RegisterIn, db: AsyncSession = Depends(get_session)) -> TokenPair:
    try:
        user = await service.register(db, body.email, body.password)
    except EmailTakenError:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            detail={"type": "email_taken", "message": "email already registered"},
        )
    return TokenPair(access=jwt_util.issue_access(user.id), refresh=jwt_util.issue_refresh(user.id))


@router.post("/login", response_model=TokenPair)
async def login(body: LoginIn, db: AsyncSession = Depends(get_session)) -> TokenPair:
    user = await service.authenticate(db, body.email, body.password)
    if user is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "invalid_credentials", "message": "invalid email or password"},
        )
    return TokenPair(access=jwt_util.issue_access(user.id), refresh=jwt_util.issue_refresh(user.id))


@router.post("/refresh", response_model=TokenPair)
async def refresh(body: RefreshIn) -> TokenPair:
    # Refresh is guarded ONLY by the refresh token in the body — access tokens
    # may well be expired (that's the reason to refresh), so we do not require
    # one here.
    try:
        payload = jwt_util.decode(body.refresh)
    except jwt.PyJWTError:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "invalid_token", "message": "refresh token invalid or expired"},
        )
    if payload.get("type") != "refresh":
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            detail={"type": "invalid_token", "message": "refresh token required"},
        )
    user_id = int(payload["sub"])
    return TokenPair(
        access=jwt_util.issue_access(user_id),
        refresh=jwt_util.issue_refresh(user_id),
    )
