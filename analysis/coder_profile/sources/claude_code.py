"""Claude Code transcript adapter.

Reads ``~/.claude/projects/<project-dir>/<session-id>.jsonl``. Each line is one
record with a ``type`` field in {user, assistant, system, attachment,
file-history-snapshot}. Assistant messages carry content blocks
(text / thinking / tool_use); user messages carry either a string prompt or a
list of tool_result blocks.

Sub-agent transcripts live under ``<session>/subagents/`` and are intentionally
not discovered as separate sessions — they'd double-count turns. Sidechain
turns inside a main session are still emitted, flagged ``is_sidechain``.
"""

from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import Iterator, Optional

from .base import (
    ASSISTANT_TEXT,
    COMMAND,
    SYSTEM,
    THINKING,
    TOOL_CALL,
    TOOL_RESULT,
    USER_PROMPT,
    Event,
    SessionRef,
    TranscriptSource,
    iter_jsonl,
    normalize_project,
    parse_ts,
)

_COMMAND_RE = re.compile(r"<command-name>([^<]+)</command-name>")
_SLASH_RE = re.compile(r"^\s*(/\w[\w-]*)")

# Cap each tool-input value so a single huge Edit/Bash doesn't blow up memory.
# Local-only; the model never sees these values.
_VALUE_CAP = 2000


def _cap_input(raw: dict) -> dict:
    out: dict = {}
    for k, v in (raw or {}).items():
        if isinstance(v, str) and len(v) > _VALUE_CAP:
            out[k] = v[:_VALUE_CAP] + "…<truncated>"
        elif isinstance(v, (list, tuple)):
            s = json.dumps(v, default=str) if not isinstance(v, str) else v
            out[k] = (s[:_VALUE_CAP] + "…<truncated>") if len(s) > _VALUE_CAP else v
        else:
            out[k] = v
    return out


def _extract_command(text: str) -> Optional[str]:
    """Pull a slash-command name out of a user string, if any."""
    if not text:
        return None
    m = _COMMAND_RE.search(text)
    if m:
        return m.group(1).strip()
    m = _SLASH_RE.match(text)
    if m:
        return m.group(1)
    return None


class ClaudeCodeSource(TranscriptSource):
    source_id = "claude_code"
    default_root = Path.home() / ".claude" / "projects"

    def discover(self, root: Path, since: Optional[datetime] = None) -> list[SessionRef]:
        root = root or self.default_root
        refs: list[SessionRef] = []
        if not root.is_dir():
            return refs
        for project_dir in sorted(p for p in root.iterdir() if p.is_dir()):
            for f in sorted(project_dir.glob("*.jsonl")):
                ref = self._inspect(f)
                if ref is None:
                    continue
                if since and ref.last_ts and ref.last_ts < since:
                    continue
                refs.append(ref)
        return refs

    def _inspect(self, path: Path) -> Optional[SessionRef]:
        """Lightweight scan: capture cwd-derived project + ts range + size."""
        cwd: Optional[str] = None
        first_ts: Optional[datetime] = None
        last_ts: Optional[datetime] = None
        session_id = path.stem
        for rec in iter_jsonl(path):
            ts = parse_ts(rec.get("timestamp"))
            if ts:
                if first_ts is None:
                    first_ts = ts
                last_ts = ts
            if cwd is None and rec.get("cwd"):
                cwd = rec["cwd"]
            if rec.get("sessionId"):
                session_id = rec["sessionId"]
        return SessionRef(
            source=self.source_id,
            project=normalize_project(cwd),
            session_id=session_id,
            path=path,
            first_ts=first_ts,
            last_ts=last_ts,
            size_bytes=path.stat().st_size,
            cwd=cwd,
        )

    def load_session(self, ref: SessionRef) -> Iterator[Event]:
        # tool_use_id -> tool_name, so tool_results inherit the caller's tool.
        tool_names: dict[str, str] = {}
        for rec in iter_jsonl(ref.path):
            yield from self._record_to_events(rec, ref, tool_names)

    def _record_to_events(
        self, rec: dict, ref: SessionRef, tool_names: dict[str, str]
    ) -> Iterator[Event]:
        rtype = rec.get("type")
        ts = parse_ts(rec.get("timestamp")) or ref.first_ts or datetime.utcnow()
        common = dict(
            source=self.source_id,
            session_id=rec.get("sessionId") or ref.session_id,
            project=normalize_project(rec.get("cwd")) if rec.get("cwd") else ref.project,
            ts=ts,
            is_meta=bool(rec.get("isMeta")),
            is_sidechain=bool(rec.get("isSidechain")),
        )
        extra = {k: rec[k] for k in ("version", "gitBranch", "userType") if k in rec}

        def mk(kind: str, **over) -> Event:
            # Allow per-event overrides of is_meta/is_sidechain without colliding.
            meta_keys = {"is_meta", "is_sidechain"}
            merged = {k: v for k, v in common.items() if k not in meta_keys or k not in over}
            merged["kind"] = kind
            merged.update(over)
            if "extra" not in merged:
                merged["extra"] = extra
            return Event(**merged)

        if rtype == "assistant":
            content = (rec.get("message") or {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    bt = block.get("type")
                    if bt == "text":
                        yield mk(ASSISTANT_TEXT, text=block.get("text"))
                    elif bt == "thinking":
                        yield mk(THINKING, text=block.get("thinking"))
                    elif bt == "tool_use":
                        name = block.get("name") or "unknown"
                        tid = block.get("id")
                        if tid:
                            tool_names[tid] = name
                        raw_input = block.get("input") or {}
                        yield mk(
                            TOOL_CALL,
                            tool_name=name,
                            tool_input_keys=list(raw_input.keys()),
                            tool_input=_cap_input(raw_input),
                        )
            return

        if rtype == "user":
            content = (rec.get("message") or {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict) or block.get("type") != "tool_result":
                        continue
                    tid = block.get("tool_use_id")
                    yield mk(
                        TOOL_RESULT,
                        tool_name=tool_names.get(tid, "") or None,
                        is_error=bool(block.get("is_error")),
                        text=self._truncate_result(block.get("content")),
                    )
                return
            if isinstance(content, str):
                cmd = _extract_command(content)
                if cmd:
                    yield mk(COMMAND, text=cmd)
                    return
                if common["is_meta"]:
                    yield mk(SYSTEM, is_meta=True)
                    return
                yield mk(USER_PROMPT, text=content)
            return

        if rtype == "system":
            sub = rec.get("subtype")
            content = rec.get("content")
            # local_command content is usually <local-command-stdout>…, not the
            # command name. Only emit a COMMAND if a real command name is present;
            # otherwise treat as system noise (the slash command is already
            # captured from the user-side wrapper record).
            if sub in {"local_command", "slash_command"}:
                cmd = _extract_command(content) if isinstance(content, str) else None
                if cmd:
                    yield mk(COMMAND, text=cmd)
                else:
                    yield mk(SYSTEM, text=content)
            else:
                yield mk(SYSTEM, text=rec.get("content"))
            return

        if rtype == "attachment":
            # Injected context (skill listings, env, etc.) — meta, no body leak.
            yield mk(SYSTEM, is_meta=True)

        # file-history-snapshot and anything else: ignore.

    @staticmethod
    def _truncate_result(content) -> Optional[str]:
        """Keep only a short prefix of a tool result for local diagnostics.

        Never sent to the model by default — peek tools control what leaves.
        """
        if content is None:
            return None
        if isinstance(content, list):
            # cc tool results can be a list of {type:text, text} blocks
            parts = []
            for b in content:
                if isinstance(b, dict) and isinstance(b.get("text"), str):
                    parts.append(b["text"])
            content = "\n".join(parts)
        if not isinstance(content, str):
            content = str(content)
        return content[:500]
