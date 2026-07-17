"""Skill catalog: fetch Anthropic marketplace + join GitHub stars.

Public surface: ``get_skill_catalog()`` returns top-N plugins sorted by
GitHub stars, with metadata for the analysis agent to recommend
"该装但没装" Claude Code skills.

Privacy contract (do not violate):
  - Only fetches public Anthropic marketplace JSON and public GitHub repo
    metadata. No user data leaves the machine.
  - ``GITHUB_TOKEN`` (if set) goes only into the ``Authorization`` header;
    never logged, never persisted to cache files, never put in error messages.
  - All network/IO errors are swallowed and surfaced via null fields or the
    ``note`` / ``error`` envelope; this module never raises.

Module-level constants (``CACHE_HOME``, ``GITHUB_TOKEN_ENV``) are mutable
so tests can monkeypatch them — mirrors the ``PLUGINS_HOME`` pattern in
``skills.py``. ``get_skill_catalog`` also accepts ``cache_home`` and
``github_token`` overrides for inline test injection.
"""

from __future__ import annotations

import base64
import json
import os
import re
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# ─── module-level constants (monkeypatch-able) ───────────────────────────

MARKETPLACE_URL = (
    "https://api.github.com/repos/anthropics/claude-plugins-official/"
    "contents/.claude-plugin/marketplace.json"
)
CACHE_HOME = Path.home() / ".claude" / "cache" / "skills"
GITHUB_TOKEN_ENV = "GITHUB_TOKEN"

MARKETPLACE_TTL_SECONDS = 86400  # 24h
STAR_TTL_SECONDS = 604800        # 7d
MAX_TOP_N = 50
DEFAULT_TOP_N = 12
MAX_WORKERS = 8
UNAUTHED_CAP = 60  # GitHub unauthenticated rate limit per hour

# Matches github.com[/:]owner/repo with optional .git suffix and end markers.
# Covers https://github.com/foo/bar, https://github.com/foo/bar.git,
# git+ssh://git@github.com/foo/bar.git, https://github.com/foo/bar/tree/main.
_REPO_RE = re.compile(r"github\.com[/:]([^/]+)/([^/]+?)(?:\.git)?(?:$|[/?#])")


# ─── URL parsing ─────────────────────────────────────────────────────────

def _parse_owner_repo(url: Optional[str]) -> Optional[Tuple[str, str]]:
    if not url:
        return None
    m = _REPO_RE.search(url)
    if not m:
        return None
    return (m.group(1), m.group(2))


# ─── cache helpers ───────────────────────────────────────────────────────
#
# Cache files are written as the full envelope (including ``fetched_at``).
# ``_cache_write`` does NOT add another envelope layer — caller controls
# the on-disk shape. ``_cache_read`` returns the envelope as-is.

def _iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _cache_path(name: str, cache_home: Path) -> Path:
    return cache_home / f"{name}.json"


def _cache_read(name: str, ttl_seconds: int, cache_home: Path) -> Tuple[Optional[dict], bool]:
    """Returns (envelope, stale).

    - File missing/unparseable → (None, False)
    - File exists, fetched_at unparseable → (envelope, True)
    - File exists, age <= TTL → (envelope, False)
    - File exists, age >  TTL → (envelope, True)
    """
    p = _cache_path(name, cache_home)
    try:
        raw = p.read_text(encoding="utf-8")
        envelope = json.loads(raw)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return (None, False)
    if not isinstance(envelope, dict):
        return (None, False)
    fetched_at = envelope.get("fetched_at", "")
    try:
        ts = datetime.strptime(fetched_at, "%Y-%m-%dT%H:%M:%SZ").timestamp()
    except (ValueError, TypeError):
        return (envelope, True)
    age = time.time() - ts
    return (envelope, age > ttl_seconds)


def _cache_write(name: str, envelope: dict, cache_home: Path) -> None:
    """Atomic write via .tmp + os.replace. Non-fatal on OSError."""
    p = _cache_path(name, cache_home)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_text(json.dumps(envelope, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)
    except OSError:
        pass


def _read_cached_stars(
    owner: str, repo: str, cache_home: Path
) -> Tuple[Optional[int], bool]:
    env, stale = _cache_read(f"stars/{owner}__{repo}", STAR_TTL_SECONDS, cache_home)
    if env is None:
        return (None, False)
    stars = env.get("stars")
    if not isinstance(stars, int):
        return (None, True)
    return (stars, stale)


def _write_cached_stars(owner: str, repo: str, stars: int, cache_home: Path) -> None:
    _cache_write(
        f"stars/{owner}__{repo}",
        {"fetched_at": _iso_now(), "stars": stars},
        cache_home,
    )


# ─── HTTP helpers ────────────────────────────────────────────────────────

def _gh_headers(token: Optional[str]) -> Dict[str, str]:
    h = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "open-context-coder-profile",
    }
    if token:
        h["Authorization"] = f"Bearer {token}"
    return h


def _http_get_json(url: str, token: Optional[str], timeout: int = 15) -> dict:
    """GET URL, return parsed JSON. Raises on non-2xx or network error."""
    req = urllib.request.Request(url, headers=_gh_headers(token))
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read()
    return json.loads(body)


# ─── marketplace fetch ───────────────────────────────────────────────────

def _decode_marketplace_payload(payload: Any) -> List[dict]:
    """GitHub Contents API returns {content: base64, encoding: 'base64'}.
    Raw API or pass-through JSON returns {plugins: [...]} directly."""
    if isinstance(payload, dict) and payload.get("encoding") == "base64":
        try:
            raw = base64.b64decode(payload["content"])
            decoded = json.loads(raw)
            if isinstance(decoded, dict):
                plugins = decoded.get("plugins", [])
                return plugins if isinstance(plugins, list) else []
        except (KeyError, ValueError, TypeError):
            return []
        return []
    if isinstance(payload, dict):
        plugins = payload.get("plugins", [])
        return plugins if isinstance(plugins, list) else []
    return []


def _normalize_plugin(raw: dict) -> dict:
    """Tolerant extraction. Unknown fields ignored; missing fields defaulted."""
    source = raw.get("source")
    source_url: Optional[str] = None
    if isinstance(source, str):
        source_url = source
    elif isinstance(source, dict):
        # Prefer url; fall back to path (in-repo plugin, no GitHub URL).
        source_url = source.get("url") or source.get("path")
    author = raw.get("author")
    author_name: Optional[str] = None
    if isinstance(author, dict):
        author_name = author.get("name")
    elif isinstance(author, str):
        author_name = author
    return {
        "name": raw.get("name", "") or "",
        "description": raw.get("description", "") or "",
        "category": raw.get("category"),
        "author": author_name,
        "homepage": raw.get("homepage"),
        "source_url": source_url,
    }


def _fetch_marketplace(
    token: Optional[str], force_refresh: bool, cache_home: Path
) -> Tuple[dict, Optional[str]]:
    """Returns (marketplace_view, note).

    marketplace_view = {fetched_at, plugins: [normalized]}
    note is set when using stale cache or schema drift; None otherwise.
    """
    if not force_refresh:
        env, stale = _cache_read(
            "marketplace", MARKETPLACE_TTL_SECONDS, cache_home
        )
        if env is not None and not stale:
            plugins = env.get("plugins", [])
            if isinstance(plugins, list):
                return (env, None)
    # Need a fresh fetch.
    try:
        payload = _http_get_json(MARKETPLACE_URL, token)
        plugins_raw = _decode_marketplace_payload(payload)
        if not plugins_raw:
            note = "schema drift detected: marketplace has no plugins array"
            env, stale = _cache_read(
                "marketplace", MARKETPLACE_TTL_SECONDS, cache_home
            )
            if env is not None and isinstance(env.get("plugins"), list):
                return (env, note + ("; using stale cache" if stale else ""))
            empty_view = {"fetched_at": _iso_now(), "plugins": []}
            return (empty_view, note)
        plugins = [_normalize_plugin(p) for p in plugins_raw if isinstance(p, dict)]
        view = {"fetched_at": _iso_now(), "plugins": plugins}
        _cache_write("marketplace", view, cache_home)
        return (view, None)
    except (urllib.error.URLError, ValueError, OSError) as e:
        # Network / parse failure — try stale cache.
        env, _stale = _cache_read(
            "marketplace", MARKETPLACE_TTL_SECONDS, cache_home
        )
        if env is not None and isinstance(env.get("plugins"), list):
            note = (
                f"using stale cache from {env.get('fetched_at', '?')}: "
                f"{type(e).__name__}"
            )
            return (env, note)
        empty_view = {"fetched_at": _iso_now(), "plugins": []}
        return (
            empty_view,
            f"marketplace unreachable: {type(e).__name__}: {e}",
        )


# ─── stars fetch ─────────────────────────────────────────────────────────

def _fetch_one_stars(owner: str, repo: str, token: Optional[str]) -> Optional[int]:
    url = f"https://api.github.com/repos/{owner}/{repo}"
    try:
        body = _http_get_json(url, token)
    except Exception:
        return None
    if not isinstance(body, dict):
        return None
    stars = body.get("stargazers_count")
    if isinstance(stars, int):
        return stars
    if isinstance(stars, str) and stars.isdigit():
        return int(stars)
    return None


def _fetch_stars_batch(
    repos: List[Tuple[str, str]],
    token: Optional[str],
    cache_home: Path,
    max_workers: int = MAX_WORKERS,
    cap: Optional[int] = None,
) -> Tuple[Dict[str, Optional[int]], int]:
    """Returns (stars_map, skipped_count).

    stars_map key is 'owner/repo', value is int or None on failure.
    skipped_count = repos not attempted due to cap.
    """
    if cap is not None and len(repos) > cap:
        targets = repos[:cap]
        skipped = len(repos) - cap
    else:
        targets = list(repos)
        skipped = 0
    out: Dict[str, Optional[int]] = {}
    if not targets:
        return out, skipped
    with ThreadPoolExecutor(max_workers=max_workers) as ex:
        futs = {ex.submit(_fetch_one_stars, o, r, token): f"{o}/{r}" for o, r in targets}
        for f in as_completed(futs):
            key = futs[f]
            try:
                out[key] = f.result()
            except Exception:
                out[key] = None
    # Persist successful fetches to cache.
    for k, v in out.items():
        if v is None:
            continue
        parts = k.split("/", 1)
        if len(parts) == 2:
            _write_cached_stars(parts[0], parts[1], v, cache_home)
    return out, skipped


# ─── main entry ──────────────────────────────────────────────────────────

def _sort_key(skill: dict) -> Tuple[int, int, str]:
    """Sort by: real-stars group first (0), then -stars asc, then name asc.
    Null-stars group (1) always sorts last."""
    stars = skill.get("stars")
    if stars is None:
        return (1, 0, skill.get("name") or "")
    return (0, -stars, skill.get("name") or "")


def get_skill_catalog(
    category: Optional[str] = None,
    top_n: int = DEFAULT_TOP_N,
    min_stars: int = 0,
    force_refresh: bool = False,
    cache_home: Optional[Path] = None,
    github_token: Optional[str] = None,
) -> dict:
    """Fetch + filter + sort skill catalog.

    ``cache_home`` / ``github_token`` optional overrides for testability
    (mirrors ``scan_installed_skills``' ``PLUGINS_HOME`` pattern).
    """
    home = cache_home if cache_home is not None else CACHE_HOME
    token = (
        github_token
        if github_token is not None
        else os.environ.get(GITHUB_TOKEN_ENV)
    )

    # Cap top_n.
    if top_n <= 0:
        top_n = DEFAULT_TOP_N
    if top_n > MAX_TOP_N:
        top_n = MAX_TOP_N

    # 1. fetch marketplace (24h cache).
    mp_view, note = _fetch_marketplace(token, force_refresh, home)
    plugins = mp_view.get("plugins", [])
    if not isinstance(plugins, list):
        plugins = []

    # 2. filter by category.
    if category:
        plugins = [p for p in plugins if p.get("category") == category]

    # 3. pre-sort using cached stars so we fetch stars only for top_n candidates.
    def pre_sort_key(p: dict) -> Tuple[int, int, str]:
        or_ = _parse_owner_repo(p.get("source_url"))
        if or_ is None:
            return (1, 0, p.get("name") or "")
        s, _ = _read_cached_stars(or_[0], or_[1], home)
        if s is None:
            return (1, 0, p.get("name") or "")
        return (0, -s, p.get("name") or "")

    plugins_sorted = sorted(plugins, key=pre_sort_key)

    # 4. take top_n candidates.
    candidates = plugins_sorted[:top_n]

    # 5. fetch missing/stale stars for candidates.
    repos_to_fetch: List[Tuple[str, str]] = []
    seen: set = set()
    for p in candidates:
        or_ = _parse_owner_repo(p.get("source_url"))
        if or_ is None:
            continue
        if or_ in seen:
            continue
        seen.add(or_)
        s, stale = _read_cached_stars(or_[0], or_[1], home)
        if s is None or stale:
            repos_to_fetch.append(or_)

    unauthed = token is None
    # Cap applies to the fetch list (mainly for top_n > 60 + no token edge).
    cap = UNAUTHED_CAP if unauthed else None
    if repos_to_fetch:
        _fetch_stars_batch(repos_to_fetch, token, home, cap=cap)

    # 6. assemble result with fresh stars from cache.
    result_skills: List[dict] = []
    stars_fetched = 0
    stars_unknown = 0
    for p in candidates:
        or_ = _parse_owner_repo(p.get("source_url"))
        stars: Optional[int] = None
        stars_unknown_flag = True
        if or_ is not None:
            s, _ = _read_cached_stars(or_[0], or_[1], home)
            if s is not None:
                stars = s
                stars_unknown_flag = False
                stars_fetched += 1
            else:
                stars_unknown += 1
        else:
            stars_unknown += 1
        result_skills.append({
            "name": p.get("name"),
            "description": p.get("description"),
            "category": p.get("category"),
            "author": p.get("author"),
            "homepage": p.get("homepage"),
            "source_url": p.get("source_url"),
            "stars": stars,
            "stars_unknown": stars_unknown_flag,
        })

    # 7. re-sort by fresh stars (null last).
    result_skills.sort(key=_sort_key)

    # 8. min_stars filter (stars_unknown entries always kept).
    if min_stars > 0:
        result_skills = [
            s for s in result_skills
            if s["stars_unknown"] or (s["stars"] is not None and s["stars"] >= min_stars)
        ]

    return {
        "skills": result_skills,
        "fetched_at": mp_view.get("fetched_at"),
        "cache_ttl_hours": MARKETPLACE_TTL_SECONDS // 3600,
        "rate_limited": False,
        "unauthed": unauthed,
        "stats": {
            "total": len(plugins),
            "returned": len(result_skills),
            "stars_fetched": stars_fetched,
            "stars_unknown": stars_unknown,
            "stars_skipped": 0,
        },
        "note": note,
    }
