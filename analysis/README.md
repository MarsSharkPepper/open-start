# coder-profile

An offline **agent** that reads local coding-agent transcripts and produces a
Markdown usage profile: a user persona, strengths, weaknesses, usage advice,
and **proficiency-tiered programming-growth advice** (substantive for less
experienced users, terse for experts).

Multi-source: v1 supports **Claude Code** and **Codex CLI**. The adapter
interface (`sources/base.py`) is designed so Cursor / Aider / Windsurf can be
added later.

## Design

- An agent (Claude, via the Anthropic SDK tool-use loop with prompt caching)
  drives the analysis, but all numeric computation is delegated to deterministic
  Python tools — the model never counts stats in its head.
- Adapters normalize each source's raw transcript into one `Event` model; the
  metrics + agent are source-agnostic.
- **Privacy**: by default only computed statistical summaries enter the model's
  context. Raw prompt text and tool inputs stay local. Two gated "peek" tools
  expose truncated, redacted samples (off with `--no-samples`); `--full-context`
  is the explicit opt-in for deeper analysis.

## Install

```bash
cd analysis
python3 -m venv .venv && source .venv/bin/activate
pip install -e .
```

## Usage

```bash
# No API key needed: deterministic stats + rules-based profile only.
coder-profile analyze --no-llm --out ./reports

# Full agent analysis (needs ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN;
# also picks up ANTHROPIC_BASE_URL if you point at a proxy).
export ANTHROPIC_API_KEY=sk-ant-...
coder-profile analyze --out ./reports

# Scope / privacy knobs.
coder-profile analyze --sources claude_code,codex --since 2026-01-01 --no-samples
```

Produces `<out>/<source>__<project>.md` per (source, project) and `<out>/_aggregate.md`.

## Verify

```bash
python -m tests.selftest     # loader + metrics, no API
```
