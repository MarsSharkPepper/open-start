"""Test configuration.

Tests run against the live docker-compose Postgres (16) — the quota concurrency
test in particular needs real ``ON CONFLICT DO UPDATE`` semantics that no mock
can reproduce. Each test starts with a clean database via a TRUNCATE cascade.

Provider HTTP is mocked with respx in ``test_inference``. To keep tests stable
regardless of the host's ``ANTHROPIC_BASE_URL`` / ``OPENAI_BASE_URL`` (which
may point at an upstream proxy), we force the provider base URLs to fixed
dummy values here, *before* the app is imported, so the module-level provider
singletons bind to the URLs we mock.
"""
from __future__ import annotations

import os

# Force deterministic provider base URLs (the host env may have a proxy).
# Set unconditionally — these must take effect before the app imports.
os.environ["OPENAI_API_KEY"] = "test-openai-key"
os.environ["OPENAI_BASE_URL"] = "https://mock.openai.local"
os.environ["ANTHROPIC_API_KEY"] = "test-anthropic-key"
os.environ["ANTHROPIC_BASE_URL"] = "https://mock.anthropic.local"
os.environ.setdefault("DB_HOST", "localhost")
os.environ.setdefault("DB_USER", "oc")
os.environ.setdefault("DB_PASSWORD", "oc")
os.environ.setdefault("DB_NAME", "opencontext_python")

# Re-exported for tests so they don't hardcode the URLs. Note the path
# asymmetry: the OpenAI SDK treats ``base_url`` as already including ``/v1``
# (so it appends ``/chat/completions``), while the Anthropic SDK appends the
# full ``/v1/messages`` to a bare ``base_url``.
MOCK_OPENAI_URL = "https://mock.openai.local/chat/completions"
MOCK_ANTHROPIC_URL = "https://mock.anthropic.local/v1/messages"

import pytest  # noqa: E402
import pytest_asyncio  # noqa: E402
from httpx import ASGITransport, AsyncClient  # noqa: E402
from sqlalchemy import text  # noqa: E402

from app.auth import jwt as jwt_util  # noqa: E402
from app.db import SessionLocal  # noqa: E402
from app.main import app  # noqa: E402

_TABLES = (
    "users",
    "quota_rules",
    "usage_ledger",
    "inference_logs",
    "datasets",
    "dataset_rows",
)


@pytest_asyncio.fixture(autouse=True)
async def _truncate_all():
    """Reset every table before each test so suites are order-independent."""
    async with SessionLocal() as s:
        await s.execute(
            text(f"TRUNCATE {', '.join(_TABLES)} RESTART IDENTITY CASCADE")
        )
        await s.commit()
    yield


@pytest_asyncio.fixture
async def client():
    """Unauthenticated ASGI client."""
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c


async def register(client: AsyncClient, email: str = "u@x.com", password: str = "password123") -> dict:
    r = await client.post(
        "/v1/auth/register", json={"email": email, "password": password}
    )
    assert r.status_code == 201, r.text
    return r.json()


def user_id_from_token(access_token: str) -> int:
    return int(jwt_util.decode(access_token)["sub"])


@pytest_asyncio.fixture
async def auth_client():
    """ASGI client with a registered user and a preset access JWT."""
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        tokens = await register(c)
        c.headers["Authorization"] = f"Bearer {tokens['access']}"
        yield c


@pytest_asyncio.fixture
async def auth_user_id(auth_client: AsyncClient) -> int:
    """user_id matching the ``auth_client`` fixture."""
    token = auth_client.headers["Authorization"].split(" ", 1)[1]
    return user_id_from_token(token)
