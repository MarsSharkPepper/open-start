"""``coder-profile`` CLI — discover transcripts, run analysis, write Markdown.

Examples
--------
Rules-based smoke test (no API key needed)::

    python -m coder_profile analyze --no-llm --out /tmp/oc-reports

Full agent run::

    ANTHROPIC_API_KEY=... python -m coder_profile analyze --out /tmp/oc-reports

Restrict to one project / one source::

    python -m coder_profile analyze --sources claude_code --project open-context \\
        --no-llm --out /tmp/oc-reports
"""

from __future__ import annotations

import argparse
import sys
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional

from .agent.runner import LLMConfig, run as run_analysis
from .sources.claude_code import ClaudeCodeSource
from .sources.codex import CodexSource

# Adapter registry — add new sources here.
SOURCES = {
    "claude_code": ClaudeCodeSource(),
    "codex": CodexSource(),
}

_DEFAULT_MODEL_HINT = "claude-opus-4-6"


def _parse_since(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    # Accept ISO date / datetime, or "Nd" / "Nw" relative offsets.
    value = value.strip()
    for unit, kw in (("d", "days"), ("w", "weeks"), ("h", "hours")):
        if value.endswith(unit) and value[:-1].isdigit():
            return datetime.utcnow() - timedelta(**{kw: int(value[:-1])})
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"--since: cannot parse {value!r}")


def _llm_config_from_args(args: argparse.Namespace) -> LLMConfig:
    """Build LLMConfig from env, then override with any explicit CLI flags."""
    llm = LLMConfig.from_env()
    if getattr(args, "model", None):
        llm.model = args.model
    if getattr(args, "base_url", None):
        llm.base_url = args.base_url
    if getattr(args, "api_key", None):
        llm.api_key = args.api_key
    if getattr(args, "auth_token", None):
        llm.auth_token = args.auth_token
    if getattr(args, "no_thinking", False):
        llm.no_thinking = True
    if getattr(args, "no_cache", False):
        llm.no_cache = True
    return llm


def _add_llm_flags(p: argparse.ArgumentParser) -> None:
    """Add the --model / --base-url / --no-thinking / ... flags to a subparser."""
    p.add_argument("--model", default=None,
                   help=f"model id (env CODER_PROFILE_MODEL; default {_DEFAULT_MODEL_HINT})")
    p.add_argument("--base-url", default=None,
                   help="LLM endpoint base URL (env ANTHROPIC_BASE_URL)")
    p.add_argument("--api-key", default=None,
                   help="bearer key (env ANTHROPIC_API_KEY)")
    p.add_argument("--auth-token", default=None,
                   help="alt bearer token for proxies (env ANTHROPIC_AUTH_TOKEN)")
    p.add_argument("--no-thinking", action="store_true",
                   help="drop thinking:{type:adaptive} for backends that don't support it")
    p.add_argument("--no-cache", action="store_true",
                   help="drop cache_control for backends that don't implement it")


def cmd_analyze(args: argparse.Namespace) -> int:
    requested = args.sources.split(",") if args.sources else list(SOURCES.keys())
    unknown = [s for s in requested if s not in SOURCES]
    if unknown:
        sys.stderr.write(f"unknown source(s): {unknown}; known: {list(SOURCES.keys())}\n")
        return 2

    since = _parse_since(args.since)
    refs_by_source: dict[str, list] = {}
    for src_id in requested:
        adapter = SOURCES[src_id]
        root = Path(args.root) if args.root else adapter.default_root
        if not root.exists():
            sys.stderr.write(f"[{src_id}] no data at {root}; skipping\n")
            continue
        refs = adapter.discover(root, since=since)
        if args.project:
            refs = [r for r in refs if r.project == args.project]
        if refs:
            refs_by_source[src_id] = refs

    if not refs_by_source:
        sys.stderr.write("no transcripts discovered; nothing to analyze.\n")
        return 1

    total_sessions = sum(len(v) for v in refs_by_source.values())
    sys.stderr.write(
        f"discovered: {len(refs_by_source)} source(s), "
        f"{total_sessions} sessions across "
        f"{len({(s, r.project) for s, v in refs_by_source.items() for r in v})} (source, project) pairs\n"
    )

    dump_path = Path(args.dump_llm_input) if args.dump_llm_input else None

    # Build LLMConfig: env first, then override with explicit CLI flags.
    llm = _llm_config_from_args(args)

    summary = run_analysis(
        sources_registry=SOURCES,
        refs_by_source=refs_by_source,
        outdir=Path(args.out),
        no_llm=args.no_llm,
        no_samples=args.no_samples,
        full_context=args.full_context,
        project_context=not args.no_project_context,
        dump_llm_input=dump_path,
        llm=llm,
    )

    sys.stderr.write(
        f"wrote {summary['projects']} project report(s) + 1 aggregate -> {args.out}\n"
        f"  agent_used={summary['agent_used']}  narratives_submitted={summary['narratives_submitted']}\n"
        f"  tool_calls: {len(summary['tool_calls'])}\n"
    )
    return 0


def cmd_ping(args: argparse.Namespace) -> int:
    """Connectivity probe — send a 1-token request, bisect on failure.

    Tries four combinations of (thinking, cache_control) and reports the
    minimal flag set the backend accepts. Useful when pointing at a new
    self-hosted / fine-tuned endpoint for the first time.
    """
    try:
        import anthropic
    except ImportError:
        sys.stderr.write("anthropic SDK not installed: pip install anthropic\n")
        return 1

    llm = _llm_config_from_args(args)
    client = anthropic.Anthropic(**llm.anthropic_client_kwargs())

    sys.stderr.write(f"endpoint: {llm.base_url or '(sdk default, api.anthropic.com)'}\n")
    sys.stderr.write(f"model:    {llm.model}\n")
    sys.stderr.write(f"auth:     {'set' if llm.resolved_auth() else 'MISSING (will fail)'}\n")

    # Try with the caller's requested combo first, then progressively drop
    # fields that self-hosted backends commonly reject.
    combos = [
        ("full",                  True,  True),
        ("no cache_control",      True,  False),
        ("no thinking",           False, True),
        ("no thinking, no cache", False, False),
    ]

    for label, use_thinking, use_cache in combos:
        # Skip combos the caller explicitly disabled.
        if use_thinking and llm.no_thinking:
            continue
        if use_cache and llm.no_cache:
            continue
        sys.stderr.write(f"  try [{label}]: ")
        sys.stderr.flush()
        try:
            system = [{
                "type": "text",
                "text": "You are a connectivity probe. Reply with exactly: PONG",
            }]
            if use_cache:
                system[0]["cache_control"] = {"type": "ephemeral"}
            create_kwargs = dict(
                model=llm.model,
                max_tokens=20,
                system=system,
                messages=[{"role": "user", "content": "ping"}],
            )
            if use_thinking:
                create_kwargs["thinking"] = {"type": "adaptive"}
            resp = client.messages.create(**create_kwargs)
            text = "".join(
                getattr(b, "text", "") for b in resp.content
                if getattr(b, "type", "") == "text"
            )
            sys.stderr.write(f"OK (stop={resp.stop_reason}, reply={text!r})\n")
            flags = []
            if not use_thinking:
                flags.append("--no-thinking")
            if not use_cache:
                flags.append("--no-cache")
            sys.stderr.write(
                f"\n✓ works. For `analyze`, pass: {' '.join(flags) or '(no extra flags needed)'}\n"
            )
            return 0
        except Exception as e:
            msg = str(e)
            if len(msg) > 240:
                msg = msg[:240] + "…"
            sys.stderr.write(f"FAIL ({type(e).__name__}: {msg})\n")

    sys.stderr.write(
        "\n✗ all combos failed. Check base_url / auth / model id, then re-run.\n"
    )
    return 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="coder-profile", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    a = sub.add_parser("analyze", help="Run analysis and write Markdown reports.")
    a.add_argument("--sources", default="", help="comma list: claude_code,codex (default: all)")
    a.add_argument("--root", default=None, help="override transcript root (per-source default otherwise)")
    a.add_argument("--out", default="oc-reports", help="output directory (default ./oc-reports)")
    a.add_argument("--project", default=None, help="restrict to a single project name")
    a.add_argument("--since", default=None, help="only sessions on/after this date (ISO or Nd/Nw/Nh)")
    a.add_argument("--no-samples", action="store_true", help="disable peek_errors/peek_prompts samples")
    a.add_argument("--no-project-context", action="store_true",
                   help="disable peek_project_meta / peek_git_activity / peek_file (agent will only use transcript stats)")
    a.add_argument("--full-context", action="store_true", help="allow fuller (still truncated) samples; for deep analysis")
    a.add_argument("--no-llm", action="store_true", help="skip agent; use rules-based narrative")
    a.add_argument("--dump-llm-input", default=None, help="path: write everything sent to the model for privacy self-audit")
    _add_llm_flags(a)
    a.set_defaults(func=cmd_analyze)

    ping = sub.add_parser(
        "ping",
        help="Probe LLM endpoint (1-token request, bisects thinking/cache_control).",
    )
    _add_llm_flags(ping)
    ping.set_defaults(func=cmd_ping)
    return p


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
