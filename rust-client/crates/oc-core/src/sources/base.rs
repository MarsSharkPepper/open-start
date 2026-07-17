//! Canonical `Event` / `SessionRef` models, `TranscriptSource` trait, and shared
//! parsing helpers (`parse_ts`, `normalize_project`, `iter_jsonl`).
//!
//! Port of `sources/base.py`. The `parse_ts` epoch heuristic (`abs(v) > 1e12`
//! ⇒ milliseconds, else seconds) and the trailing-`Z` handling must match
//! Python exactly — golden tests depend on it.

use std::path::{Path, PathBuf};

use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};

// Canonical event kinds. Adapters map source-specific structures onto these.
// Kept as `&str` constants (not an enum) to mirror Python's string comparisons
// throughout metrics/tools — a faithful port trades compile-time checks for
// parity with the Python spec.
pub const USER_PROMPT: &str = "user_prompt";
pub const ASSISTANT_TEXT: &str = "assistant_text";
pub const THINKING: &str = "thinking";
pub const TOOL_CALL: &str = "tool_call";
pub const TOOL_RESULT: &str = "tool_result";
pub const COMMAND: &str = "command";
pub const SYSTEM: &str = "system";

/// One normalized record from any transcript source.
///
/// Port of `Event` in `sources/base.py`. Field-by-field compatible: `text` is
/// default-private (never sent to the model unless a gated peek tool exposes
/// it), `tool_input` is local-only, and `tool_input_keys` / `extra` are the
/// model-facing projections.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub source: String,
    pub session_id: String,
    pub project: String,
    pub ts: DateTime<Utc>,
    pub kind: String,
    /// Prompt / assistant prose / thinking / truncated result text.
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    /// Keys only — the model sees these, never the full input.
    #[serde(default)]
    pub tool_input_keys: Vec<String>,
    /// LOCAL-ONLY full tool input (capped). Never serialized to the model;
    /// only gated peek tools choose what to expose.
    #[serde(default)]
    pub tool_input: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    pub is_error: Option<bool>,
    #[serde(default)]
    pub is_meta: bool,
    #[serde(default)]
    pub is_sidechain: bool,
    /// Source-specific (version, gitBranch, userType, originator, ...).
    #[serde(default)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// A discovered transcript file and its coarse metadata.
///
/// Port of `SessionRef` in `sources/base.py`.
#[derive(Debug, Clone)]
pub struct SessionRef {
    pub source: String,
    pub project: String,
    pub session_id: String,
    pub path: PathBuf,
    pub first_ts: Option<DateTime<Utc>>,
    pub last_ts: Option<DateTime<Utc>>,
    pub size_bytes: u64,
    /// Raw working dir from the transcript; needed for project-context probes.
    pub cwd: Option<String>,
}

/// Adapter base. Implementations do discovery + parsing for one agent.
///
/// Port of `TranscriptSource` ABC. `load_session` returns `Vec<Event>` rather
/// than a streaming iterator — metrics collect anyway, and a `Vec` keeps the
/// port faithful without lifetime gymnastics.
pub trait TranscriptSource: Send + Sync {
    fn source_id(&self) -> &str;
    fn default_root(&self) -> &Path;
    fn discover(&self, root: &Path, since: Option<DateTime<Utc>>) -> Vec<SessionRef>;
    fn load_session(&self, session_ref: &SessionRef) -> Vec<Event>;
}

// --------------------------------------------------------------------------- //
// Shared helpers
// --------------------------------------------------------------------------- //

/// Parse an ISO-8601 timestamp (cc) or epoch seconds/ms (codex) into UTC.
///
/// Returns `None` on anything unparseable — callers skip gracefully, matching
/// Python's behavior. Port of `parse_ts` in `sources/base.py`.
///
/// Accepts `Option<&Value>` so callers can pass `rec.get("timestamp")` directly;
/// `None` / `Value::Null` → `None`.
pub fn parse_ts(value: Option<&serde_json::Value>) -> Option<DateTime<Utc>> {
    let value = value?;
    match value {
        serde_json::Value::Null => None,
        serde_json::Value::Number(n) => {
            // Epoch seconds / milliseconds (codex uses ints in some payloads).
            // The `abs > 1e12` heuristic distinguishes ms from s — must match
            // Python exactly.
            let f = n.as_f64()?;
            let secs = if f.abs() > 1e12 { f / 1000.0 } else { f };
            Utc.timestamp_opt(secs as i64, 0).single()
        }
        serde_json::Value::String(s) => parse_iso(s),
        _ => None,
    }
}

/// ISO-8601 string → UTC. Handles trailing `Z`, explicit offsets, and naive
/// datetimes (assumed UTC, like Python). Also accepts bare dates.
fn parse_iso(s: &str) -> Option<DateTime<Utc>> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    // RFC 3339 covers the trailing-Z and +offset cases (chrono handles Z
    // natively, unlike Python <3.11 fromisoformat which is why the Python
    // code does the manual Z → +00:00 swap).
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    // Naive datetime (no tzinfo) — Python assumes UTC.
    for fmt in &["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(Utc.from_utc_datetime(&naive));
        }
    }
    // Bare date.
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d.and_hms_opt(0, 0, 0).map(|n| Utc.from_utc_datetime(&n));
    }
    None
}

/// Derive a stable project id from a working directory path.
///
/// Uses the final path segment (e.g. `/Users/x/Projects/foo` -> `foo`).
/// Adapters must pass the *real* cwd — not an encoded dir name — because cc's
/// `/`->`-` encoding is lossy for hyphenated basenames like `open-context`.
/// Port of `normalize_project` in `sources/base.py`.
pub fn normalize_project(cwd: Option<&str>) -> String {
    let cwd = match cwd {
        Some(c) if !c.is_empty() => c,
        _ => return "unknown".to_string(),
    };
    let name = Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if name.is_empty() {
        "unknown".to_string()
    } else {
        name.to_string()
    }
}

/// Stream a JSONL file, yielding parsed objects and skipping bad lines.
///
/// Robust against partial/garbage lines (the agent writes these occasionally
/// during crashes) — a single corrupt line must not abort a whole session.
/// Port of `iter_jsonl` in `sources/base.py`. Returns a `Vec` rather than an
/// iterator so callers don't borrow the lossydecoded buffer.
///
/// Invalid UTF-8 becomes replacement chars (Python `errors="replace"`).
pub fn iter_jsonl(path: &Path) -> Vec<serde_json::Value> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return Vec::new(),
    };
    let lossy = String::from_utf8_lossy(&bytes);
    let mut out = Vec::new();
    for line in lossy.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        // A bad line in one session shouldn't fail the whole run.
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            out.push(v);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ts_epoch_seconds_vs_millis() {
        // 1e12 threshold: 1_700_000_000 (s) vs 1_700_000_000_000 (ms).
        let s = parse_ts(Some(&serde_json::json!(1_700_000_000)));
        let ms = parse_ts(Some(&serde_json::json!(1_700_000_000_000_i64)));
        assert_eq!(s, ms);
        assert!(s.is_some());
    }

    #[test]
    fn parse_ts_iso_trailing_z() {
        let a = parse_ts(Some(&serde_json::json!("2026-07-14T10:00:00Z")));
        let b = parse_ts(Some(&serde_json::json!("2026-07-14T10:00:00+00:00")));
        assert_eq!(a, b);
        assert!(a.is_some());
    }

    #[test]
    fn parse_ts_naive_assumed_utc() {
        // Naive datetime with no offset is treated as UTC.
        let a = parse_ts(Some(&serde_json::json!("2026-07-14T10:00:00")));
        assert!(a.is_some());
    }

    #[test]
    fn parse_ts_null_and_garbage() {
        assert_eq!(parse_ts(Some(&serde_json::Value::Null)), None);
        assert_eq!(parse_ts(None), None);
        assert_eq!(parse_ts(Some(&serde_json::json!("not a date"))), None);
    }

    #[test]
    fn normalize_project_basic() {
        assert_eq!(normalize_project(Some("/Users/x/Projects/open-context")), "open-context");
        assert_eq!(normalize_project(Some("/tmp/demo-cc")), "demo-cc");
        assert_eq!(normalize_project(None), "unknown");
        assert_eq!(normalize_project(Some("")), "unknown");
    }
}
