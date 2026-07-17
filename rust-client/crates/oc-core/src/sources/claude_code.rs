//! Claude Code adapter: `~/.claude/projects/*/<session-id>.jsonl`.
//!
//! Port of `sources/claude_code.py`. Watch the polymorphic `message.content`
//! (string vs array of blocks), `<command-name>` + `/word` command extraction,
//! and the `tool_use_id` → tool-name forward reference map.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use regex::Regex;

use super::base::{
    iter_jsonl, normalize_project, parse_ts, Event, SessionRef, TranscriptSource, ASSISTANT_TEXT,
    COMMAND, SYSTEM, THINKING, TOOL_CALL, TOOL_RESULT, USER_PROMPT,
};

// NOTE: the closing tag is literally `</command>` (not `</command-name>`).
// This matches the Python regex verbatim, including the apparent typo — golden
// tests depend on it, do not "fix".
static COMMAND_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<command-name>([^<]+)</command>").unwrap());

// Cap each tool-input value so one huge Edit/Bash doesn't blow up memory.
// Local-only; the model never sees these values.
const VALUE_CAP: usize = 2000;
const TRUNC_MARKER: &str = "\u{2026}<truncated>";

/// Cap each tool-input value: over-long strings and arrays/objects get
/// truncated with a marker. Port of `_cap_input` in `claude_code.py`.
fn cap_input(raw: &serde_json::Map<String, serde_json::Value>) -> serde_json::Map<String, serde_json::Value> {
    let mut out = serde_json::Map::new();
    for (k, v) in raw {
        out.insert(k.clone(), cap_one(v));
    }
    out
}

fn cap_one(v: &serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::String(s) => {
            if s.chars().count() > VALUE_CAP {
                let head: String = s.chars().take(VALUE_CAP).collect();
                serde_json::Value::String(format!("{head}{TRUNC_MARKER}"))
            } else {
                v.clone()
            }
        }
        serde_json::Value::Array(_) | serde_json::Value::Object(_) => {
            // list/dict → json.dumps; truncate if long, else keep the original.
            let s = serde_json::to_string(v).unwrap_or_default();
            if s.chars().count() > VALUE_CAP {
                let head: String = s.chars().take(VALUE_CAP).collect();
                serde_json::Value::String(format!("{head}{TRUNC_MARKER}"))
            } else {
                v.clone()
            }
        }
        _ => v.clone(),
    }
}

/// Pull a slash-command name out of a user string, if any. Port of
/// `_extract_command`: tries `<command-name>X</command>` first, then a leading
/// `/word`.
fn extract_command(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    if let Some(c) = COMMAND_RE.captures(text) {
        return c.get(1).map(|m| m.as_str().trim().to_string());
    }
    // _SLASH_RE: ^\s*(/\w[\w-]*)  — leading / then word char then [word-]*
    let trimmed = text.trim_start();
    let mut chars = trimmed.chars();
    let first = chars.next()?;
    if first != '/' {
        return None;
    }
    let second = chars.next()?;
    if !(second.is_alphanumeric() || second == '_') {
        return None;
    }
    let mut cmd = String::new();
    cmd.push(first);
    cmd.push(second);
    for c in chars {
        if c.is_alphanumeric() || c == '_' || c == '-' {
            cmd.push(c);
        } else {
            break;
        }
    }
    Some(cmd)
}

/// Keep only a short prefix of a tool result for local diagnostics. Port of
/// `_truncate_result`; cap is 500 chars. Never sent to the model by default.
fn truncate_result(content: Option<&serde_json::Value>) -> Option<String> {
    let content = content?;
    let s: String = match content {
        serde_json::Value::Null => return None,
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(arr) => {
            // cc tool results can be a list of {type:text, text} blocks.
            let parts: Vec<String> = arr.iter().filter_map(|b| match b {
                serde_json::Value::Object(_) => b.get("text").and_then(|t| t.as_str()).map(String::from),
                _ => None,
            }).collect();
            parts.join("\n")
        }
        other => other.to_string(),
    };
    Some(s.chars().take(500).collect())
}

/// Per-record common fields, captured once and stamped onto every derived event.
struct Ctx {
    source: String,
    session_id: String,
    project: String,
    ts: DateTime<Utc>,
    is_meta: bool,
    is_sidechain: bool,
    extra: serde_json::Map<String, serde_json::Value>,
}

impl Ctx {
    /// Build an event with this record's common fields; per-event fields default
    /// empty and the caller overrides the ones it needs. Mirrors Python's `mk`.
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
            is_meta: self.is_meta,
            is_sidechain: self.is_sidechain,
            extra: self.extra.clone(),
        }
    }
}

pub struct ClaudeCodeSource {
    default_root: PathBuf,
}

impl ClaudeCodeSource {
    pub fn new(default_root: PathBuf) -> Self {
        Self { default_root }
    }
}

impl Default for ClaudeCodeSource {
    fn default() -> Self {
        let root = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default()
            .join(".claude")
            .join("projects");
        Self::new(root)
    }
}

impl TranscriptSource for ClaudeCodeSource {
    fn source_id(&self) -> &str {
        "claude_code"
    }

    fn default_root(&self) -> &Path {
        &self.default_root
    }

    fn discover(&self, root: &Path, since: Option<DateTime<Utc>>) -> Vec<SessionRef> {
        let mut refs = Vec::new();
        if !root.is_dir() {
            return refs;
        }
        let mut subdirs: Vec<PathBuf> = match root.read_dir() {
            Ok(rd) => rd
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.is_dir())
                .collect(),
            Err(_) => return refs,
        };
        subdirs.sort();
        for subdir in subdirs {
            let mut files: Vec<PathBuf> = match subdir.read_dir() {
                Ok(rd) => rd
                    .filter_map(|e| e.ok().map(|e| e.path()))
                    .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl"))
                    .collect(),
                Err(_) => continue,
            };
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
        }
        refs
    }

    fn load_session(&self, session_ref: &SessionRef) -> Vec<Event> {
        // tool_use_id → tool_name, so tool_results inherit the caller's tool.
        let mut tool_names: HashMap<String, String> = HashMap::new();
        let mut out = Vec::new();
        for rec in iter_jsonl(&session_ref.path) {
            self.record_to_events(&rec, session_ref, &mut tool_names, &mut out);
        }
        out
    }
}

impl ClaudeCodeSource {
    /// Lightweight scan: capture cwd-derived project + ts range + size.
    /// Port of `_inspect` in `claude_code.py`.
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
            if cwd.is_none() {
                if let Some(c) = rec
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    cwd = Some(c.to_string());
                }
            }
            if let Some(sid) = rec.get("sessionId").and_then(|v| v.as_str()) {
                session_id = sid.to_string();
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
        tool_names: &mut HashMap<String, String>,
        out: &mut Vec<Event>,
    ) {
        let rtype = rec.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ts = parse_ts(rec.get("timestamp"))
            .or(session_ref.first_ts)
            .unwrap_or_else(Utc::now);
        let session_id = rec
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or(&session_ref.session_id)
            .to_string();
        let rec_cwd = rec
            .get("cwd")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        let project = match rec_cwd {
            Some(c) => normalize_project(Some(c)),
            None => session_ref.project.clone(),
        };
        let is_meta = rec.get("isMeta").and_then(|v| v.as_bool()).unwrap_or(false);
        let is_sidechain = rec.get("isSidechain").and_then(|v| v.as_bool()).unwrap_or(false);
        let mut extra = serde_json::Map::new();
        for k in ["version", "gitBranch", "userType"] {
            // Python: include if key is present (even if null) — `if k in rec`.
            if let Some(v) = rec.get(k) {
                extra.insert(k.to_string(), v.clone());
            }
        }
        let ctx = Ctx {
            source: self.source_id().to_string(),
            session_id,
            project,
            ts,
            is_meta,
            is_sidechain,
            extra,
        };

        match rtype {
            "assistant" => {
                let content = rec.get("message").and_then(|m| m.get("content"));
                if let Some(serde_json::Value::Array(blocks)) = content {
                    for block in blocks {
                        let Some(bt) = block.get("type").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        match bt {
                            "text" => {
                                let mut e = ctx.ev(ASSISTANT_TEXT);
                                e.text = block.get("text").and_then(|v| v.as_str()).map(String::from);
                                out.push(e);
                            }
                            "thinking" => {
                                let mut e = ctx.ev(THINKING);
                                e.text = block.get("thinking").and_then(|v| v.as_str()).map(String::from);
                                out.push(e);
                            }
                            "tool_use" => {
                                let name = block
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("unknown")
                                    .to_string();
                                if let Some(tid) = block.get("id").and_then(|v| v.as_str()) {
                                    tool_names.insert(tid.to_string(), name.clone());
                                }
                                let raw_input = block
                                    .get("input")
                                    .and_then(|v| v.as_object())
                                    .cloned()
                                    .unwrap_or_default();
                                let mut e = ctx.ev(TOOL_CALL);
                                e.tool_name = Some(name);
                                e.tool_input_keys = raw_input.keys().cloned().collect();
                                e.tool_input = cap_input(&raw_input);
                                out.push(e);
                            }
                            _ => {}
                        }
                    }
                }
            }
            "user" => {
                let content = rec.get("message").and_then(|m| m.get("content"));
                match content {
                    Some(serde_json::Value::Array(blocks)) => {
                        for block in blocks {
                            if block.get("type").and_then(|v| v.as_str()) != Some("tool_result") {
                                continue;
                            }
                            let tid = block.get("tool_use_id").and_then(|v| v.as_str());
                            let mut e = ctx.ev(TOOL_RESULT);
                            // Python: tool_names.get(tid, "") or None — missing or "" → None.
                            e.tool_name = tid
                                .and_then(|id| tool_names.get(id))
                                .filter(|n| !n.is_empty())
                                .cloned();
                            e.is_error =
                                Some(block.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false));
                            e.text = truncate_result(block.get("content"));
                            out.push(e);
                        }
                    }
                    Some(serde_json::Value::String(s)) => {
                        if let Some(cmd) = extract_command(s) {
                            let mut e = ctx.ev(COMMAND);
                            e.text = Some(cmd);
                            out.push(e);
                        } else if is_meta {
                            let mut e = ctx.ev(SYSTEM);
                            e.is_meta = true;
                            out.push(e);
                        } else {
                            let mut e = ctx.ev(USER_PROMPT);
                            e.text = Some(s.clone());
                            out.push(e);
                        }
                    }
                    _ => {}
                }
            }
            "system" => {
                let sub = rec.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
                let content_str = rec.get("content").and_then(|v| v.as_str());
                if sub == "local_command" || sub == "slash_command" {
                    match content_str.and_then(extract_command) {
                        Some(c) => {
                            let mut e = ctx.ev(COMMAND);
                            e.text = Some(c);
                            out.push(e);
                        }
                        None => {
                            let mut e = ctx.ev(SYSTEM);
                            e.text = content_str.map(String::from);
                            out.push(e);
                        }
                    }
                } else {
                    let mut e = ctx.ev(SYSTEM);
                    e.text = content_str.map(String::from);
                    out.push(e);
                }
            }
            "attachment" => {
                // Injected context (skill listings, env, ...) — meta, no body leak.
                let mut e = ctx.ev(SYSTEM);
                e.is_meta = true;
                out.push(e);
            }
            _ => {
                // file-history-snapshot and anything else: ignore.
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_command_command_name_tag() {
        // Closing tag is `</command>`, matching the Python regex verbatim.
        assert_eq!(
            extract_command("foo <command-name>clear</command> bar"),
            Some("clear".to_string())
        );
    }

    #[test]
    fn extract_command_leading_slash() {
        assert_eq!(extract_command("/compact all"), Some("/compact".to_string()));
        assert_eq!(extract_command("  /clear"), Some("/clear".to_string()));
        // needs a word char right after /
        assert_eq!(extract_command("/"), None);
        assert_eq!(extract_command("plain text"), None);
    }

    #[test]
    fn cap_input_truncates_long_string() {
        let mut raw = serde_json::Map::new();
        raw.insert("s".into(), serde_json::Value::String("x".repeat(2500)));
        let out = cap_input(&raw);
        let capped = out.get("s").unwrap().as_str().unwrap();
        assert!(capped.ends_with(TRUNC_MARKER));
        // VALUE_CAP chars + marker.
        assert_eq!(capped.chars().count(), VALUE_CAP + TRUNC_MARKER.chars().count());
    }

    #[test]
    fn cap_input_short_string_untouched() {
        let mut raw = serde_json::Map::new();
        raw.insert("s".into(), serde_json::Value::String("short".into()));
        let out = cap_input(&raw);
        assert_eq!(out.get("s").unwrap().as_str().unwrap(), "short");
    }

    #[test]
    fn truncate_result_caps_500() {
        let long = serde_json::Value::String("y".repeat(600));
        assert_eq!(truncate_result(Some(&long)).unwrap().chars().count(), 500);
    }
}
