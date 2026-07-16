"""Codex CLI transcript adapter.

Reads ``~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl``. Each line is one record
with ``type`` in {session_meta, event_msg, response_item}.

- ``session_meta``  -> session id, cwd, model provider/version (telemetry only).
- ``response_item`` -> the authoritative content. ``payload.type`` is ``message``
  (role user/assistant, content blocks input_text/output_text), ``function_call``
  (tool invocation), ``function_call_output`` (tool result), or ``reasoning``.
- ``event_msg``     -> status telemetry (task_started/complete, token_count).
  Parsed only for token usage; message content is taken from response_item to
  avoid double-counting.

The local user only used Codex in chat/proposal mode, so no function_call
records exist on this machine — but the mapping below handles them defensively
so other users with tool-using Codex sessions are covered.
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

_COMMAND_RE = re.compile(r"<command-name>([^<]+)</command>")

_VALUE_CAP = 2000


def _cap(raw: dict) -> dict:
    out: dict = {}
    for k, v in (raw or {}).items():
        if isinstance(v, str) and len(v) > _VALUE_CAP:
            out[k] = v[:_VALUE_CAP] + "…<truncated>"
        else:
            out[k] = v
    return out


def _extract_command(text: str) -> Optional[str]:
    if not text:
        return None
    m = _COMMAND_RE.search(text)
    return m.group(1).strip() if m else None


class CodexSource(TranscriptSource):
    source_id = "codex"
    default_root = Path.home() / ".codex" / "sessions"

    def discover(self, root: Path, since: Optional[datetime] = None) -> list[SessionRef]:
        root = root or self.default_root
        refs: list[SessionRef] = []
        if not root.is_dir():
            return refs
        for f in sorted(root.rglob("rollout-*.jsonl")):
            ref = self._inspect(f)
            if ref is None:
                continue
            if since and ref.last_ts and ref.last_ts < since:
                continue
            refs.append(ref)
        return refs

    def _inspect(self, path: Path) -> Optional[SessionRef]:
        cwd: Optional[str] = None
        session_id = path.stem
        first_ts: Optional[datetime] = None
        last_ts: Optional[datetime] = None
        for rec in iter_jsonl(path):
            ts = parse_ts(rec.get("timestamp"))
            if ts:
                first_ts = first_ts or ts
                last_ts = ts
            if rec.get("type") == "session_meta":
                p = rec.get("payload") or {}
                cwd = p.get("cwd") or cwd
                session_id = p.get("id") or session_id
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
        call_to_tool: dict[str, str] = {}
        for rec in iter_jsonl(ref.path):
            yield from self._record_to_events(rec, ref, call_to_tool)

    def _record_to_events(
        self, rec: dict, ref: SessionRef, call_to_tool: dict[str, str]
    ) -> Iterator[Event]:
        rtype = rec.get("type")
        ts = parse_ts(rec.get("timestamp")) or ref.first_ts or datetime.utcnow()

        if rtype == "session_meta":
            p = rec.get("payload") or {}
            extra = {
                "originator": p.get("originator"),
                "cli_version": p.get("cli_version"),
                "model_provider": p.get("model_provider"),
                "source": p.get("source"),
            }
            # Emit one meta marker so the session has a boundary event.
            yield Event(
                source=self.source_id,
                session_id=p.get("id") or ref.session_id,
                project=normalize_project(p.get("cwd")) if p.get("cwd") else ref.project,
                ts=parse_ts(p.get("timestamp")) or ts,
                kind=SYSTEM,
                is_meta=True,
                extra={k: v for k, v in extra.items() if v is not None},
            )
            return

        if rtype == "response_item":
            p = rec.get("payload") or {}
            pt = p.get("type")
            base = dict(
                source=self.source_id,
                session_id=ref.session_id,
                project=ref.project,
                ts=ts,
            )
            if pt == "message":
                role = p.get("role")
                text = self._concat_text(p.get("content"))
                if role == "assistant":
                    yield Event(kind=ASSISTANT_TEXT, text=text, **base)
                else:
                    cmd = _extract_command(text)
                    if cmd:
                        yield Event(kind=COMMAND, text=cmd, **base)
                    else:
                        yield Event(kind=USER_PROMPT, text=text, **base)
                return
            if pt == "reasoning":
                yield Event(kind=THINKING, text=self._concat_text(p.get("content")), **base)
                return
            if pt == "function_call":
                name = p.get("name") or "unknown"
                call_id = p.get("call_id")
                if call_id:
                    call_to_tool[call_id] = name
                args = p.get("arguments")
                parsed: dict = {}
                if isinstance(args, str):
                    try:
                        parsed = json.loads(args)
                    except (json.JSONDecodeError, ValueError):
                        parsed = {}
                elif isinstance(args, dict):
                    parsed = args
                yield Event(
                    kind=TOOL_CALL,
                    tool_name=name,
                    tool_input_keys=list(parsed.keys()),
                    tool_input=_cap(parsed),
                    **base,
                )
                return
            if pt == "function_call_output":
                call_id = p.get("call_id")
                out = p.get("output")
                yield Event(
                    kind=TOOL_RESULT,
                    tool_name=call_to_tool.get(call_id, "") or None,
                    is_error=bool(p.get("error")),
                    text=self._truncate(out),
                    **base,
                )
                return
            return

        if rtype == "event_msg":
            # Telemetry only — skip; message content comes from response_item.
            return

    @staticmethod
    def _concat_text(content) -> Optional[str]:
        if content is None:
            return None
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = []
            for b in content:
                if isinstance(b, dict) and isinstance(b.get("text"), str):
                    parts.append(b["text"])
            return "\n".join(parts) if parts else None
        return str(content)

    @staticmethod
    def _truncate(content) -> Optional[str]:
        if content is None:
            return None
        if isinstance(content, dict):
            content = content.get("text") or json.dumps(content)
        if not isinstance(content, str):
            content = str(content)
        return content[:500]
