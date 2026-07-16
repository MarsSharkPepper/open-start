"""Auth tests: register, login, refresh rotation, invalid creds, case-insensitive email."""
from __future__ import annotations

from httpx import AsyncClient

from conftest import register


async def test_register_returns_token_pair(client: AsyncClient) -> None:
    r = await client.post(
        "/v1/auth/register", json={"email": "a@b.com", "password": "password123"}
    )
    assert r.status_code == 201
    body = r.json()
    assert "access" in body and "refresh" in body
    assert body["access"] != body["refresh"]


async def test_duplicate_email_conflicts(client: AsyncClient) -> None:
    payload = {"email": "a@b.com", "password": "password123"}
    r1 = await client.post("/v1/auth/register", json=payload)
    assert r1.status_code == 201
    r2 = await client.post("/v1/auth/register", json=payload)
    assert r2.status_code == 409
    assert r2.json()["detail"]["type"] == "email_taken"


async def test_email_case_insensitive(client: AsyncClient) -> None:
    """Email lowercased at write time, so Mixed@Case.com collides with mixed@case.com."""
    await client.post(
        "/v1/auth/register", json={"email": "User@X.com", "password": "password123"}
    )
    r = await client.post(
        "/v1/auth/register", json={"email": "user@x.com", "password": "password123"}
    )
    assert r.status_code == 409


async def test_login_success(client: AsyncClient) -> None:
    await client.post(
        "/v1/auth/register", json={"email": "a@b.com", "password": "password123"}
    )
    r = await client.post(
        "/v1/auth/login", json={"email": "a@b.com", "password": "password123"}
    )
    assert r.status_code == 200
    assert "access" in r.json()


async def test_login_wrong_password_rejected(client: AsyncClient) -> None:
    await client.post(
        "/v1/auth/register", json={"email": "a@b.com", "password": "password123"}
    )
    r = await client.post(
        "/v1/auth/login", json={"email": "a@b.com", "password": "wrongpass"}
    )
    assert r.status_code == 401
    assert r.json()["detail"]["type"] == "invalid_credentials"


async def test_refresh_rotates_both_tokens(client: AsyncClient) -> None:
    tokens = await register(client)
    r = await client.post("/v1/auth/refresh", json={"refresh": tokens["refresh"]})
    assert r.status_code == 200
    new_tokens = r.json()
    assert new_tokens["access"] != tokens["access"]
    assert new_tokens["refresh"] != tokens["refresh"]


async def test_refresh_rejects_access_token(client: AsyncClient) -> None:
    """An access token swapped into the refresh slot must be rejected (type mismatch)."""
    tokens = await register(client)
    r = await client.post("/v1/auth/refresh", json={"refresh": tokens["access"]})
    assert r.status_code == 401


async def test_protected_endpoint_requires_bearer(client: AsyncClient) -> None:
    r = await client.post(
        "/v1/messages",
        json={
            "model": "claude-3-5-haiku-latest",
            "max_tokens": 10,
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    assert r.status_code == 401


async def test_invalid_token_rejected(client: AsyncClient) -> None:
    r = await client.post(
        "/v1/messages",
        headers={"Authorization": "Bearer not.a.jwt"},
        json={
            "model": "claude-3-5-haiku-latest",
            "max_tokens": 10,
            "messages": [{"role": "user", "content": "hi"}],
        },
    )
    assert r.status_code == 401
