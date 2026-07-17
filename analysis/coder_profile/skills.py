"""Installed Claude Code skills discovery.

Scans ``~/.claude/plugins/`` to enumerate installed skills/plugins, used by
the ``peek_installed_skills`` agent tool to compute the "installed but never
used" diff against transcript-derived ``skill_usage``.

Privacy contract
----------------
Only reads frontmatter (``name`` + ``description``) of ``SKILL.md`` and
``commands/*.md`` files. Never reads skill body content. All IO errors are
swallowed and surfaced in the ``unscannable`` list — the function never raises.

The ``PLUGINS_HOME`` module-level constant exists so tests can monkeypatch it
to point at a fixture directory; do not inline ``Path.home()`` calls.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Optional

# Module-level so tests can monkeypatch. Resolved at import time — tests that
# want a different home must mutate this attribute directly.
PLUGINS_HOME = Path.home() / ".claude" / "plugins"

# Built-in skills shipped with Claude Code itself; not discoverable on disk.
# Sourced from claude-code runtime; will drift as upstream adds new ones.
# When the diff runs against ``proficiency.skills_used``, the agent sees these
# marked ``source="builtin"`` and can downweight them appropriately.
BUILTIN_SKILLS = {
    "claude-api",
    "update-config",
    "frontend-design",
    "loop",
    "simplify",
    "keybindings-help",
}

# Minimal frontmatter parser — we only need name + description. Avoids pulling
# in a YAML dependency for two flat fields.
_NAME_RE = re.compile(r"(?m)^name:\s*(.+?)\s*$")
_DESC_RE = re.compile(r"(?m)^description:\s*(.+?)\s*$")

# Cap description length sent to the agent — keeps payload bounded.
_DESC_CAP = 200


def _parse_frontmatter(text: str) -> tuple[Optional[str], Optional[str]]:
    """Pull name + description from a markdown frontmatter block.

    Returns ``(None, None)`` if the file has no frontmatter or no name field.
    """
    if not text.startswith("---"):
        return None, None
    end = text.find("\n---", 3)
    if end < 0:
        return None, None
    block = text[3:end]
    name_m = _NAME_RE.search(block)
    desc_m = _DESC_RE.search(block)
    name = name_m.group(1).strip().strip("\"'") if name_m else None
    desc = desc_m.group(1).strip().strip("\"'") if desc_m else None
    if desc and len(desc) > _DESC_CAP:
        desc = desc[:_DESC_CAP] + "…"
    return name, desc


def _scan_one_plugin(install_path: Path) -> list[dict]:
    """Enumerate skills + commands under one plugin install path.

    Returns dicts with keys: name, description, kind, path. ``source`` /
    ``plugin`` / ``marketplace`` are filled in by the caller.
    """
    found: list[dict] = []

    skills_dir = install_path / "skills"
    try:
        skill_md_files = sorted(skills_dir.glob("*/SKILL.md"))
    except (PermissionError, OSError):
        skill_md_files = []
    for md in skill_md_files:
        try:
            text = md.read_text(encoding="utf-8", errors="replace")
        except (PermissionError, OSError):
            continue
        name, desc = _parse_frontmatter(text)
        if not name:
            name = md.parent.name  # fall back to directory name
        found.append({
            "name": name,
            "description": desc,
            "kind": "skill",
            "path": str(md.relative_to(install_path)),
        })

    cmds_dir = install_path / "commands"
    try:
        cmd_files = sorted(cmds_dir.glob("*.md"))
    except (PermissionError, OSError):
        cmd_files = []
    for md in cmd_files:
        try:
            text = md.read_text(encoding="utf-8", errors="replace")
        except (PermissionError, OSError):
            continue
        name, desc = _parse_frontmatter(text)
        if not name:
            name = md.stem  # fall back to filename without .md
        found.append({
            "name": name,
            "description": desc,
            "kind": "command",
            "path": str(md.relative_to(install_path)),
        })
    return found


def scan_installed_skills() -> dict:
    """Return installed skills/plugins from ``~/.claude/plugins/``.

    Shape::

        {
          "installed": [
            {"name", "description", "kind", "source", "plugin", "marketplace"}
          ],
          "unscannable": [str, ...] | None
        }

    ``source`` ∈ ``{"plugin", "builtin"}``.
    ``kind`` ∈ ``{"skill", "command"}``.

    All IO / parse errors are swallowed and surfaced in ``unscannable``;
    the function never raises.
    """
    installed: list[dict] = []
    unscannable: list[str] = []

    # Built-in skills first — ship with Claude Code itself, not on disk.
    for name in sorted(BUILTIN_SKILLS):
        installed.append({
            "name": name,
            "description": None,
            "kind": "skill",
            "source": "builtin",
            "plugin": None,
            "marketplace": None,
            "note": "Claude Code 内置 skill,安装状态无法验证",
        })

    manifest = PLUGINS_HOME / "installed_plugins.json"
    if not manifest.is_file():
        return {"installed": installed, "unscannable": None}

    try:
        data = json.loads(manifest.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError) as e:
        return {
            "installed": installed,
            "unscannable": [f"installed_plugins.json parse failed: {type(e).__name__}: {e}"],
        }

    # Schema (claude-code 2.x): {"version": 2, "plugins": {"<p>@<mp>": [entry, ...]}}
    plugins = data.get("plugins") if isinstance(data, dict) else None
    if not isinstance(plugins, dict):
        top_keys = list(data.keys()) if isinstance(data, dict) else type(data).__name__
        return {
            "installed": installed,
            "unscannable": [f"installed_plugins.json schema unexpected: top-level={top_keys!r}"],
        }

    for key, entries in plugins.items():
        if not isinstance(key, str):
            continue
        if "@" in key:
            plugin_name, marketplace = key.split("@", 1)
        else:
            plugin_name, marketplace = key, None

        # Schema v2: entries is a list (one per install scope). Be tolerant
        # of a single-dict form for forward/back compat.
        if isinstance(entries, dict):
            entries_list = [entries]
        elif isinstance(entries, list):
            entries_list = entries
        else:
            continue

        for entry in entries_list:
            if not isinstance(entry, dict):
                continue
            install_path_str = entry.get("installPath") or entry.get("install_path")
            if not install_path_str:
                continue
            install_path = Path(str(install_path_str)).expanduser()
            # Tolerate relative paths by resolving against PLUGINS_HOME. Real
            # installs always use absolute paths, but this makes fixture-based
            # tests portable across machines.
            if not install_path.is_absolute():
                install_path = PLUGINS_HOME / install_path
            if not install_path.is_dir():
                unscannable.append(f"{key}: installPath not a dir: {install_path}")
                continue
            for found in _scan_one_plugin(install_path):
                found["source"] = "plugin"
                found["plugin"] = plugin_name
                found["marketplace"] = marketplace
                installed.append(found)

    # Dedup by (name, kind) — same skill may appear under multiple scopes/plugins.
    seen: set[tuple[str, str]] = set()
    deduped: list[dict] = []
    for s in installed:
        dedup_key = (s["name"], s["kind"])
        if dedup_key in seen:
            continue
        seen.add(dedup_key)
        deduped.append(s)

    return {"installed": deduped, "unscannable": unscannable or None}
