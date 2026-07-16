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


def main() -> int:
    tests = [
        test_cc_loader_and_metrics,
        test_codex_loader_and_metrics,
        test_project_aggregation_and_privacy,
        test_rules_based_narrative_renders,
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
