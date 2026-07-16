"""Async SQLAlchemy engine, session, declarative base, and dev DB bootstrap.

``ensure_database`` is called from the Alembic env and the app lifespan so that
``alembic upgrade head`` / ``uvicorn`` work against a fresh docker-compose Postgres
without a manual ``CREATE DATABASE`` step. The compose user ``oc`` is the instance
superuser and is permitted to create databases.
"""
from __future__ import annotations

import sqlalchemy as sa
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from .config import settings


class Base(DeclarativeBase):
    pass


async def ensure_database() -> None:
    """Create the application database if it does not already exist.

    CREATE DATABASE cannot run inside a transaction, so we use AUTOCOMMIT and
    swallow the duplicate-database error from asyncpg.
    """
    engine = create_async_engine(settings.admin_database_url, isolation_level="AUTOCOMMIT")
    try:
        async with engine.connect() as conn:
            await conn.execute(sa.text(f'CREATE DATABASE "{settings.db_name}"'))
    except Exception as exc:  # asyncpg.DuplicateDatabaseError, etc.
        if "already exists" not in str(exc).lower():
            raise
    finally:
        await engine.dispose()


engine = create_async_engine(settings.database_url, pool_pre_ping=True)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


async def get_session() -> AsyncSession:
    """FastAPI dependency yielding a scoped async session."""
    async with SessionLocal() as session:
        yield session
