"""Alembic env — async, sharing the app's engine + Base.metadata.

The DB URL comes from ``app.config.settings`` (single source of truth). We also
call ``ensure_database()`` so ``alembic upgrade head`` works against a fresh
docker-compose Postgres without a manual ``CREATE DATABASE`` step.
"""
from __future__ import annotations

import asyncio
import logging
from logging.config import fileConfig

from alembic import context
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import async_engine_from_config
from sqlalchemy import pool

# Import via the package so config + models resolve in both `alembic` CLI and
# in-process invocation from the app lifespan.
from app.config import settings
from app.db import Base

# Make sure every ORM module is imported so its table is registered on
# Base.metadata *before* autogenerate / target_metadata comparison.
from app.auth import models as _auth_models  # noqa: F401
from app.quota import models as _quota_models  # noqa: F401
from app.inference import models as _inference_models  # noqa: F401
from app.augment import models as _augment_models  # noqa: F401

config = context.config
config.set_main_option("sqlalchemy.url", settings.database_url)

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

log = logging.getLogger("alembic.env")

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def do_run_migrations(connection: Connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata, compare_type=True)
    with context.begin_transaction():
        context.run_migrations()


async def run_migrations_online() -> None:
    # Make sure the database exists before connecting (fresh compose case).
    from app.db import ensure_database
    try:
        await ensure_database()
    except Exception as exc:  # noqa: BLE001
        log.warning("ensure_database skipped: %s", exc)

    connectable = async_engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    try:
        async with connectable.connect() as connection:
            await connection.run_sync(do_run_migrations)
    finally:
        await connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
