"""Orchestrate the analysis agent and fall back to rules-based output.

Two paths share the same renderer:

1. **Agent path** (ANTHROPIC_API_KEY present, no --no-llm): run a manual
   tool-use loop against ``claude-opus-4-6``. The agent explores sources /
   projects, calls ``submit_narrative`` per project and ``submit_aggregate``
   once at the end.
2. **Rules path** (no key, --no-llm, or agent failure): iterate every project,
   run :func:`report.rules_based_narrative`, render the same Markdown.

Either way the runner ends with one Markdown file per (source, project) plus
an ``_aggregate.md`` written under ``outdir``.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Optional

from ..metrics import (
    compute_global_stats,
    compute_project_stats,
    compute_session_stats,
    global_stats_to_dict,
    project_stats_to_dict,
)
from ..report import (
    infer_skill_tier,
    render_aggregate_report,
    render_project_report,
    rules_based_narrative,
)
from ..sources.base import SessionRef
from .prompt import RUBRIC
from .tools import TOOL_DEFINITIONS, ToolContext

# Hard cap on agent turns. Beyond this we stop the model and fill in any
# missing narratives with the rules-based fallback so we always emit output.
_MAX_AGENT_ITERATIONS = 120

# Sensible default for direct Anthropic API. Override via --model /
# CODER_PROFILE_MODEL when pointing at a self-hosted / fine-tuned backend.
_DEFAULT_ANTHROPIC_MODEL = "claude-opus-4-6"


def _env_bool(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


@dataclass
class LLMConfig:
    """All knobs for the LLM backend the agent talks to.

    Defaults resolve from environment so the runner works without any CLI
    flags for users who've already exported ANTHROPIC_* vars. CLI flags
    override env, env overrides defaults.
    """

    model: str = _DEFAULT_ANTHROPIC_MODEL
    base_url: Optional[str] = None           # None -> SDK picks up ANTHROPIC_BASE_URL
    api_key: Optional[str] = None            # None -> SDK picks up ANTHROPIC_API_KEY
    auth_token: Optional[str] = None         # None -> SDK picks up ANTHROPIC_AUTH_TOKEN
    no_thinking: bool = False                # drop thinking:{type:adaptive} (self-hosted backends)
    no_cache: bool = False                   # drop cache_control (self-hosted backends)
    max_tokens: int = 16000

    @classmethod
    def from_env(cls) -> "LLMConfig":
        return cls(
            model=os.environ.get("CODER_PROFILE_MODEL", _DEFAULT_ANTHROPIC_MODEL),
            base_url=os.environ.get("ANTHROPIC_BASE_URL") or None,
            api_key=os.environ.get("ANTHROPIC_API_KEY") or None,
            auth_token=os.environ.get("ANTHROPIC_AUTH_TOKEN") or None,
            no_thinking=_env_bool("CODER_PROFILE_NO_THINKING"),
            no_cache=_env_bool("CODER_PROFILE_NO_CACHE"),
        )

    def resolved_auth(self) -> Optional[str]:
        """First non-empty auth credential (api_key preferred, then auth_token)."""
        return self.api_key or self.auth_token

    def anthropic_client_kwargs(self) -> dict:
        """kwargs to pass to anthropic.Anthropic(); only includes explicitly-set fields."""
        kwargs: dict = {}
        if self.base_url:
            kwargs["base_url"] = self.base_url
        if self.api_key:
            kwargs["api_key"] = self.api_key
        elif self.auth_token:
            kwargs["auth_token"] = self.auth_token
        return kwargs


def run(
    sources_registry: dict,
    refs_by_source: dict[str, list[SessionRef]],
    outdir: Path,
    no_llm: bool = False,
    no_samples: bool = False,
    full_context: bool = False,
    project_context: bool = True,
    dump_llm_input: Optional[Path] = None,
    llm: Optional[LLMConfig] = None,
) -> dict:
    """Run analysis (agent or fallback) and write reports. Returns a summary dict."""
    outdir.mkdir(parents=True, exist_ok=True)
    context = ToolContext(
        refs_by_source=refs_by_source,
        sources_registry=sources_registry,
        no_samples=no_samples,
        full_context=full_context,
        project_context=project_context,
    )

    # Pick up explicit CLI config first, otherwise fall back to env vars.
    llm = llm or LLMConfig.from_env()

    # Any auth credential (explicit or env) unlocks the agent path.
    has_auth = bool(llm.resolved_auth()) or bool(
        os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")
    )
    use_agent = has_auth and not no_llm

    if use_agent:
        try:
            _run_agent_loop(context, llm, dump_llm_input)
        except Exception as e:
            # Agent failed mid-run: keep what we have, fill gaps with rules.
            sys.stderr.write(
                f"[coder_profile] agent loop failed ({type(e).__name__}: {e}); "
                "falling back to rules-based narrative for any missing projects.\n"
            )
            traceback.print_exc(file=sys.stderr)

    # ----- render reports (always; agent narrative preferred, rules fallback) --- #

    project_files: list[str] = []
    all_project_stats = []

    for source in refs_by_source:
        projects = sorted({r.project for r in refs_by_source[source]})
        for project in projects:
            sessions = _compute_sessions(sources_registry, refs_by_source, source, project)
            if not sessions:
                continue
            stats = compute_project_stats(sessions)
            all_project_stats.append(stats)
            narrative = context.narratives.get((source, project)) or rules_based_narrative(
                project_stats_to_dict(stats)
            )
            md = render_project_report(project_stats_to_dict(stats), narrative)
            fname = outdir / f"{_safe(source)}__{_safe(project)}.md"
            fname.write_text(md, encoding="utf-8")
            project_files.append(str(fname))

    # Global aggregate.
    gstats = compute_global_stats(all_project_stats) if all_project_stats else None
    if gstats:
        gstats_dict = global_stats_to_dict(gstats)
        agg_md = render_aggregate_report(gstats_dict, context.aggregate_narrative)
        agg_path = outdir / "_aggregate.md"
        agg_path.write_text(agg_md, encoding="utf-8")
    else:
        agg_path = outdir / "_aggregate.md"
        agg_path.write_text("# 用法画像 · 全局聚合\n\n_(未发现任何会话数据)_\n", encoding="utf-8")

    return {
        "projects": len(all_project_stats),
        "project_files": project_files,
        "aggregate_file": str(agg_path),
        "agent_used": use_agent and bool(context.narratives),
        "narratives_submitted": len(context.narratives),
        "tool_calls": context.tool_call_log,
    }


# --------------------------------------------------------------------------- #
# Agent loop
# --------------------------------------------------------------------------- #


def _run_agent_loop(
    context: ToolContext, llm: LLMConfig, dump_path: Optional[Path]
) -> None:
    """Manual Anthropic-SDK agentic loop. Mutates ``context.narratives``."""
    try:
        import anthropic
    except ImportError as e:
        raise RuntimeError(
            "anthropic SDK not installed (pip install anthropic); "
            "re-run with --no-llm for rules-based output."
        ) from e

    # Pass through only the fields the caller explicitly set; for anything
    # None, let the SDK pick up its standard env vars (ANTHROPIC_BASE_URL /
    # ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN).
    client = anthropic.Anthropic(**llm.anthropic_client_kwargs())

    system_block: dict = {"type": "text", "text": RUBRIC}
    if not llm.no_cache:
        # cache_control is a no-op on backends that don't implement it, but
        # some strict self-hosted proxies reject unknown fields — let --no-cache
        # drop it cleanly.
        system_block["cache_control"] = {"type": "ephemeral"}
    system_blocks = [system_block]
    # Per-run kickoff. Kept OUT of the cached system prefix because it varies.
    kickoff = (
        f"开始分析。今天的安全/隐私约束:"
        f" no_samples={'on' if context.no_samples else 'off'},"
        f" full_context={'on' if context.full_context else 'off'}."
        " 第一步请调用 list_sources。"
    )
    messages: list[dict] = [{"role": "user", "content": kickoff}]

    if dump_path:
        dump_path.parent.mkdir(parents=True, exist_ok=True)
        with dump_path.open("w", encoding="utf-8") as fh:
            fh.write("=== SYSTEM ===\n")
            fh.write(RUBRIC)
            fh.write("\n=== KICKOFF ===\n")
            fh.write(kickoff)
            fh.write("\n=== TURNS ===\n")

    for _ in range(_MAX_AGENT_ITERATIONS):
        create_kwargs = dict(
            model=llm.model,
            max_tokens=llm.max_tokens,
            system=system_blocks,
            tools=TOOL_DEFINITIONS,
            messages=messages,
        )
        if not llm.no_thinking:
            # adaptive thinking is Opus 4.6 / Sonnet 4.6 only. Self-hosted
            # or fine-tuned backends usually don't recognize this field —
            # drop it with --no-thinking.
            create_kwargs["thinking"] = {"type": "adaptive"}
        resp = client.messages.create(**create_kwargs)

        # Always append the assistant turn verbatim (needed for the next turn
        # to make sense — tool_use blocks reference their position).
        messages.append({"role": "assistant", "content": resp.content})

        if dump_path:
            with dump_path.open("a", encoding="utf-8") as fh:
                fh.write(f"\n--- assistant stop={resp.stop_reason} ---\n")
                for block in resp.content:
                    btype = getattr(block, "type", "?")
                    if btype == "text":
                        fh.write(f"[text] {block.text}\n")
                    elif btype == "thinking":
                        fh.write(f"[thinking] {(getattr(block,'thinking','') or '')[:400]}\n")
                    elif btype == "tool_use":
                        fh.write(f"[tool_use] {block.name} {json.dumps(block.input, ensure_ascii=False)[:600]}\n")

        if resp.stop_reason == "end_turn":
            return

        # If the model wants tools, execute and feed results back.
        tool_results = []
        for block in resp.content:
            if getattr(block, "type", None) != "tool_use":
                continue
            args = block.input or {}
            if not isinstance(args, dict):
                args = {"_raw": str(args)}
            result_str = context.call(block.name, args)
            tool_results.append({
                "type": "tool_result",
                "tool_use_id": block.id,
                "content": result_str,
            })
            if dump_path:
                with dump_path.open("a", encoding="utf-8") as fh:
                    fh.write(f"[tool_result] {block.name} -> {result_str[:800]}\n")

        if not tool_results:
            # Model stopped without tool calls and without end_turn — push it.
            messages.append({
                "role": "user",
                "content": "请继续。如果所有项目和聚合都已提交,直接停止即可。",
            })
            continue

        messages.append({"role": "user", "content": tool_results})

    # Hit the iteration cap without an explicit end_turn. Whatever narratives
    # made it through are kept; renderer fills the rest with rules-based output.


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


def _compute_sessions(sources_registry, refs_by_source, source, project):
    adapter = sources_registry.get(source)
    if adapter is None:
        return []
    out = []
    for ref in refs_by_source.get(source, []):
        if ref.project != project:
            continue
        events = list(adapter.load_session(ref))
        events.sort(key=lambda e: e.ts)
        if not events:
            continue
        out.append(compute_session_stats(events))
    return out


def _safe(name: str) -> str:
    """Make a filesystem-safe token from a project / source name."""
    keep = "-_."
    return "".join(c if (c.isalnum() or c in keep) else "_" for c in name) or "unknown"
