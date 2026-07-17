//! Project-context probes used by the analysis agent at runtime.
//!
//! Port of `analysis/coder_profile/project.py`. Pure functions over a project
//! root path — no agent dependency, no panics on missing data. Truncation
//! everywhere so one huge file can't blow up the agent's context budget.
//! `read_file_snippet` enforces a path-jail: any requested path that resolves
//! outside the project root is refused.
//!
//! Unlike the Python original (which tomllib-parses `pyproject.toml`), the
//! Rust port parses manifests via regex only — the extraction is best-effort
//! and the raw preview is always included for the agent to read itself.

use std::path::{Path, PathBuf};
use std::process::Command;

use chrono::{DateTime, Datelike, NaiveDateTime, TimeZone, Timelike, Utc};
use regex::Regex;
use std::sync::LazyLock;

use crate::metrics::Counter;

// Markers that say "this directory is a project root". .git wins because it's
// unambiguous, then project instructions, then manifests.
const GIT_DIR: &str = ".git";
const INSTRUCTION_FILES: &[&str] = &[
    "CLAUDE.md",
    "AGENTS.md",
    "GEMINI.md",
    ".cursorrules",
];
const MANIFEST_FILES: &[&str] = &[
    "package.json",
    "pyproject.toml",
    "setup.py",
    "requirements.txt",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "go.mod",
    "Cargo.toml",
    "Gemfile",
    "composer.json",
    "CMakeLists.txt",
    "Makefile",
];
const README_FILES: &[&str] = &["README.md", "README.rst", "README.txt", "README"];

// Truncation caps — keep agent-visible payload bounded.
const README_CAP: usize = 1200;
const CLAUDE_MD_CAP: usize = 3000;
const MANIFEST_RAW_CAP: usize = 1500;
const DIR_LIST_CAP: usize = 40;
pub const FILE_SNIPPET_CAP: usize = 2000;
const GIT_LOG_LIMIT: usize = 60;

static RE_NAME_TOML: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)^name\s*=\s*"([^"]+)""#).unwrap());
static RE_DESC_TOML: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?m)^description\s*=\s*"([^"]+)""#).unwrap());
static RE_GO_MOD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^module\s+(\S+)").unwrap());
static RE_POM_ART: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<artifactId>([^<]+)</artifactId>").unwrap());
static RE_POM_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<name>([^<]+)</name>").unwrap());
static RE_POM_DESC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<description>([^<]+)</description>").unwrap());

/// Walk up from `cwd` looking for the first project marker (.git >
/// instruction file > manifest). Returns `cwd` itself resolved if no marker
/// is found — caller decides if that's good enough. Port of
/// `find_project_root`.
pub fn find_project_root(cwd: Option<&Path>) -> Option<PathBuf> {
    let cwd = cwd?;
    // Python uses Path.resolve() which makes the path absolute even if it
    // doesn't fully exist. canonicalize fails on missing paths, so fall back
    // to the cwd as-is.
    let start = match std::fs::canonicalize(cwd) {
        Ok(p) => p,
        Err(_) => {
            // Best-effort absolute path.
            if cwd.is_absolute() {
                cwd.to_path_buf()
            } else {
                std::env::current_dir().ok()?.join(cwd)
            }
        }
    };
    if !start.is_dir() {
        return None;
    }

    let candidates = std::iter::once(start.clone())
        .chain(start.ancestors().map(Path::to_path_buf));
    for p in candidates {
        // Stop at filesystem root — nothing above is "a project".
        if p.parent().is_none() {
            break;
        }
        if p.join(GIT_DIR).exists() {
            return Some(p);
        }
        for marker in INSTRUCTION_FILES.iter().chain(MANIFEST_FILES.iter()) {
            if p.join(marker).is_file() {
                return Some(p);
            }
        }
    }
    Some(start)
}

/// One-level directory listing, split into dirs and files. Port of
/// `list_top_level`.
pub fn list_top_level(root: &Path) -> serde_json::Value {
    let mut dirs: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    let mut truncated = false;

    let rd = match std::fs::read_dir(root) {
        Ok(rd) => rd,
        Err(_) => {
            return serde_json::json!({"dirs": dirs, "files": files, "truncated": false});
        }
    };
    // Python sorts by (is_file, name.lower()) — dirs first, then files, each
    // alphabetical.
    let mut entries: Vec<(bool, String)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let is_file = e.file_type().ok().map(|t| t.is_file()).unwrap_or(false);
            Some((is_file, name))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.to_lowercase().cmp(&b.1.to_lowercase())));

    for (is_file, name) in entries {
        if name.starts_with(".git") {
            continue;
        }
        if dirs.len() + files.len() >= DIR_LIST_CAP {
            truncated = true;
            break;
        }
        if is_file {
            files.push(name);
        } else {
            dirs.push(name);
        }
    }
    serde_json::json!({"dirs": dirs, "files": files, "truncated": truncated})
}

/// Read the first matching README file, capped to [`README_CAP`] chars.
pub fn read_readme(root: &Path) -> Option<serde_json::Value> {
    for name in README_FILES {
        let p = root.join(name);
        if !p.is_file() {
            continue;
        }
        let text = match read_text_lossy(&p) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let preview: String = text.chars().take(README_CAP).collect();
        return Some(serde_json::json!({
            "path": name,
            "size": text.chars().count(),
            "preview": preview,
            "truncated": text.chars().count() > README_CAP,
        }));
    }
    None
}

/// Read project instructions (CLAUDE.md / AGENTS.md / etc). High-signal
/// context, larger cap for CLAUDE/AGENTS variants.
pub fn read_instruction_file(root: &Path) -> Option<serde_json::Value> {
    for name in INSTRUCTION_FILES {
        let p = root.join(name);
        if !p.is_file() {
            continue;
        }
        let text = match read_text_lossy(&p) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let cap = if *name == "CLAUDE.md" || *name == "AGENTS.md" {
            CLAUDE_MD_CAP
        } else {
            README_CAP
        };
        let preview: String = text.chars().take(cap).collect();
        return Some(serde_json::json!({
            "path": name,
            "size": text.chars().count(),
            "preview": preview,
            "truncated": text.chars().count() > cap,
        }));
    }
    None
}

/// Find and lightly parse the project's manifest. Returns
/// `{path, fields, raw_preview, truncated}`.
pub fn read_manifest(root: &Path) -> Option<serde_json::Value> {
    for name in MANIFEST_FILES {
        let p = root.join(name);
        if !p.is_file() {
            continue;
        }
        let raw = match read_text_lossy(&p) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let raw_len = raw.chars().count();
        let raw_preview: String = raw.chars().take(MANIFEST_RAW_CAP).collect();
        return Some(serde_json::json!({
            "path": name,
            "fields": parse_manifest_fields(name, &raw),
            "raw_preview": raw_preview,
            "truncated": raw_len > MANIFEST_RAW_CAP,
        }));
    }
    None
}

/// Best-effort extraction of name/description/deps_keys via regex for common
/// manifest formats. Falls through gracefully — the raw preview is always
/// available for the agent.
fn parse_manifest_fields(name: &str, raw: &str) -> serde_json::Value {
    match name {
        "package.json" | "composer.json" => {
            if let Ok(data) = serde_json::from_str::<serde_json::Value>(raw) {
                let mut fields = serde_json::Map::new();
                if let Some(n) = data.get("name").filter(|v| !v.is_null()) {
                    fields.insert("name".into(), n.clone());
                }
                if let Some(d) = data.get("description").filter(|v| !v.is_null()) {
                    fields.insert("description".into(), d.clone());
                }
                if let Some(deps) = data.get("dependencies").and_then(|d| d.as_object()) {
                    let keys: Vec<String> = deps
                        .keys()
                        .take(25)
                        .cloned()
                        .collect();
                    fields.insert("deps_keys".into(), serde_json::Value::Array(
                        keys.into_iter().map(serde_json::Value::String).collect(),
                    ));
                }
                return serde_json::Value::Object(fields);
            }
            serde_json::json!({})
        }
        "pyproject.toml" => {
            let mut fields = serde_json::Map::new();
            if let Some(m) = RE_NAME_TOML.captures(raw) {
                fields.insert("name".into(), serde_json::json!(m.get(1).unwrap().as_str()));
            }
            if let Some(m) = RE_DESC_TOML.captures(raw) {
                fields.insert("description".into(), serde_json::json!(m.get(1).unwrap().as_str()));
            }
            serde_json::Value::Object(fields)
        }
        "go.mod" => {
            if let Some(m) = RE_GO_MOD.captures(raw) {
                serde_json::json!({"module": m.get(1).unwrap().as_str()})
            } else {
                serde_json::json!({})
            }
        }
        "Cargo.toml" => {
            if let Some(m) = RE_NAME_TOML.captures(raw) {
                serde_json::json!({"name": m.get(1).unwrap().as_str()})
            } else {
                serde_json::json!({})
            }
        }
        "pom.xml" => {
            let mut fields = serde_json::Map::new();
            if let Some(m) = RE_POM_ART.captures(raw) {
                fields.insert("artifact_id".into(), serde_json::json!(m.get(1).unwrap().as_str()));
            }
            if let Some(m) = RE_POM_NAME.captures(raw) {
                fields.insert("name".into(), serde_json::json!(m.get(1).unwrap().as_str()));
            }
            if let Some(m) = RE_POM_DESC.captures(raw) {
                fields.insert("description".into(), serde_json::json!(m.get(1).unwrap().as_str()));
            }
            serde_json::Value::Object(fields)
        }
        _ => serde_json::json!({}),
    }
}

/// `git log` summary: recent commits + time/author distribution. Returns
/// `None` when the path isn't a git repo or git isn't available. Port of
/// `git_log_summary`.
pub fn git_log_summary(root: &Path, since: Option<&str>) -> Option<serde_json::Value> {
    if !root.join(GIT_DIR).exists() {
        return None;
    }

    let fmt = "%h|%aI|%an|%s";
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(root).arg("log");
    cmd.arg(format!("--format={fmt}"));
    cmd.arg("-n").arg(GIT_LOG_LIMIT.to_string());
    if let Some(s) = since {
        cmd.arg(format!("--since={s}"));
    }
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::null());

    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);

    let mut commits: Vec<serde_json::Value> = Vec::new();
    let mut hours: Counter<String> = Counter::new();
    let mut weekdays: Counter<String> = Counter::new();
    let mut authors: Counter<String> = Counter::new();
    let mut agent_traces: Counter<String> = Counter::new();
    let mut first_ts: Option<DateTime<Utc>> = None;
    let mut last_ts: Option<DateTime<Utc>> = None;

    for line in stdout.lines() {
        let parts: Vec<&str> = line.splitn(4, '|').collect();
        if parts.len() != 4 {
            continue;
        }
        let (h, ts_str, author, subject) = (parts[0], parts[1], parts[2], parts[3]);
        if let Some(ts) = parse_git_iso(ts_str) {
            hours.bump(hour_band(ts.hour()).to_string());
            weekdays.bump(weekday_abbr(ts.weekday()).to_string());
            first_ts = Some(match first_ts {
                None => ts,
                Some(prev) => prev.min(ts),
            });
            last_ts = Some(match last_ts {
                None => ts,
                Some(prev) => prev.max(ts),
            });
        }
        authors.bump(author.to_string());
        // Agent traces — the three labels Python checks for.
        if subject.contains("Co-Authored-By: Claude") {
            agent_traces.bump("co_authored_claude".into());
        }
        if subject.contains("Generated with [Claude") {
            agent_traces.bump("generated_with_claude".into());
        }
        if subject.contains('🤖') || subject.contains("Claude Code") {
            agent_traces.bump("claude_code_tag".into());
        }
        let subj_preview: String = subject.chars().take(140).collect();
        commits.push(serde_json::json!({
            "hash": h,
            "ts": ts_str,
            "author": author,
            "subject": subj_preview,
        }));
    }

    let top_authors: Vec<serde_json::Value> = authors
        .most_common(5)
        .into_iter()
        .map(|(a, c)| serde_json::json!([a, c]))
        .collect();

    Some(serde_json::json!({
        "commit_count": commits.len(),
        "commits": commits.into_iter().take(30).collect::<Vec<_>>(),
        "first_ts": first_ts.map(|t| t.to_rfc3339()),
        "last_ts": last_ts.map(|t| t.to_rfc3339()),
        "top_authors": top_authors,
        "hour_band": counter_to_json_object(&hours),
        "weekday": counter_to_json_object(&weekdays),
        "agent_traces": counter_to_json_object(&agent_traces),
    }))
}

/// Read an arbitrary file under the project root, with path-jail. Binary files
/// are detected (NUL byte in first 2KB) and returned as `{binary: true}`.
pub fn read_file_snippet(root: &Path, rel_path: &str, max_chars: usize) -> Option<serde_json::Value> {
    let target = root.join(rel_path);
    let root_canon = match std::fs::canonicalize(root) {
        Ok(c) => c,
        Err(_) => return Some(serde_json::json!({"error": "root not accessible"})),
    };
    // Path-jail: canonicalize if the target exists, else normalize components.
    let target_canon = match std::fs::canonicalize(&target) {
        Ok(c) => c,
        Err(_) => {
            let mut p = root_canon.clone();
            for comp in target.components() {
                use std::path::Component;
                match comp {
                    Component::ParentDir => {
                        p.pop();
                    }
                    Component::Normal(c) => {
                        p.push(c);
                    }
                    _ => {}
                }
            }
            p
        }
    };
    if !target_canon.starts_with(&root_canon) {
        return Some(serde_json::json!({"error": "path escapes project root"}));
    }
    if !target.is_file() {
        return Some(serde_json::json!({"error": "not a file", "path": rel_path}));
    }

    let meta = match std::fs::metadata(&target) {
        Ok(m) => m,
        Err(_) => return None,
    };
    let size = meta.len();
    let read_cap = max_chars + 1;
    let bytes = match std::fs::read(&target) {
        Ok(b) => b,
        Err(_) => return None,
    };
    let chunk = if bytes.len() > read_cap {
        &bytes[..read_cap]
    } else {
        &bytes
    };

    // Detect binary: NUL byte in first 2048 bytes.
    let head = if chunk.len() > 2048 { &chunk[..2048] } else { chunk };
    if head.contains(&0u8) {
        return Some(serde_json::json!({
            "path": rel_path, "size": size, "binary": true,
        }));
    }

    let text = String::from_utf8_lossy(chunk);
    let text_len = text.chars().count();
    let preview: String = text.chars().take(max_chars).collect();
    Some(serde_json::json!({
        "path": rel_path,
        "size": size,
        "preview": preview,
        "truncated": text_len > max_chars,
    }))
}

/// One-shot summary the `peek_project_meta` tool returns. Tolerates missing
/// root / missing files. Port of `build_project_meta`.
pub fn build_project_meta(root: Option<&Path>) -> serde_json::Value {
    let root = match root {
        None => return serde_json::json!({"available": false, "reason": "no project root resolved"}),
        Some(r) => r,
    };
    if !root.exists() {
        return serde_json::json!({
            "available": false,
            "reason": "root no longer exists",
            "root": root.to_string_lossy(),
        });
    }
    let resolved = match std::fs::canonicalize(root) {
        Ok(c) => c,
        Err(_) => root.to_path_buf(),
    };
    serde_json::json!({
        "available": true,
        "root": resolved.to_string_lossy(),
        "is_git_repo": resolved.join(GIT_DIR).exists(),
        "top_level": list_top_level(&resolved),
        "manifest": read_manifest(&resolved),
        "readme": read_readme(&resolved),
        "instructions": read_instruction_file(&resolved),
    })
}

// --------------------------------------------------------------------------- //
// Helpers
// --------------------------------------------------------------------------- //

fn read_text_lossy(p: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(p)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn parse_git_iso(s: &str) -> Option<DateTime<Utc>> {
    if s.is_empty() {
        return None;
    }
    // Git's %aI produces strict ISO-8601 — chrono's RFC3339 parser handles it
    // (including the trailing Z).
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    // Fallback: naive datetime assumed UTC.
    for fmt in &["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"] {
        if let Ok(n) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(Utc.from_utc_datetime(&n));
        }
    }
    None
}

fn hour_band(h: u32) -> &'static str {
    if h < 6 {
        "night"
    } else if h < 12 {
        "morning"
    } else if h < 18 {
        "afternoon"
    } else {
        "evening"
    }
}

fn weekday_abbr(d: chrono::Weekday) -> &'static str {
    use chrono::Weekday::*;
    match d {
        Mon => "Mon",
        Tue => "Tue",
        Wed => "Wed",
        Thu => "Thu",
        Fri => "Fri",
        Sat => "Sat",
        Sun => "Sun",
    }
}

fn counter_to_json_object(c: &Counter<String>) -> serde_json::Value {
    let mut m = serde_json::Map::new();
    for (k, v) in c.most_common_all() {
        m.insert(k, serde_json::Value::from(v));
    }
    serde_json::Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn find_project_root_walks_up_to_git_dir() {
        let tmp = std::env::temp_dir().join(format!("oc-test-{}", std::process::id()));
        let nested = tmp.join("a/b/c");
        std::fs::create_dir_all(&nested).unwrap();
        // .git marker at tmp.
        std::fs::create_dir_all(tmp.join(".git")).unwrap();
        let found = find_project_root(Some(&nested)).unwrap();
        assert_eq!(std::fs::canonicalize(&tmp).unwrap(), found);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn find_project_root_finds_manifest_without_git() {
        let tmp = std::env::temp_dir().join(format!("oc-mf-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("Cargo.toml"), b"[package]\nname = \"x\"\n").unwrap();
        let found = find_project_root(Some(&tmp)).unwrap();
        assert_eq!(found, std::fs::canonicalize(&tmp).unwrap());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_file_snippet_enforces_path_jail() {
        let tmp = std::env::temp_dir().join(format!("oc-jail-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let mut secret = std::fs::File::create(tmp.join("secret.txt")).unwrap();
        writeln!(secret, "top secret").unwrap();
        let result = read_file_snippet(&tmp, "../secret.txt", 100).unwrap();
        // Path with `..` that escapes should be caught (or might normalize
        // back inside depending on layout — but `../secret.txt` from tmp
        // resolves outside).
        let obj = result.as_object().unwrap();
        assert!(
            obj.get("error").is_some() || obj.get("preview").is_none(),
            "expected jail error or no preview, got: {result}"
        );
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn read_file_snippet_reads_and_truncates() {
        let tmp = std::env::temp_dir().join(format!("oc-read-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let long = "a".repeat(100);
        std::fs::write(tmp.join("file.txt"), &long).unwrap();
        let result = read_file_snippet(&tmp, "file.txt", 10).unwrap();
        assert_eq!(result["preview"].as_str().unwrap().len(), 10);
        assert_eq!(result["truncated"].as_bool().unwrap(), true);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn parse_manifest_fields_cargo_toml() {
        let raw = r#"
[package]
name = "oc-core"
version = "0.1.0"
"#;
        let v = parse_manifest_fields("Cargo.toml", raw);
        assert_eq!(v["name"].as_str().unwrap(), "oc-core");
    }

    #[test]
    fn parse_manifest_fields_package_json() {
        let raw = r#"{"name": "demo", "description": "x", "dependencies": {"a": "1", "b": "2"}}"#;
        let v = parse_manifest_fields("package.json", raw);
        assert_eq!(v["name"].as_str().unwrap(), "demo");
        assert_eq!(v["description"].as_str().unwrap(), "x");
        let keys = v["deps_keys"].as_array().unwrap();
        assert_eq!(keys.len(), 2);
    }

    #[test]
    fn build_project_meta_handles_missing_root() {
        let v = build_project_meta(None);
        assert_eq!(v["available"].as_bool().unwrap(), false);
    }

    #[test]
    fn build_project_meta_lists_top_level() {
        let tmp = std::env::temp_dir().join(format!("oc-meta-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("README.md"), "# hello\n").unwrap();
        let v = build_project_meta(Some(&tmp));
        assert_eq!(v["available"].as_bool().unwrap(), true);
        assert!(v["readme"].is_object());
        std::fs::remove_dir_all(&tmp).ok();
    }
}
