"""FastAPI app — the Python model gateway.

Two native inference endpoints (Anthropic Messages, OpenAI Chat Completions),
JWT auth, token-based quota, prompt augmentation, dataset upload/replay. See
``plans/transient-hopping-kitten.md`` for the design.

Startup:
- ``ensure_database()`` — create ``opencontext_python`` if missing (idempotent).
- ``alembic upgrade head`` — apply migrations. Single-process assumption; for
  multi-worker deploys run migrations out-of-band.

The provider keys are read once at import time from the environment. If either
is unset the app still starts (the corresponding endpoint will surface a clear
500 on first call) so that misconfigured deployments don't crash on boot.
"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from alembic import command
from alembic.config import Config as AlembicConfig
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .augment.routes import router as datasets_router
from .auth.routes import router as auth_router
from .config import settings
from .db import ensure_database, engine
from .inference.anthropic_routes import router as anthropic_router
from .inference.openai_routes import router as openai_router
from .quota.routes import router as quota_router

log = logging.getLogger("app")


def _run_migrations() -> None:
    """Apply ``alembic upgrade head`` synchronously.

    ``env.py`` also calls ``ensure_database()``, so on a fresh docker-compose
    Postgres a plain ``uvicorn app.main:app`` comes up clean — no manual step.
    """
    cfg = AlembicConfig("alembic.ini")
    command.upgrade(cfg, "head")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Bootstrap DB + migrations off the event loop (alembic is synchronous).
    await asyncio.to_thread(_run_migrations)
    log.info("open-context python gateway ready")
    yield
    await engine.dispose()


app = FastAPI(
    title="open-context python model gateway",
    version="0.1.0",
    lifespan=lifespan,
)

app.include_router(auth_router)
app.include_router(anthropic_router)
app.include_router(openai_router)
app.include_router(datasets_router)
app.include_router(quota_router)


@app.get("/healthz", tags=["meta"])
async def healthz() -> dict[str, str]:
    """Liveness probe — does not hit the DB (migrations may not be applied yet
    on a fresh boot; that's a readiness concern, not liveness)."""
    return {"status": "ok"}


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    # FastAPI handles HTTPException before this; we only catch the leftovers.
    # The traceback is logged server-side; the client gets a generic 500 so
    # upstream SDK error shapes (which we must not leak) stay internal.
    log.exception("unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"type": "internal_error", "message": "internal server error"},
    )
