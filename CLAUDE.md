# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project intent

open-context is a two-component system that collects interaction data between users and AI coding agents (Claude Code, OpenAI Codex CLI): prompts, assistant turns, tool I/O, sub-agent activity. The end goal is a data flywheel — aggregate interaction patterns across users and feed them back as CLAUDE.md / AGENTS.md suggestions, dynamic system prompts, MCP queries. Not a personal tool.

Production-grade constraints are hard, not nice-to-have: multi-tenant from day 1 (`tenant_id`/`user_id` on every row), API-key auth from day 1, raw-payload redaction on the client before it ever leaves the machine, explicit user opt-in.

## Repository layout

Two independent components, no monorepo tooling:

- `client/` — Node.js + TypeScript CLI (`open-context`) that installs/unhooks shell-based hooks into Claude Code and Codex configs.
- `server/` — Spring Boot 3.2 (Java 17) ingest service with PostgreSQL + Flyway.

There is no shared package; the contract between them is a single POST endpoint and a JSON schema.

## Common commands

### Client (`client/`)

```bash
npm install              # one-time
npm run build            # tsc -> dist/
npm run dev              # tsc --watch
npm start                # node dist/index.js
node dist/index.js setup --api-key sk-oc-... [--endpoint URL] [-a claude_code,codex] [--force]
node dist/index.js status
node dist/index.js teardown
```

There is no `npm test`. Client behavior is verified by running the CLI against a fake `$HOME` (e.g. `HOME=/tmp/oc-test/home node dist/index.js ...`) and a mock HTTP server — see `.claude/settings.local.json` for the patterns already approved.

### Server (`server/`)

```bash
mvn test                                   # JUnit + MockMvc (repos mocked, no DB needed)
mvn -q test                                # quiet
mvn test -Dtest=IngestControllerTest       # single test class
mvn spring-boot:run                        # app on :8080, expects Postgres on localhost:5432
mvn spring-boot:run -Dspring-boot.run.profiles=dev   # seeds a dev user + well-known API key
docker compose up -d                       # Postgres 16 only; service runs on host
```

Well-known dev API key (dev profile only): `sk-oc-dev-00000000000000000000000000000000` — defined in `dev/DevSeedRunner.java`.

### Build environment on this machine

- Maven Central direct TLS fails; `~/.m2/settings.xml` already points at the Aliyun mirror — `mvn` just works, do not try to "fix" it by removing the mirror.
- Docker Hub (`registry-1.docker.io`) TLS handshake fails. For any new image: `docker pull docker.m.daocloud.io/library/<image>:<tag>` then `docker tag` to the original name. `docker-compose.yml` already uses `postgres:16` and will find the locally-tagged copy.

## Architecture: client (hook installer, not a runtime)

The client is a **one-shot installer** — it does not sit between the agent and the server. Setup writes shell command strings into the agent's config; at session time the agent itself runs those commands.

Hook command shape (`client/src/templates.ts`):

```sh
# Claude Code entry carries async:true; agent fires-and-forgets.
sh -c 'jq -c --arg id "$(date +%s)$(...)" --arg ts "$(date -u ...)" --arg agent "..." \
       ". + {client_event_id:$id, captured_at:$ts, agent:$agent}" | \
       curl -s --max-time 2 -H "Authorization: Bearer ..." --data-binary @- URL >/dev/null 2>&1 || true'

# Codex: same, but curl is backgrounded because async is parsed but not honored.
sh -c 'payload=$(jq ...); ( echo "$payload" | curl ... ) & exit 0'
```

The jq filter **enriches the agent's stdin JSON in-place** with `client_event_id`, `captured_at`, `agent`. The server requires these three fields. There is no client-side daemon, no batching, no retry beyond the agent re-firing the hook.

Hook event sets differ per agent (`client/src/events.ts`): both share `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SubagentStop`. Claude Code adds `SessionEnd`; Codex adds `PermissionRequest` and `SubagentStart`.

**Idempotency / re-runs** (`client/src/merge.ts`): an entry is "ours" if its command string contains the ingest URL substring or the configured `marker` (default `open-context.dev`). Setup preserves all third-party hooks and user settings, removes prior open-context entries for the same event, and appends fresh ones. Teardown reverses this. Never match our entries by command equality — match by URL/marker substring.

**Config file**: `~/.open-context/config.json` (mode `0o600`) holds the endpoint, API key, marker, and per-agent install records. The marker is the stable identity for "this open-context install" across endpoint changes.

Codex quirk: setup refuses `~/.codex/config.toml` and asks the user to use `~/.codex/hooks.json`. Detection prefers `hooks.json` then falls back to `config.toml`.

## Architecture: server (raw-passthrough ingest)

Single endpoint: `POST /v1/ingest` with `Authorization: Bearer <key>`.

Request flow:
1. `ApiKeyAuthFilter` filters `/v1/**` only (actuator stays public). It SHA-256-hex-hashes the bearer token and looks up `api_keys` where `revoked_at IS NULL`. Raw keys are never stored; the `sk-oc-...` value is shown once at creation and forgotten.
2. On hit, the resolved `user_id` is placed on the request-scoped `UserContext` bean.
3. `IngestService` extracts four indexing fields — `client_event_id`, `agent`, `event_type` (from `hook_event_name` then `event_name`), `captured_at` — and stores the entire request body as JSONB. **No schema enforcement on the payload body**: server is a dumb pipe. Required fields are only `client_event_id`, `agent`, `captured_at`; everything else rides along in `payload`.

**Idempotent insert** (`ingest/EventRepository.java`): native `INSERT ... ON CONFLICT (user_id, client_event_id) DO NOTHING`. Retries with the same client-generated id collapse silently. Do not replace this with a JPA `save()` — the unique constraint is `(user_id, client_event_id)`, and JPA's upsert path is not used here on purpose.

**Schema** (`src/main/resources/db/migration/V1__init.sql`): three tables — `users`, `api_keys`, `events`. All queries go through these; `hibernate.ddl-auto=validate` so Flyway is the source of truth and Hibernate only checks the entity mappings match. Add a new migration file (e.g. `V2__*.sql`) for schema changes; never edit `V1`.

**Tests**: `IngestControllerTest` is a `@WebMvcTest` slice that imports the auth filter + `UserContext` + `IngestService` together and mocks both repositories. It covers the 401 (no/unknown bearer) and 400 (missing required fields) paths plus the happy path. No database is spun up — do not introduce one without reason.

## Working in this repo

- The contract between client and server is the JSON shape of the hook payload plus the `/v1/ingest` semantics. Changing required fields on the server forces a coordinated client release — check both sides.
- When you change the hook command in `templates.ts`, **old installs will not self-update** — users must re-run `setup`. Keep the marker/URL substring matching working so the new command still cleans up the old entries on re-setup.
- Never log raw payloads at INFO; the server stores them verbatim and PII/secrets may be present (the client does not redact yet — that is a known gap, not a design decision).
- The dev-seeded API key is for local convenience only; do not introduce it into any non-`dev` profile code path.
