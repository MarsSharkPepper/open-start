"""Project-context probes used by the analysis agent at runtime.

The agent calls these (via tools in :mod:`coder_profile.agent.tools`) to pull
project metadata, git history, and on-demand file snippets — combining them
with transcript-derived stats to form a richer usage profile.

Design constraints:

- **Pure functions, no agent dependency.** Each function takes a project root
  and returns a JSON-serializable dict (or ``None`` when the data is absent).
  They never raise on missing data — the agent must tolerate sparse context.
- **Truncation everywhere.** READMEs, manifests, file snippets — all capped so
  one huge file can't blow up the agent's context budget.
- **Path-jail.** ``read_file_snippet`` resolves the requested path and refuses
  anything that escapes the project root.
"""

from __future__ import annotations

import json
import re
import subprocess
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Optional

# Markers that say "this directory is a project root". Order matters: .git
# wins because it's unambiguous, then project instructions, then manifests.
_GIT_DIR = ".git"
_INSTRUCTION_FILES = ("CLAUDE.md", "AGENTS.md", "GEMINI.md", ".cursorrules")
_MANIFEST_FILES = (
    "package.json", "pyproject.toml", "setup.py", "requirements.txt",
    "pom.xml", "build.gradle", "build.gradle.kts", "go.mod", "Cargo.toml",
    "Gemfile", "composer.json", "CMakeLists.txt", "Makefile",
)

_README_FILES = ("README.md", "README.rst", "README.txt", "README")

# Truncation caps. Keep total agent-visible payload bounded even when the
# project is huge.
_README_CAP = 1200
_CLAUDE_MD_CAP = 3000        # project instructions are high-signal, allow more
_MANIFEST_RAW_CAP = 1500
_DIR_LIST_CAP = 40           # top-level entries returned
_FILE_SNIPPET_CAP = 2000     # per-file peek
_GIT_LOG_LIMIT = 60          # commits pulled for the summary


def find_project_root(cwd: Optional[Path]) -> Optional[Path]:
    """Walk up from ``cwd`` looking for the first project marker.

    Returns the original ``cwd`` (resolved) if no marker is found — caller
    can then decide whether that's good enough.
    """
    if cwd is None:
        return None
    try:
        start = Path(cwd).resolve()
    except (OSError, RuntimeError):
        return None
    if not start.is_dir():
        return None

    for p in ([start] + list(start.parents)):
        # Stop wandering at the user's home — nothing above is "a project".
        if p == p.parent:
            break
        try:
            if (p / _GIT_DIR).exists():
                return p
            for marker in (*_INSTRUCTION_FILES, *_MANIFEST_FILES):
                if (p / marker).is_file():
                    return p
        except (PermissionError, OSError):
            continue
    return start


def list_top_level(root: Path) -> dict:
    """One-level directory listing, split into dirs and files."""
    out: dict = {"dirs": [], "files": [], "truncated": False}
    if not root.is_dir():
        return out
    try:
        entries = sorted(root.iterdir(), key=lambda x: (x.is_file(), x.name.lower()))
    except (PermissionError, OSError):
        return out
    for entry in entries:
        if entry.name.startswith(".git"):
            continue
        if len(out["dirs"]) + len(out["files"]) >= _DIR_LIST_CAP:
            out["truncated"] = True
            break
        try:
            if entry.is_dir():
                out["dirs"].append(entry.name)
            elif entry.is_file():
                out["files"].append(entry.name)
        except (PermissionError, OSError):
            continue
    return out


def read_readme(root: Path) -> Optional[dict]:
    for name in _README_FILES:
        p = root / name
        if p.is_file():
            try:
                text = p.read_text(encoding="utf-8", errors="replace")
            except (PermissionError, OSError):
                continue
            return {
                "path": name,
                "size": len(text),
                "preview": text[:_README_CAP],
                "truncated": len(text) > _README_CAP,
            }
    return None


def read_instruction_file(root: Path) -> Optional[dict]:
    """Project instructions: CLAUDE.md / AGENTS.md / etc. High-signal context."""
    for name in _INSTRUCTION_FILES:
        p = root / name
        if p.is_file():
            try:
                text = p.read_text(encoding="utf-8", errors="replace")
            except (PermissionError, OSError):
                continue
            cap = _CLAUDE_MD_CAP if name in ("CLAUDE.md", "AGENTS.md") else _README_CAP
            return {
                "path": name,
                "size": len(text),
                "preview": text[:cap],
                "truncated": len(text) > cap,
            }
    return None


def read_manifest(root: Path) -> Optional[dict]:
    """Find and lightly parse the project's manifest.

    Returns ``{path, parser, fields, raw_preview}`` where ``fields`` holds
    the name/description/deps-keys we managed to extract, and ``raw_preview``
    is a capped slice of the raw text for the agent to interpret itself.
    """
    for name in _MANIFEST_FILES:
        p = root / name
        if not p.is_file():
            continue
        try:
            raw = p.read_text(encoding="utf-8", errors="replace")
        except (PermissionError, OSError):
            continue
        return {
            "path": name,
            "fields": _parse_manifest_fields(name, raw),
            "raw_preview": raw[:_MANIFEST_RAW_CAP],
            "truncated": len(raw) > _MANIFEST_RAW_CAP,
        }
    return None


def _parse_manifest_fields(name: str, raw: str) -> dict:
    """Best-effort extraction of name/description/deps_keys for common formats."""
    fields: dict = {}
    try:
        if name in ("package.json", "composer.json"):
            data = json.loads(raw)
            fields["name"] = data.get("name")
            fields["description"] = data.get("description")
            deps = data.get("dependencies") or {}
            fields["deps_keys"] = list(deps.keys())[:25] if isinstance(deps, dict) else []
        elif name == "pyproject.toml":
            # tomllib is 3.11+; fall back to regex on failure.
            try:
                import tomllib
                data = tomllib.loads(raw)
                proj = data.get("project") or {}
                fields["name"] = proj.get("name")
                fields["description"] = proj.get("description")
                deps = proj.get("dependencies") or []
                fields["deps_keys"] = [str(d).split()[0] for d in deps][:25]
            except Exception:
                fields["name"] = _first_match(r'(?m)^name\s*=\s*"([^"]+)"', raw)
                fields["description"] = _first_match(r'(?m)^description\s*=\s*"([^"]+)"', raw)
        elif name == "go.mod":
            fields["module"] = _first_match(r"(?m)^module\s+(\S+)", raw)
        elif name == "Cargo.toml":
            fields["name"] = _first_match(r'(?m)^name\s*=\s*"([^"]+)"', raw)
        elif name == "pom.xml":
            fields["artifact_id"] = _first_match(r"<artifactId>([^<]+)</artifactId>", raw)
            fields["name"] = _first_match(r"<name>([^<]+)</name>", raw)
            fields["description"] = _first_match(r"<description>([^<]+)</description>", raw)
    except Exception:
        pass
    return {k: v for k, v in fields.items() if v}


def _first_match(pattern: str, text: str) -> Optional[str]:
    m = re.search(pattern, text)
    return m.group(1) if m else None


def git_log_summary(root: Path, since: Optional[str] = None) -> Optional[dict]:
    """``git log`` summary: recent commits + time/author distribution.

    Returns ``None`` when the path isn't a git repo or git isn't available.
    """
    if not (root / _GIT_DIR).exists():
        return None

    fmt = "%h|%aI|%an|%s"
    args = ["git", "-C", str(root), "log", f"--format={fmt}", f"-n {_GIT_LOG_LIMIT}"]
    if since:
        args.append(f"--since={since}")
    try:
        out = subprocess.run(args, capture_output=True, text=True, timeout=10)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None

    commits: list[dict] = []
    hours: Counter = Counter()
    weekdays: Counter = Counter()
    authors: Counter = Counter()
    agent_traces: Counter = Counter()
    first_ts: Optional[datetime] = None
    last_ts: Optional[datetime] = None

    for line in out.stdout.splitlines():
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        h, ts_str, author, subject = parts
        ts = _parse_git_iso(ts_str)
        if ts:
            hours[_hour_band(ts.hour)] += 1
            weekdays[ts.strftime("%a")] += 1
            if first_ts is None or ts < first_ts:
                first_ts = ts
            if last_ts is None or ts > last_ts:
                last_ts = ts
        authors[author] += 1
        for label, hit in (
            ("co_authored_claude", "Co-Authored-By: Claude" in subject),
            ("generated_with_claude", "Generated with [Claude" in subject),
            ("claude_code_tag", "🤖" in subject or "Claude Code" in subject),
        ):
            if hit:
                agent_traces[label] += 1
        commits.append({
            "hash": h, "ts": ts_str, "author": author,
            "subject": subject[:140],
        })

    return {
        "commit_count": len(commits),
        "commits": commits[:30],   # cap what the agent sees; full count still reported
        "first_ts": first_ts.isoformat() if first_ts else None,
        "last_ts": last_ts.isoformat() if last_ts else None,
        "top_authors": authors.most_common(5),
        "hour_band": dict(hours),
        "weekday": dict(weekdays),
        "agent_traces": dict(agent_traces),
    }


def _parse_git_iso(s: str) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def _hour_band(h: int) -> str:
    if 0 <= h < 6:
        return "night"
    if h < 12:
        return "morning"
    if h < 18:
        return "afternoon"
    return "evening"


def read_file_snippet(root: Path, rel_path: str, max_chars: int = _FILE_SNIPPET_CAP) -> Optional[dict]:
    """Read an arbitrary file under the project root, with path-jail.

    Refuses paths that resolve outside ``root``. Binary files are detected
    and returned as ``{binary: True, size}`` rather than decoded garbage.
    """
    target = (root / rel_path).resolve()
    try:
        target.relative_to(root.resolve())
    except ValueError:
        return {"error": "path escapes project root"}
    if not target.is_file():
        return {"error": "not a file", "path": rel_path}

    try:
        size = target.stat().st_size
        with target.open("rb") as fh:
            chunk = fh.read(max_chars + 1)
    except (PermissionError, OSError) as e:
        return {"error": f"{type(e).__name__}: {e}"}

    # Detect binary: presence of NUL byte in the head.
    if b"\x00" in chunk[:2048]:
        return {"path": rel_path, "size": size, "binary": True}

    text = chunk.decode("utf-8", errors="replace")
    return {
        "path": rel_path,
        "size": size,
        "preview": text[:max_chars],
        "truncated": len(text) > max_chars,
    }


def build_project_meta(root: Optional[Path]) -> dict:
    """One-shot summary the ``peek_project_meta`` tool returns.

    Tolerates missing root / missing files gracefully — every field optional.
    """
    if root is None:
        return {"available": False, "reason": "no project root resolved"}
    if not root.exists():
        return {"available": False, "reason": "root no longer exists", "root": str(root)}

    root = root.resolve()
    return {
        "available": True,
        "root": str(root),
        "is_git_repo": (root / _GIT_DIR).exists(),
        "top_level": list_top_level(root),
        "manifest": read_manifest(root),
        "readme": read_readme(root),
        "instructions": read_instruction_file(root),
    }
