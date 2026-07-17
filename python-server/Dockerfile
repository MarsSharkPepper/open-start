# Dev-friendly python-server image.
#
# Layers:
#   1. base: python + system deps for bcrypt / asyncpg (no compile needed with wheels)
#   2. deps: install pyproject deps once (cached unless pyproject.toml changes)
#   3. app: copy source; in dev, source is volume-mounted over this layer
#
# In dev (docker-compose up) the working dir is mounted from the host and
# uvicorn --reload picks up edits without a rebuild. Dependencies still need
# a `docker compose build` when pyproject.toml changes.

FROM python:3.11-slim AS base

# asyncpg ships manylinux wheels, bcrypt too — no build-essential needed for
# install. We keep the image minimal. libpq is not needed (asyncpg speaks the
# wire protocol directly).
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# Install deps separately so source changes don't blow the pip cache layer.
COPY pyproject.toml ./
# No README shipped in pyproject; setuptools will tolerate its absence.
RUN pip install --upgrade pip && pip install -e ".[dev]"

# Copy application source. In dev this layer is shadowed by the volume mount.
COPY . .

EXPOSE 8000

# Default command — overridable from docker-compose. --host=0.0.0.0 is
# required so the port is reachable outside the container network.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--reload"]
