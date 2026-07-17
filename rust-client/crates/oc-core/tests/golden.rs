//! Golden tests against `analysis/tests/fixtures`. Port of `selftest.py` —
//! asserts the Rust core produces byte-for-byte compatible event counts,
//! metric values, and privacy guarantees as the Python original.
//!
//! Fixtures live outside this crate at `analysis/tests/fixtures/{cc,codex}/`,
//! resolved relative to `CARGO_MANIFEST_DIR` so the test runs from any cwd.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use oc_core::metrics::{
    compute_project_stats, compute_session_stats, project_stats_to_json, SessionStats,
};
use oc_core::report::{render_project_report, rules_based_narrative};
use oc_core::sources::base::TranscriptSource;
use oc_core::sources::claude_code::ClaudeCodeSource;
use oc_core::sources::codex::CodexSource;

fn fixtures_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../analysis/tests/fixtures")
}

fn kind_counts(events: &[oc_core::sources::base::Event]) -> HashMap<String, usize> {
    let mut out = HashMap::new();
    for e in events {
        *out.entry(e.kind.clone()).or_insert(0) += 1;
    }
    out
}

// Mirror of `selftest.test_cc_loader_and_metrics`.
#[test]
fn cc_loader_and_metrics() {
    let src = ClaudeCodeSource::default();
    let refs = src.discover(&fixtures_root().join("cc"), None);
    assert_eq!(refs.len(), 1, "expected 1 cc session, got {}", refs.len());
    assert_eq!(
        refs[0].project, "demo-cc",
        "project should derive from cwd, got {}",
        refs[0].project
    );

    let events = src.load_session(&refs[0]);
    let kinds = kind_counts(&events);
    assert_eq!(
        kinds.get("user_prompt").copied().unwrap_or(0),
        2,
        "turns wrong: {:?}",
        kinds
    );
    // 2 Edit + 1 Read + 1 Write.
    assert_eq!(
        kinds.get("tool_call").copied().unwrap_or(0),
        4,
        "tool calls wrong: {:?}",
        kinds
    );
    assert_eq!(
        kinds.get("tool_result").copied().unwrap_or(0),
        4,
        "tool_results wrong: {:?}",
        kinds
    );
    assert!(
        kinds.get("assistant_text").copied().unwrap_or(0) >= 2,
        "assistant text wrong: {:?}",
        kinds
    );

    let s = compute_session_stats(&events);
    assert_eq!(s.turns, 2);
    assert_eq!(s.tool_errors, 1);
    assert_eq!(s.tool_results_total, 4);
    assert!(
        (s.tool_error_rate() - 0.25).abs() < 1e-6,
        "tool_error_rate = {}",
        s.tool_error_rate()
    );
    // 3 mutations (Edit, Edit, Write); first Edit verified by the Read that
    // follows. So verification_score = 1/3.
    let verif = s.verification_score.expect("verification_score should be set");
    assert!(
        (verif - 1.0 / 3.0).abs() < 1e-6,
        "verification_score = {}",
        verif
    );
    assert!(
        s.languages.contains("python"),
        "should detect python from .py paths: {:?}",
        s.languages
    );
}

// Mirror of `selftest.test_codex_loader_and_metrics`.
#[test]
fn codex_loader_and_metrics() {
    let src = CodexSource::default();
    let refs = src.discover(&fixtures_root().join("codex"), None);
    assert_eq!(refs.len(), 1, "expected 1 codex session, got {}", refs.len());
    assert_eq!(refs[0].project, "demo-codex");

    let events = src.load_session(&refs[0]);
    let kinds = kind_counts(&events);
    assert_eq!(
        kinds.get("user_prompt").copied().unwrap_or(0),
        2,
        "codex turns wrong: {:?}",
        kinds
    );
    assert_eq!(
        kinds.get("tool_call").copied().unwrap_or(0),
        1,
        "codex tool calls wrong: {:?}",
        kinds
    );
    assert_eq!(
        kinds.get("tool_result").copied().unwrap_or(0),
        1,
        "codex tool_results wrong: {:?}",
        kinds
    );
    assert_eq!(
        kinds.get("thinking").copied().unwrap_or(0),
        1,
        "codex thinking wrong: {:?}",
        kinds
    );

    let s = compute_session_stats(&events);
    assert_eq!(s.turns, 2);
    assert_eq!(s.tool_errors, 1);
}

// Mirror of `selftest.test_project_aggregation_and_privacy`.
#[test]
fn project_aggregation_and_privacy() {
    let src = ClaudeCodeSource::default();
    let refs = src.discover(&fixtures_root().join("cc"), None);
    let mut sessions: Vec<SessionStats> = Vec::new();
    for r in &refs {
        let mut events = src.load_session(r);
        events.sort_by(|a, b| a.ts.cmp(&b.ts));
        sessions.push(compute_session_stats(&events));
    }
    let project = compute_project_stats(&sessions);
    let d = project_stats_to_json(&project);

    // Authoritative signals.
    assert_eq!(d["sessions"], 1);
    assert_eq!(d["total_turns"], 2);
    assert_eq!(d["total_tool_calls"], 4);
    assert_eq!(d["proficiency"]["stack_breadth"], 1);
    let langs = d["proficiency"]["languages"].as_array().expect("languages array");
    assert!(
        langs.iter().any(|v| v.as_str() == Some("python")),
        "languages missing python: {:?}",
        langs
    );
    let style = d["working_style"]
        .as_array()
        .expect("working_style array");
    assert!(
        style.iter().any(|v| v.as_str() == Some("coding-heavy")),
        "working_style missing coding-heavy: {:?}",
        style
    );
    assert!(
        !d["proficiency"]["verification_score"].is_null(),
        "verification_score should be present"
    );

    // Privacy: no raw prompt text or full tool inputs leak into the serialized view.
    let flat = d.to_string();
    for leaked in ["帮我实现", "def foo", "def test", "new_string"] {
        assert!(
            !flat.contains(leaked),
            "raw data leaked into project_stats_to_json: {:?}",
            leaked
        );
    }
}

// Mirror of `selftest.test_rules_based_narrative_renders`.
#[test]
fn rules_based_narrative_renders() {
    let src = ClaudeCodeSource::default();
    let refs = src.discover(&fixtures_root().join("cc"), None);
    let sessions: Vec<SessionStats> = refs
        .iter()
        .map(|r| {
            let mut events = src.load_session(r);
            events.sort_by(|a, b| a.ts.cmp(&b.ts));
            compute_session_stats(&events)
        })
        .collect();
    let project = compute_project_stats(&sessions);
    let narrative = rules_based_narrative(&project);
    let md = render_project_report(&project, Some(&narrative));
    for section in ["用户画像", "优点", "不足", "用法建议", "编程成长建议"] {
        assert!(
            md.contains(section),
            "missing section {:?} in rendered report",
            section
        );
    }
}

// Sanity: the fixtures path itself is present. If this fails the test machine
// is missing the `analysis/` tree — golden tests can't run.
#[test]
fn fixtures_are_present() {
    let root: &Path = &fixtures_root();
    assert!(root.is_dir(), "fixtures root not found: {}", root.display());
    assert!(
        root.join("cc/demo/sess-cc-1.jsonl").is_file(),
        "cc fixture missing"
    );
    assert!(
        root.join("codex/rollout-sess-codex-1.jsonl").is_file(),
        "codex fixture missing"
    );
}
