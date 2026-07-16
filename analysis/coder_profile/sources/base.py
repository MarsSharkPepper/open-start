"""Source-agnostic transcript model.

Every coding-agent adapter normalizes its raw transcript format into the
:class:`Event` stream defined here. The metrics layer and the analysis agent
operate only on this model, so adding a new agent source is "write one adapter"
and nothing else changes.
"""

from __future__ import annotations

from abc import ABC
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Optional


# Canonical event kinds. Adapters map source-specific structures onto these.
USER_PROMPT = "user_prompt"          # a real human prompt (non-meta, non-tool-result)
ASSISTANT_TEXT = "assistant_text"    # model prose
THINKING = "thinking"                # model reasoning text
TOOL_CALL = "tool_call"              # model invoking a tool
TOOL_RESULT = "tool_result"          # tool output back to the model
COMMAND = "command"                  # slash/command invocation, e.g. /clear
SYSTEM = "system"                    # system / meta / status lines


@dataclass
class Event:
    """One normalized record from any transcript source."""

    source: str                       # "claude_code" | "codex" | ...
    session_id: str
    project: str                      # normalized project id (cwd-derived)
    ts: datetime                      # UTC, timezone-aware
    kind: str                         # one of the constants above
    # Text of the event (prompt / assistant prose / thinking / truncated result).
    # Default-private: never sent to the model unless a gated peek tool exposes it.
    text: Optional[str] = None
    tool_name: Optional[str] = None
    tool_input_keys: list[str] = field(default_factory=list)  # keys only, sent to model
    # LOCAL-ONLY: full tool input (capped). Used by metrics for proficiency
    # signals (verification, stack breadth). Never serialized to the model —
    # only gated peek tools choose what to expose, and they expose derived
    # signals or heavily-truncated samples, not this dict.
    tool_input: dict = field(default_factory=dict)
    is_error: Optional[bool] = None
    is_meta: bool = False             # wrapper / injected context, not a real turn
    is_sidechain: bool = False        # sub-agent / background agent
    extra: dict = field(default_factory=dict)  # source-specific (model, version, ...)


@dataclass
class SessionRef:
    """A discovered transcript file and its coarse metadata."""

    source: str
    project: str
    session_id: str
    path: Path
    first_ts: Optional[datetime] = None
    last_ts: Optional[datetime] = None
    size_bytes: int = 0
    cwd: Optional[str] = None  # raw working dir from the transcript; needed for project-context probes


class TranscriptSource(ABC):
    """Adapter base. Subclasses implement discovery + parsing for one agent."""

    source_id: str = "base"
    default_root: Path = Path.home()

    def discover(self, root: Path, since: Optional[datetime] = None) -> list[SessionRef]:
        raise NotImplementedError

    def load_session(self, ref: SessionRef) -> Iterator[Event]:
        raise NotImplementedError


# --------------------------------------------------------------------------- #
# Shared helpers
# --------------------------------------------------------------------------- #

def parse_ts(value) -> Optional[datetime]:
    """Parse an ISO-8601 timestamp (cc) or epoch seconds (codex) into UTC.

    Returns ``None`` on anything unparseable — callers should skip gracefully.
    """
    if value is None:
        return None
    # Epoch seconds / milliseconds (codex uses ints in some event payloads).
    if isinstance(value, (int, float)):
        seconds = value / 1000 if abs(value) > 1e12 else value
        try:
            return datetime.fromtimestamp(seconds, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    if not isinstance(value, str) or not value:
        return None
    s = value.strip()
    # Python <3.11 datetime.fromisoformat doesn't accept a trailing "Z".
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def normalize_project(cwd: Optional[str]) -> str:
    """Derive a stable project id from a working directory path.

    Uses the final path segment (e.g. ``/Users/x/Projects/foo`` -> ``foo``).
    Adapters must pass the *real* cwd from a transcript record — not an
    encoded directory name — because cc's ``/``->``-`` encoding is lossy for
    hyphenated basenames like ``open-context``.
    """
    if not cwd:
        return "unknown"
    name = Path(cwd).name
    return name or "unknown"


def iter_jsonl(path: Path) -> Iterator[dict]:
    """Stream a JSONL file, yielding parsed objects and skipping bad lines.

    Robust against partial/garbage lines (the agent writes these occasionally
    during crashes) — a single corrupt line must not abort a whole session.
    """
    import json

    with path.open("r", encoding="utf-8", errors="replace") as fh:
        for lineno, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except (json.JSONDecodeError, ValueError):
                # A bad line in one session shouldn't fail the whole run.
                continue
