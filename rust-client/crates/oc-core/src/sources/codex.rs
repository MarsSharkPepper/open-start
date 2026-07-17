//! Codex CLI adapter: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`.
//!
//! Port of `sources/codex.py`. Watch `payload.arguments` (a JSON string needing
//! a second parse) and `call_id` → tool-name linkage.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use regex::Regex;

use super::base::{
    iter_jsonl, normalize_project, parse_ts, Event, SessionRef, TranscriptSource, ASSISTANT_TEXT,
    COMMAND, SYSTEM, THINKING, TOOL_CALL, TOOL_RESULT, USER_PROMPT,
};

// Same closing-tag quirk as the cc adapter — copied verbatim from Python.
static COMMAND_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<command-name>([^<]+)</command>").unwrap());

const VALUE_CAP: usize = 2000;
const TRUNC_MARKER: &str = "\u{2026}<truncated>";

/// Cap tool-input values. Simpler than the cc variant: only strings are
/// truncated — lists/objects pass through untouched. Port of `_cap` in
/// `codex.py`.
fn cap(raw: &serde_json::Map<String, serde_json::Value>) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::new();
    for (k, v) in raw {
        match v {
            serde_json::Value::String(s) if s.chars().count() > VALUE_CAP => {
                let head: String = s.chars().take(VALUE_CAP).collect();
                out.insert(k.clone(), serde_json::Value::String(format!("{head}{TRUNC_MARKER}")));
            }
            _ => {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    out
}

/// Pull a command name out of a string. Codex only recognizes the
/// `<command-name>` tag (no leading-slash fallback). Port of `_extract_command`.
fn extract_command(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    COMMAND_RE
        .captures(text)
        .and_then(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
}

/// Concatenate a content field (string / list of {text} blocks / other).
/// Port of `_concat_text` in `codex.py`.
fn concat_text(content: Option<&serde_json::Value>) -> Option<String> {
    let content = content?;
    match content {
        serde_json::Value::Null => None,
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(arr) => {
            let parts: Vec<String> = arr
                .iter()
                .filter_map(|b| match b {
                    serde_json::Value::Object(_) => b.get("text").and_then(|t| t.as_str()).map(String::from),
                    _ => None,
                })
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        other => Some(other.to_string()),
    }
}

/// Truncate a tool result to 500 chars. Port of `_truncate`: dict → take `text`
/// or fall back to json.dumps, then cap.
fn truncate(content: Option<&serde_json::Value>) -> Option<String> {
    let content = content?;
    let s: String = match content {
        serde_json::Value::Null => return None,
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Object(map) => {
            // Python: content.get("text") or json.dumps(content)
            // `or` falls through on None / empty string / other falsy.
            match map.get("text").and_then(|t| t.as_str()) {
                Some(s) if !s.is_empty() => s.to_string(),
                _ => serde_json::to_string(content).unwrap_or_default(),
            }
        }
        other => other.to_string(),
    };
    Some(s.chars().take(500).collect())
}

struct Ctx {
    source: String,
    session_id: String,
    project: String,
    ts: DateTime<Utc>,
}

impl Ctx {
    fn ev(&self, kind: &str) -> Event {
        Event {
            source: self.source.clone(),
            session_id: self.session_id.clone(),
            project: self.project.clone(),
            ts: self.ts,
            kind: kind.to_string(),
            text: None,
            tool_name: None,
            tool_input_keys: Vec::new(),
            tool_input: serde_json::Map::new(),
            is_error: None,
            is_meta: false,
            is_sidechain: false,
            extra: serde_json::Map::new(),
        }
    }
}

pub struct CodexSource {
    default_root: PathBuf,
}

impl CodexSource {
    pub fn new(default_root: PathBuf) -> Self {
        Self { default_root }
    }
}

impl Default for CodexSource {
    fn default() -> Self {
        let root = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default()
            .join(".codex")
            .join("sessions");
        Self::new(root)
    }
}

impl TranscriptSource for CodexSource {
    fn source_id(&self) -> &str {
        "codex"
    }

    fn default_root(&self) -> &Path {
        &self.default_root
    }

    fn discover(&self, root: &Path, since: Option<DateTime<Utc>>) -> Vec<SessionRef> {
        let mut refs = Vec::new();
        if !root.is_dir() {
            return refs;
        }
        // rglob("rollout-*.jsonl") — recursive across the YYYY/MM/DD tree.
        let mut files: Vec<PathBuf> = walk_rollout(root);
        files.sort();
        for f in files {
            let Some(r) = self.inspect(&f) else { continue };
            if let Some(since) = since {
                if let Some(last) = r.last_ts {
                    if last < since {
                        continue;
                    }
                }
            }
            refs.push(r);
        }
        refs
    }

    fn load_session(&self, session_ref: &SessionRef) -> Vec<Event> {
        let mut call_to_tool: HashMap<String, String> = HashMap::new();
        let mut out = Vec::new();
        for rec in iter_jsonl(&session_ref.path) {
            self.record_to_events(&rec, session_ref, &mut call_to_tool, &mut out);
        }
        out
    }
}

/// Recursive collect of `rollout-*.jsonl`. Equivalent to Python's `rglob`.
fn walk_rollout(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = dir.read_dir() else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.file_name()
                .and_then(|n| n.to_str())
                .map_or(false, |n| n.starts_with("rollout-") && n.ends_with(".jsonl"))
            {
                out.push(p);
            }
        }
    }
    out
}

impl CodexSource {
    fn inspect(&self, path: &Path) -> Option<SessionRef> {
        let mut cwd: Option<String> = None;
        let mut first_ts: Option<DateTime<Utc>> = None;
        let mut last_ts: Option<DateTime<Utc>> = None;
        let mut session_id = path.file_stem()?.to_string_lossy().into_owned();
        for rec in iter_jsonl(path) {
            if let Some(t) = parse_ts(rec.get("timestamp")) {
                if first_ts.is_none() {
                    first_ts = Some(t);
                }
                last_ts = Some(t);
            }
            if rec.get("type").and_then(|v| v.as_str()) == Some("session_meta") {
                let p = rec.get("payload");
                if let Some(c) = p
                    .and_then(|p| p.get("cwd"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    cwd = Some(c.to_string());
                }
                if let Some(id) = p.and_then(|p| p.get("id")).and_then(|v| v.as_str()) {
                    session_id = id.to_string();
                }
            }
        }
        let size_bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        Some(SessionRef {
            source: self.source_id().to_string(),
            project: normalize_project(cwd.as_deref()),
            session_id,
            path: path.to_path_buf(),
            first_ts,
            last_ts,
            size_bytes,
            cwd,
        })
    }

    fn record_to_events(
        &self,
        rec: &serde_json::Value,
        session_ref: &SessionRef,
        call_to_tool: &mut HashMap<String, String>,
        out: &mut Vec<Event>,
    ) {
        let rtype = rec.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ts = parse_ts(rec.get("timestamp"))
            .or(session_ref.first_ts)
            .unwrap_or_else(Utc::now);
        let ctx = Ctx {
            source: self.source_id().to_string(),
            session_id: session_ref.session_id.clone(),
            project: session_ref.project.clone(),
            ts,
        };

        match rtype {
            "session_meta" => {
                let p = rec.get("payload");
                let meta_cwd = p
                    .and_then(|p| p.get("cwd"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let mut e = ctx.ev(SYSTEM);
                e.session_id = p
                    .and_then(|p| p.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&session_ref.session_id)
                    .to_string();
                if let Some(c) = meta_cwd {
                    e.project = normalize_project(Some(c));
                }
                e.ts = parse_ts(p.and_then(|p| p.get("timestamp"))).unwrap_or(ts);
                e.is_meta = true;
                let mut extra = serde_json::Map::new();
                for k in ["originator", "cli_version", "model_provider", "source"] {
                    // Python filters `v is not None` — drop nulls.
                    if let Some(v) = p.and_then(|p| p.get(k)) {
                        if !v.is_null() {
                            extra.insert(k.to_string(), v.clone());
                        }
                    }
                }
                e.extra = extra;
                out.push(e);
            }
            "response_item" => {
                let p = match rec.get("payload") {
                    Some(p) => p,
                    None => return,
                };
                let pt = p.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match pt {
                    "message" => {
                        let role = p.get("role").and_then(|v| v.as_str()).unwrap_or("");
                        let text = concat_text(p.get("content"));
                        if role == "assistant" {
                            let mut e = ctx.ev(ASSISTANT_TEXT);
                            e.text = text;
                            out.push(e);
                        } else if let Some(cmd) = text.as_deref().and_then(extract_command) {
                            let mut e = ctx.ev(COMMAND);
                            e.text = Some(cmd);
                            out.push(e);
                        } else {
                            let mut e = ctx.ev(USER_PROMPT);
                            e.text = text;
                            out.push(e);
                        }
                    }
                    "reasoning" => {
                        let mut e = ctx.ev(THINKING);
                        e.text = concat_text(p.get("content"));
                        out.push(e);
                    }
                    "function_call" => {
                        let name = p
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unknown")
                            .to_string();
                        if let Some(call_id) = p.get("call_id").and_then(|v| v.as_str()) {
                            call_to_tool.insert(call_id.to_string(), name.clone());
                        }
                        // arguments may be a JSON string (needs 2nd parse) or an object.
                        let parsed: serde_json::Map<String, serde_json::Value> = match p.get("arguments") {
                            Some(serde_json::Value::String(s)) => {
                                serde_json::from_str(s).unwrap_or_default()
                            }
                            Some(serde_json::Value::Object(o)) => o.clone(),
                            _ => serde_json::Map::new(),
                        };
                        let mut e = ctx.ev(TOOL_CALL);
                        e.tool_name = Some(name);
                        e.tool_input_keys = parsed.keys().cloned().collect();
                        e.tool_input = cap(&parsed);
                        out.push(e);
                    }
                    "function_call_output" => {
                        let call_id = p.get("call_id").and_then(|v| v.as_str());
                        let mut e = ctx.ev(TOOL_RESULT);
                        e.tool_name = call_id
                            .and_then(|id| call_to_tool.get(id))
                            .filter(|n| !n.is_empty())
                            .cloned();
                        e.is_error = Some(p.get("error").and_then(|v| v.as_bool()).unwrap_or(false));
                        e.text = truncate(p.get("output"));
                        out.push(e);
                    }
                    _ => {}
                }
            }
            "event_msg" => {
                // Telemetry only — skip; content comes from response_item.
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cap_only_truncates_strings() {
        let mut raw = serde_json::Map::new();
        raw.insert("s".into(), serde_json::Value::String("x".repeat(2500)));
        // lists/objects pass through untouched (unlike the cc variant).
        raw.insert(
            "arr".into(),
            serde_json::Value::Array(vec![serde_json::Value::String("x".repeat(2500))]),
        );
        let out = cap(&raw);
        assert!(out.get("s").unwrap().as_str().unwrap().ends_with(TRUNC_MARKER));
        // arr is preserved as-is (long inner string not truncated — codex _cap only
        // walks top-level string values).
        assert!(matches!(out.get("arr"), Some(serde_json::Value::Array(_))));
    }

    #[test]
    fn arguments_string_is_reparsed() {
        // Simulate a function_call record with JSON-string arguments.
        let rec = serde_json::json!({
            "type": "response_item",
            "timestamp": "2026-07-14T11:00:00Z",
            "payload": {
                "type": "function_call",
                "name": "shell",
                "call_id": "fc1",
                "arguments": "{\"command\":\"npm test\"}"
            }
        });
        let p = rec.get("payload").unwrap();
        let parsed: serde_json::Map<String, serde_json::Value> =
            match p.get("arguments") {
                Some(serde_json::Value::String(s)) => serde_json::from_str(s).unwrap_or_default(),
                _ => serde_json::Map::new(),
            };
        assert_eq!(parsed.get("command").unwrap().as_str().unwrap(), "npm test");
    }
}
