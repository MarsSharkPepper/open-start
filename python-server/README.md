# open-context python-server

Standalone Python LLM gateway. Exposes two **native-protocol** endpoints so Claude Code and Codex CLI can point at it directly, with JWT auth, per-user token quota, and prompt augmentation.

## Why two native endpoints

| Endpoint | Protocol | Backend | Client |
|---|---|---|---|
| `POST /v1/messages` | Anthropic Messages API | Anthropic (Claude) | Claude Code |
| `POST /v1/chat/completions` | OpenAI Chat Completions | OpenAI (GPT) | Codex CLI |

Each path is native protocol ↔ native provider — no cross-protocol translation, so fields are never lost. The gateway's value is auth + metering + quota + prompt augmentation, not translation.

## Quick start

```bash
python3 -m venv .venv && .venv/bin/pip install -e ".[dev]"
cp .env.example .env          # fill OPENAI_API_KEY / ANTHROPIC_API_KEY

# Postgres (shares server/docker-compose.yml instance; separate DB)
( cd ../server && docker compose up -d )

.venv/bin/alembic upgrade head          # creates DB + tables
.venv/bin/uvicorn app.main:app --reload # http://localhost:8000
```

Register + login, then call either endpoint with the access JWT as `Authorization: Bearer <jwt>`.

See `/docs` for the generated OpenAPI spec. Tests: `.venv/bin/pytest`.
