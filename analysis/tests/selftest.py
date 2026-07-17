"""Smoke test: load fixtures, run metrics, assert invariants. No API calls.

Run with::

    python -m coder_profile.tests.selftest

Or as pytest (each ``test_*`` is a pytest test too).
"""

from __future__ import annotations

import sys
from pathlib import Path

# Allow running via `python -m tests.selftest`, `python tests/selftest.py`,
# or `pytest`. Insert analysis/ (two levels up from this file) so that the
# coder_profile package is importable regardless of cwd.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from coder_profile.metrics import (  # noqa: E402
    compute_project_stats,
    compute_session_stats,
    project_stats_to_dict,
)
from coder_profile.sources.claude_code import ClaudeCodeSource  # noqa: E402
from coder_profile.sources.codex import CodexSource  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def _kinds(events) -> dict[str, int]:
    out: dict[str, int] = {}
    for e in events:
        out[e.kind] = out.get(e.kind, 0) + 1
    return out


def test_cc_loader_and_metrics() -> None:
    src = ClaudeCodeSource()
    refs = src.discover(FIXTURES / "cc")
    assert len(refs) == 1, f"expected 1 cc session, got {len(refs)}"
    assert refs[0].project == "demo-cc", f"project should derive from cwd, got {refs[0].project}"

    events = list(src.load_session(refs[0]))
    kinds = _kinds(events)
    assert kinds.get("user_prompt", 0) == 2, f"turns wrong: {kinds}"
    assert kinds.get("tool_call", 0) == 4, f"tool calls wrong: {kinds}"  # 2 Edit + 1 Read + 1 Write
    assert kinds.get("tool_result", 0) == 4, f"tool_results wrong: {kinds}"
    assert kinds.get("assistant_text", 0) >= 2, f"assistant text wrong: {kinds}"

    s = compute_session_stats(events)
    assert s.turns == 2
    assert s.tool_errors == 1
    assert s.tool_results_total == 4
    assert abs(s.tool_error_rate - 0.25) < 1e-6
    # 3 mutations (Edit, Edit, Write); first Edit verified by the Read that
    # follows. So verification_score = 1/3.
    assert s.verification_score is not None
    assert abs(s.verification_score - 1 / 3) < 1e-6, s.verification_score
    assert "python" in s.languages, f"should detect python from .py paths: {s.languages}"


def test_codex_loader_and_metrics() -> None:
    src = CodexSource()
    refs = src.discover(FIXTURES / "codex")
    assert len(refs) == 1, f"expected 1 codex session, got {len(refs)}"
    assert refs[0].project == "demo-codex"

    events = list(src.load_session(refs[0]))
    kinds = _kinds(events)
    assert kinds.get("user_prompt", 0) == 2, f"codex turns wrong: {kinds}"
    assert kinds.get("tool_call", 0) == 1, f"codex tool calls wrong: {kinds}"
    assert kinds.get("tool_result", 0) == 1, f"codex tool_results wrong: {kinds}"
    assert kinds.get("thinking", 0) == 1, f"codex thinking wrong: {kinds}"

    s = compute_session_stats(events)
    assert s.turns == 2
    assert s.tool_errors == 1


def test_project_aggregation_and_privacy() -> None:
    src = ClaudeCodeSource()
    refs = src.discover(FIXTURES / "cc")
    sessions = []
    for ref in refs:
        events = sorted(src.load_session(ref), key=lambda e: e.ts)
        sessions.append(compute_session_stats(events))
    project = compute_project_stats(sessions)
    d = project_stats_to_dict(project)

    # Authoritative signals.
    assert d["sessions"] == 1
    assert d["total_turns"] == 2
    assert d["total_tool_calls"] == 4
    assert d["proficiency"]["stack_breadth"] == 1
    assert "python" in d["proficiency"]["languages"]
    assert "coding-heavy" in d["working_style"]
    assert d["proficiency"]["verification_score"] is not None

    # Privacy: no raw prompt text or full tool inputs in the serialized view.
    flat = str(d)
    for leaked in ("帮我实现", "def foo", "def test", "new_string"):
        assert leaked not in flat, f"raw data leaked into project_stats_to_dict: {leaked!r}"


def test_rules_based_narrative_renders() -> None:
    from coder_profile.report import render_project_report, rules_based_narrative

    src = ClaudeCodeSource()
    refs = src.discover(FIXTURES / "cc")
    sessions = [
        compute_session_stats(sorted(src.load_session(r), key=lambda e: e.ts))
        for r in refs
    ]
    project = compute_project_stats(sessions)
    stats = project_stats_to_dict(project)
    narrative = rules_based_narrative(stats)
    md = render_project_report(stats, narrative)
    # All five sections must be present and non-empty.
    for section in ("用户画像", "优点", "不足", "用法建议", "编程成长建议"):
        assert section in md, f"missing section {section!r}"


def test_skill_usage_extraction() -> None:
    """Skill 工具调用 + slash command 都进 skill_usage Counter;
    built-in CLI commands (/clear 等) 被过滤掉。"""
    src = ClaudeCodeSource()
    refs = src.discover(FIXTURES / "cc_skills")
    assert len(refs) == 1, f"expected 1 cc_skills session, got {len(refs)}"
    events = list(src.load_session(refs[0]))
    s = compute_session_stats(events)
    # /commit slash command (bare form, matched by _SLASH_RE), with leading / stripped
    assert s.skill_usage.get("commit") == 1, f"commit not tracked: {dict(s.skill_usage)}"
    # <command-name>/review-pr</command-name> via XML tag — regression coverage
    # for the _COMMAND_RE closing-tag fix (used to be </command>, now </command-name>).
    assert s.skill_usage.get("review-pr") == 1, f"<command-name> form not parsed: {dict(s.skill_usage)}"
    # Skill tool call carries {"skill": "frontend-design"}
    assert s.skill_usage.get("frontend-design") == 1, f"Skill tool not tracked: {dict(s.skill_usage)}"
    # /clear is in the built-in CLI command blocklist
    assert "clear" not in s.skill_usage, f"/clear should be filtered: {dict(s.skill_usage)}"


def test_scan_installed_skills_mocked() -> None:
    """scan_installed_skills 用 fixture plugins 目录,返回 fake-skill/fake-cmd
    + built-in skills;skill body 不应泄漏。"""
    from coder_profile import skills as skills_mod
    from coder_profile.skills import scan_installed_skills
    orig_home = skills_mod.PLUGINS_HOME
    skills_mod.PLUGINS_HOME = FIXTURES / "plugins"
    try:
        result = scan_installed_skills()
        names = {s["name"] for s in result["installed"]}
        assert "fake-skill" in names, f"fake-skill missing: {names}"
        assert "fake-cmd" in names, f"fake-cmd missing: {names}"
        # built-in skills should always appear
        assert "claude-api" in names, f"builtin missing: {names}"
        # skill body must not leak — only frontmatter is read
        flat = str(result)
        assert "should NOT be read" not in flat, "skill body leaked into result"
        # fixture install should not produce unscannable entries
        assert not result["unscannable"], f"unexpected unscannable: {result['unscannable']}"
    finally:
        skills_mod.PLUGINS_HOME = orig_home


def test_skill_catalog_mocked() -> None:
    """get_skill_catalog 解析 fixture marketplace + mock GitHub API。
    覆盖:URL 三种形态、缺失字段、category/min_stars/top_n 过滤、null stars 排序、缓存命中。"""
    import base64
    import json
    import re
    import tempfile
    import urllib.error
    import urllib.request

    from coder_profile import skill_catalog as sc
    from coder_profile.skill_catalog import get_skill_catalog

    STARS = {
        ("alice", "alpha-skill"): 1000,
        ("bob", "beta-skill"): 50,
        ("carol", "gamma-skill"): 10,
        ("eve", "epsilon-skill"): 0,
        ("eve", "zeta-skill"): 500,
        ("frank", "eta-skill"): 200,
    }

    class _MockResp:
        def __init__(self, body: bytes, status: int = 200):
            self._body = body
            self.status = status

        def read(self) -> bytes:
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    call_log: list[str] = []

    def _mock_urlopen(url, *args, **kwargs):
        url_str = url.full_url if hasattr(url, "full_url") else str(url)
        call_log.append(url_str)
        if "marketplace.json" in url_str:
            fixture = (FIXTURES / "marketplace" / "sample_marketplace.json").read_bytes()
            encoded = base64.b64encode(fixture).decode("ascii")
            body = json.dumps({"content": encoded, "encoding": "base64"}).encode("utf-8")
            return _MockResp(body)
        m = re.search(r"/repos/([^/]+)/([^/?#]+)", url_str)
        if m:
            owner, repo = m.group(1), m.group(2)
            stars = STARS.get((owner, repo))
            if stars is None:
                raise urllib.error.HTTPError(url_str, 404, "not found", {}, None)
            body = json.dumps({"stargazers_count": stars}).encode("utf-8")
            return _MockResp(body)
        raise ValueError(f"unexpected URL: {url_str}")

    orig_urlopen = urllib.request.urlopen

    def run(**kwargs):
        return get_skill_catalog(cache_home=Path(_tmp.name), github_token=None, **kwargs)

    _tmp = tempfile.TemporaryDirectory()
    try:
        urllib.request.urlopen = _mock_urlopen

        # Default call: top_n=12, no filter.
        call_log.clear()
        result = run()
        skills = result["skills"]
        assert len(skills) == 8, f"expected 8 skills, got {len(skills)}: {[s['name'] for s in skills]}"
        # Sorted by stars desc, null-stars last (then by name).
        assert skills[0]["name"] == "alpha-skill" and skills[0]["stars"] == 1000
        assert skills[1]["name"] == "zeta-skill" and skills[1]["stars"] == 500
        assert skills[2]["name"] == "eta-skill" and skills[2]["stars"] == 200
        # URL form parsing: beta (.git suffix), gamma (git+ssh form).
        beta = next(s for s in skills if s["name"] == "beta-skill")
        assert beta["stars"] == 50, f"beta URL .git suffix parse failed: {beta}"
        gamma = next(s for s in skills if s["name"] == "gamma-skill")
        assert gamma["stars"] == 10, f"gamma git+ssh URL parse failed: {gamma}"
        # Null-stars entries sorted last, by name asc within null group.
        assert skills[-1]["name"] == "theta-skill"
        assert skills[-2]["name"] == "delta-skill"
        assert skills[-1]["stars_unknown"] is True
        assert skills[-2]["stars_unknown"] is True
        # Stats + unauthed flag.
        stats = result["stats"]
        assert stats["stars_fetched"] == 6, f"stars_fetched wrong: {stats}"
        assert stats["stars_unknown"] == 2, f"stars_unknown wrong: {stats}"
        assert result["unauthed"] is True
        first_call_count = len(call_log)
        # 1 marketplace + 6 repo lookups = 7 HTTP calls expected.
        assert first_call_count == 7, f"first call HTTP count: {first_call_count}: {call_log}"

        # Cache: second call (same args) should hit cache for both marketplace and stars.
        call_log.clear()
        run()
        cached_count = len(call_log)
        assert cached_count == 0, f"second call should hit cache, got {cached_count} HTTP: {call_log}"

        # category filter.
        dev = run(category="development")
        dev_names = [s["name"] for s in dev["skills"]]
        assert dev_names == ["alpha-skill", "eta-skill", "beta-skill"], f"category filter wrong: {dev_names}"

        # min_stars filter: null-stars entries kept.
        popular = run(min_stars=100)
        popular_names = [s["name"] for s in popular["skills"]]
        assert "beta-skill" not in popular_names, f"min_stars=100 should filter beta (50): {popular_names}"
        assert "delta-skill" in popular_names, f"min_stars should keep null-stars entries: {popular_names}"
        assert "theta-skill" in popular_names, f"min_stars should keep null-stars entries: {popular_names}"
    finally:
        urllib.request.urlopen = orig_urlopen
        _tmp.cleanup()

    # top_n=3 with FRESH cache: pre-sort by name (no cached stars), candidates = alpha/beta/delta.
    _tmp2 = tempfile.TemporaryDirectory()
    try:
        urllib.request.urlopen = _mock_urlopen
        result = get_skill_catalog(top_n=3, cache_home=Path(_tmp2.name), github_token=None)
        skills = result["skills"]
        assert len(skills) == 3, f"top_n=3 should return 3: {[s['name'] for s in skills]}"
        # alpha (1000), beta (50), delta (null).
        assert skills[0]["name"] == "alpha-skill" and skills[0]["stars"] == 1000
        assert skills[1]["name"] == "beta-skill" and skills[1]["stars"] == 50
        assert skills[2]["name"] == "delta-skill" and skills[2]["stars_unknown"] is True
    finally:
        urllib.request.urlopen = orig_urlopen
        _tmp2.cleanup()


def main() -> int:
    tests = [
        test_cc_loader_and_metrics,
        test_codex_loader_and_metrics,
        test_project_aggregation_and_privacy,
        test_rules_based_narrative_renders,
        test_skill_usage_extraction,
        test_scan_installed_skills_mocked,
        test_skill_catalog_mocked,
    ]
    failed = 0
    for t in tests:
        try:
            t()
            print(f"PASS  {t.__name__}")
        except AssertionError as e:
            failed += 1
            print(f"FAIL  {t.__name__}: {e}")
        except Exception as e:
            failed += 1
            print(f"ERROR {t.__name__}: {type(e).__name__}: {e}")
    if failed:
        print(f"\n{failed} test(s) failed")
        return 1
    print("\nALL SELFTEST OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
