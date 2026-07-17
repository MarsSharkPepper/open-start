//! Session / project / global statistics + proficiency signals.
//!
//! Port of `analysis/coder_profile/metrics.py`. Reproduces `_MUTATION_TOOLS` /
//! `_VERIFY_TOOLS` and the 6-event verification window. Python quirks carried
//! verbatim — do NOT "fix":
//! - project-level `retry_signals` is always 0 (the `retry` local is initialized
//!   then never incremented; `metrics.py:418,499`),
//! - project-level `size_bytes` is always 0 (`size += 0` literally; `metrics.py:417,448`),
//! - `Counter::most_common` ties resolve in first-seen insertion order (CPython
//!   dict is ordered since 3.7 and `sorted(..., reverse=True)` is stable), so
//!   Rust must sort stably by count desc then insertion-index asc.

use std::borrow::Borrow;
use std::collections::{BTreeSet, HashMap};
use std::hash::Hash;
use std::sync::LazyLock;

use chrono::{DateTime, Datelike, Timelike, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::sources::base::{
    ASSISTANT_TEXT, COMMAND, THINKING, TOOL_CALL, TOOL_RESULT, USER_PROMPT, Event,
};

// --------------------------------------------------------------------------- //
// Heuristic regexes — port of metrics.py:37-70
// --------------------------------------------------------------------------- //

static CJK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\u4e00-\u9fff]").unwrap());
static LATIN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Za-z]").unwrap());
static PATH_OR_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\w./-]+\.\w{1,5}\b|\b(?:src|lib|app|test)/\w").unwrap());
static BACKTICK_OR_SYM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`[^`]+`|\b[a-z_][a-z0-9_]*\([^)]*\)").unwrap());
static Q_WORDS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:怎么|如何|为什么|为啥|什么是|区别|吗|？|\?)|\b(?:how|why|what|when|where|which|difference between)\b",
    )
    .unwrap()
});
static CMD_WORDS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:帮我|实现|添加|修改|修复|重构|写一个|写个|做个|新建|删除|配置)|\b(?:implement|add|create|fix|refactor|write|build|make|update|delete|set up)\b",
    )
    .unwrap()
});
static TEST_CMD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:test|pytest|jest|vitest|mvn\s|gradle|cargo\s|npm\s+(?:test|run)|pnpm\s+(?:test|run)|yarn\s+test|go\s+test|ruby\s|-m\s+unittest|check|lint|build)\b",
    )
    .unwrap()
});
static LANG_CMD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(python3|python|node|npm|pnpm|yarn|mvn|gradle|cargo|rustc|gcc|g\+\+|javac|ruby|php|dotnet|make|cmake|go)\b",
    )
    .unwrap()
});
// Used on already-lowercased text, so no (?i).
static TOPIC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([a-z_][a-z0-9_]{2,20}(?:error|exception|not found|undefined|failed))").unwrap()
});
static TOPIC_FALLBACK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[a-z_][a-z0-9_]{3,}").unwrap());
static EXT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.([a-z0-9]{1,5})\b").unwrap());

const MUTATION_TOOLS: &[&str] = &["Edit", "Write", "MultiEdit", "NotebookEdit", "Update"];
const VERIFY_TOOLS: &[&str] = &["Read", "Grep", "Glob"];

fn is_mutation(name: &str) -> bool {
    MUTATION_TOOLS.contains(&name)
}
fn is_verify(name: &str) -> bool {
    VERIFY_TOOLS.contains(&name)
}

static CMD_TO_LANG: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
    let mut m = HashMap::new();
    m.insert("python3", "python");
    m.insert("python", "python");
    m.insert("node", "javascript");
    m.insert("npm", "javascript");
    m.insert("pnpm", "javascript");
    m.insert("yarn", "javascript");
    m.insert("mvn", "java");
    m.insert("gradle", "java");
    m.insert("javac", "java");
    m.insert("cargo", "rust");
    m.insert("rustc", "rust");
    m.insert("gcc", "c");
    m.insert("g++", "cpp");
    m.insert("go", "go");
    m.insert("ruby", "ruby");
    m.insert("php", "php");
    m.insert("dotnet", "csharp");
    m.insert("make", "make");
    m.insert("cmake", "cmake");
    m
});

static KNOWN_LANGS: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
    let mut m = HashMap::new();
    m.insert(".py", "python");
    m.insert(".js", "javascript");
    m.insert(".jsx", "javascript");
    m.insert(".ts", "typescript");
    m.insert(".tsx", "typescript");
    m.insert(".java", "java");
    m.insert(".kt", "kotlin");
    m.insert(".go", "go");
    m.insert(".rs", "rust");
    m.insert(".rb", "ruby");
    m.insert(".php", "php");
    m.insert(".c", "c");
    m.insert(".h", "c");
    m.insert(".cpp", "cpp");
    m.insert(".cc", "cpp");
    m.insert(".cs", "csharp");
    m.insert(".scala", "scala");
    m.insert(".swift", "swift");
    m.insert(".m", "objc");
    m.insert(".sh", "shell");
    m.insert(".sql", "sql");
    m.insert(".html", "html");
    m.insert(".css", "css");
    m.insert(".vue", "vue");
    m.insert(".svelte", "svelte");
    m
});

// --------------------------------------------------------------------------- //
// Counter — insertion-ordered, matching CPython collections.Counter
// --------------------------------------------------------------------------- //

/// Insertion-ordered counter. Mirrors CPython `collections.Counter`: iteration
/// is in first-seen order, and `most_common` ties resolve in first-seen order
/// (Python dict is ordered since 3.7; `sorted(..., reverse=True)` is stable so
/// equal counts retain their original positions).
#[derive(Clone, Debug, Default)]
pub struct Counter<K: Hash + Eq + Clone> {
    counts: HashMap<K, usize>,
    order: Vec<K>,
}

impl<K: Hash + Eq + Clone> Counter<K> {
    pub fn new() -> Self {
        Self {
            counts: HashMap::new(),
            order: Vec::new(),
        }
    }

    /// Increment `k` by 1. The first sighting records its position in `order`.
    pub fn bump(&mut self, k: K) {
        self.bump_by(k, 1);
    }

    /// Increment `k` by `n`. New keys append to `order`; existing keys keep
    /// their original position.
    pub fn bump_by(&mut self, k: K, n: usize) {
        if !self.counts.contains_key(&k) {
            self.order.push(k.clone());
        }
        *self.counts.entry(k).or_insert(0) += n;
    }

    /// Lookup with any borrowed key form (e.g. `&str` for `Counter<String>`).
    pub fn get<Q>(&self, k: &Q) -> usize
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        *self.counts.get(k).unwrap_or(&0)
    }

    /// Merge another counter's counts into this one. New keys are appended in
    /// `other`'s insertion order (matches `Counter.update`).
    pub fn merge(&mut self, other: &Counter<K>) {
        for k in &other.order {
            let n = other.counts[k];
            self.bump_by(k.clone(), n);
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&K, usize)> {
        self.order.iter().map(move |k| (k, self.counts[k]))
    }

    pub fn values(&self) -> impl Iterator<Item = usize> + '_ {
        self.order.iter().map(move |k| self.counts[k])
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    /// Top-n sorted by count desc, ties broken by first-seen order asc.
    pub fn most_common(&self, n: usize) -> Vec<(K, usize)> {
        let mut items: Vec<(K, usize, usize)> = self
            .order
            .iter()
            .enumerate()
            .map(|(i, k)| (k.clone(), self.counts[k], i))
            .collect();
        items.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
        items.into_iter().take(n).map(|(k, c, _)| (k, c)).collect()
    }

    pub fn most_common_all(&self) -> Vec<(K, usize)> {
        self.most_common(usize::MAX)
    }
}

// --------------------------------------------------------------------------- //
// Result containers
// --------------------------------------------------------------------------- //

/// One user prompt distilled to its classification signals. `sample` is
/// local-only — peek tools gate exposure to the model.
#[derive(Clone, Debug)]
pub struct PromptSummary {
    pub length: usize,
    pub lang: String, // "zh" | "en" | "mixed"
    pub is_question: bool,
    /// Imperative phrasing ("帮我/fix"), not a slash command.
    pub is_command: bool,
    pub is_high_level: bool,
    pub sample: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ErrorCluster {
    pub tool: String,
    pub topic: String,
    pub count: usize,
    pub sample: String,
}

#[derive(Clone, Debug)]
pub struct SessionStats {
    pub source: String,
    pub project: String,
    pub session_id: String,
    pub first_ts: Option<DateTime<Utc>>,
    pub last_ts: Option<DateTime<Utc>>,
    pub duration_seconds: f64,
    pub turns: usize,
    pub tool_calls: Counter<String>,
    pub tool_results_total: usize,
    pub tool_errors: usize,
    pub assistant_text_chars: usize,
    pub thinking_chars: usize,
    pub commands: Counter<String>,
    pub sidechain_turns: usize,
    pub prompts: Vec<PromptSummary>,
    /// (tool, topic) → count, insertion-ordered.
    pub error_clusters: Counter<(String, String)>,
    /// (tool, topic) → first-seen truncated sample.
    pub error_samples: HashMap<(String, String), String>,
    pub verification_score: Option<f64>,
    pub avg_latency_seconds: Option<f64>,
    pub languages: BTreeSet<String>,
}

impl SessionStats {
    /// Errors measured over tool_results.
    pub fn tool_error_rate(&self) -> f64 {
        if self.tool_results_total > 0 {
            self.tool_errors as f64 / self.tool_results_total as f64
        } else {
            0.0
        }
    }
}

#[derive(Clone, Debug)]
pub struct ProficiencySignals {
    pub verification_score: Option<f64>,
    pub question_ratio: f64,
    pub command_ratio: f64,
    pub error_rate: f64,
    pub top_error_clusters: Vec<ErrorCluster>,
    pub stack_breadth: usize,
    pub languages: Vec<String>,
    pub high_level_ratio: f64,
    pub avg_prompt_len: f64,
    pub mutation_to_exploration_ratio: f64,
}

#[derive(Clone, Debug)]
pub struct ProjectStats {
    pub source: String,
    pub project: String,
    pub sessions: usize,
    pub total_turns: usize,
    pub total_tool_calls: usize,
    pub total_tool_errors: usize,
    pub tool_distribution: Counter<String>,
    pub working_style: Vec<String>,
    pub avg_session_turns: f64,
    pub avg_session_duration_seconds: f64,
    pub commands: Counter<String>,
    pub clear_count: usize,
    pub compact_count: usize,
    pub subagent_sessions: usize,
    pub cadence: Cadence,
    pub language_majority: String,
    pub prompt_lengths: Vec<usize>,
    /// Always 0 — Python initializes `retry` and never increments it.
    pub retry_signals: usize,
    pub proficiency: ProficiencySignals,
    pub first_ts: Option<DateTime<Utc>>,
    pub last_ts: Option<DateTime<Utc>>,
    /// Always 0 — Python does `size += 0` literally.
    pub size_bytes: usize,
}

impl ProjectStats {
    /// Python approximates with tool_calls as denominator.
    pub fn tool_error_rate(&self) -> f64 {
        if self.total_tool_calls > 0 {
            self.total_tool_errors as f64 / self.total_tool_calls as f64
        } else {
            0.0
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Cadence {
    pub weekday: Counter<String>,
    pub hour_band: Counter<String>,
}

#[derive(Clone, Debug)]
pub struct GlobalStats {
    pub sources: Vec<String>,
    pub projects: usize,
    pub sessions: usize,
    pub total_turns: usize,
    pub total_tool_calls: usize,
    pub tool_distribution: Counter<String>,
    /// Each entry: {tool, topic, count} — no sample at global level.
    pub project_ranking: Vec<ProjectRankEntry>,
    pub per_source: HashMap<String, PerSourceBucket>,
    pub common_error_clusters: Vec<ErrorCluster>,
    pub first_ts: Option<DateTime<Utc>>,
    pub last_ts: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProjectRankEntry {
    pub source: String,
    pub project: String,
    pub sessions: usize,
    pub turns: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PerSourceBucket {
    pub sessions: usize,
    pub turns: usize,
    pub tool_calls: usize,
}

// --------------------------------------------------------------------------- //
// Per-session helpers — port of metrics.py:191-243
// --------------------------------------------------------------------------- //

fn lang_of(text: &str) -> String {
    if text.is_empty() {
        return "en".to_string();
    }
    let cjk = CJK_RE.find_iter(text).count();
    let lat = LATIN_RE.find_iter(text).count();
    if cjk > 0 && lat > 0 {
        if cjk > lat {
            "zh"
        } else if (cjk as f64) > (lat as f64) * 0.4 {
            "mixed"
        } else {
            "en"
        }
    } else if cjk > 0 {
        "zh"
    } else {
        "en"
    }
    .to_string()
}

fn is_question(text: &str) -> bool {
    Q_WORDS_RE.is_match(text)
}

fn is_high_level(text: &str) -> bool {
    if text.chars().count() < 15 {
        return false;
    }
    let has_specific = PATH_OR_FILE_RE.is_match(text) || BACKTICK_OR_SYM_RE.is_match(text);
    !has_specific
}

fn topic_of(text: &str) -> String {
    let t = text.to_lowercase();
    if let Some(cap) = TOPIC_RE.captures(&t) {
        return cap.get(1).unwrap().as_str().to_string();
    }
    for kw in [
        "error",
        "exception",
        "failed",
        "not found",
        "undefined",
        "timeout",
        "denied",
        "refused",
        "syntaxerror",
        "importerror",
    ] {
        if t.contains(kw) {
            return kw.to_string();
        }
    }
    if let Some(m) = TOPIC_FALLBACK_RE.find(&t) {
        return m.as_str().to_string();
    }
    "other".to_string()
}

/// Languages touched by one tool call — from file-path extensions or shell
/// commands. Port of `_langs_from_tool`.
fn langs_from_tool(name: &str, inp: &serde_json::Map<String, serde_json::Value>) -> BTreeSet<String> {
    let mut langs = BTreeSet::new();
    // Python: `name in _VERIFY_TOOLS or name in _MUTATION_TOOLS or name in {"Glob"}`.
    // Glob is already in _VERIFY_TOOLS so the `{"Glob"}` is redundant — kept
    // faithful here.
    if is_verify(name) || is_mutation(name) || name == "Glob" {
        for key in ["file_path", "path", "pattern", "glob", "notebook_path"] {
            if let Some(serde_json::Value::String(v)) = inp.get(key) {
                for cap in EXT_RE.captures_iter(v) {
                    let ext = cap.get(1).unwrap().as_str().to_lowercase();
                    let lookup = format!(".{ext}");
                    if let Some(&lang) = KNOWN_LANGS.get(lookup.as_str()) {
                        langs.insert(lang.to_string());
                    }
                }
            }
        }
    }
    if name == "Bash" {
        let cmd = inp.get("command").and_then(|v| v.as_str()).unwrap_or("");
        // Python: `_CMD_TO_LANG.get(m.group(1), m.group(1))` — unknown commands
        // fall through to the raw match string itself.
        for cap in LANG_CMD_RE.captures_iter(cmd) {
            let matched = cap.get(1).unwrap().as_str();
            let lang = CMD_TO_LANG.get(matched).copied().unwrap_or(matched);
            langs.insert(lang.to_string());
        }
    }
    langs
}

// --------------------------------------------------------------------------- //
// Per-session computation — port of metrics.py:246-331
// --------------------------------------------------------------------------- //

pub fn compute_session_stats(events: &[Event]) -> SessionStats {
    let mut tool_calls: Counter<String> = Counter::new();
    let mut commands: Counter<String> = Counter::new();
    let mut error_clusters: Counter<(String, String)> = Counter::new();
    let mut error_samples: HashMap<(String, String), String> = HashMap::new();
    let mut prompts: Vec<PromptSummary> = Vec::new();
    let mut assistant_chars = 0usize;
    let mut thinking_chars = 0usize;
    let mut tool_results_total = 0usize;
    let mut tool_errors = 0usize;
    let mut turns = 0usize;
    let mut sidechain = 0usize;
    let mut languages: BTreeSet<String> = BTreeSet::new();
    let mut first_ts: Option<DateTime<Utc>> = None;
    let mut last_ts: Option<DateTime<Utc>> = None;
    let mut retry = 0usize;

    for e in events {
        // `if e.ts:` — datetime is always truthy in Python, so this is `is not None`.
        // In Rust ts is required (DateTime<Utc>), so always treat as present.
        if first_ts.is_none() {
            first_ts = Some(e.ts);
        }
        last_ts = Some(e.ts);

        if e.is_sidechain
            && matches!(e.kind.as_str(), TOOL_CALL | USER_PROMPT | ASSISTANT_TEXT)
        {
            sidechain += 1;
        }
        // `e.extra.get("retryAttempt") is not None` — missing and JSON null
        // both fail this check.
        if let Some(v) = e.extra.get("retryAttempt") {
            if !v.is_null() {
                retry += 1;
            }
        }

        match e.kind.as_str() {
            USER_PROMPT => {
                turns += 1;
                let text = e.text.as_deref().unwrap_or("");
                prompts.push(PromptSummary {
                    length: text.chars().count(),
                    lang: lang_of(text),
                    is_question: is_question(text),
                    is_command: CMD_WORDS_RE.is_match(text),
                    is_high_level: is_high_level(text),
                    sample: text.chars().take(120).collect::<String>().replace('\n', " "),
                });
            }
            ASSISTANT_TEXT => {
                assistant_chars += e.text.as_deref().map(|t| t.chars().count()).unwrap_or(0);
            }
            THINKING => {
                thinking_chars += e.text.as_deref().map(|t| t.chars().count()).unwrap_or(0);
            }
            COMMAND => {
                let raw = e.text.as_deref().unwrap_or("").trim();
                let key = if raw.is_empty() { "/unknown" } else { raw };
                commands.bump(key.to_string());
            }
            TOOL_CALL => {
                let name = e
                    .tool_name
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("unknown");
                tool_calls.bump(name.to_string());
                for l in langs_from_tool(name, &e.tool_input) {
                    languages.insert(l);
                }
            }
            TOOL_RESULT => {
                tool_results_total += 1;
                if e.is_error.unwrap_or(false) {
                    tool_errors += 1;
                    let txt = e.text.as_deref().unwrap_or("");
                    let topic = topic_of(txt);
                    let key = (
                        e.tool_name
                            .clone()
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "unknown".to_string()),
                        topic,
                    );
                    error_clusters.bump(key.clone());
                    // setdefault: first-seen sample wins.
                    if !error_samples.contains_key(&key) && !txt.is_empty() {
                        error_samples
                            .insert(key, txt.chars().take(140).collect::<String>().replace('\n', " "));
                    }
                }
            }
            _ => {}
        }
    }

    let duration = match (first_ts, last_ts) {
        (Some(f), Some(l)) => (l - f).num_milliseconds() as f64 / 1000.0,
        _ => 0.0,
    };
    let verification = verification_score(events);
    let latency = avg_latency(events);

    // Python keeps a `retry` local at session scope but never reads it (the
    // project level re-initializes to 0). Match the discard.
    let _ = retry;

    SessionStats {
        source: events.first().map(|e| e.source.clone()).unwrap_or_default(),
        project: events.first().map(|e| e.project.clone()).unwrap_or_default(),
        session_id: events.first().map(|e| e.session_id.clone()).unwrap_or_default(),
        first_ts,
        last_ts,
        duration_seconds: duration,
        turns,
        tool_calls,
        tool_results_total,
        tool_errors,
        assistant_text_chars: assistant_chars,
        thinking_chars,
        commands,
        sidechain_turns: sidechain,
        prompts,
        error_clusters,
        error_samples,
        verification_score: verification,
        avg_latency_seconds: latency,
        languages,
    }
}

// --------------------------------------------------------------------------- //
// Sequence-based signals
// --------------------------------------------------------------------------- //

/// Fraction of mutation tool calls followed (within `look_ahead=6` events) by
/// a verification action (Read/Grep/Glob, or a Bash test command). A new
/// mutation before any verification cancels the check. Returns None if no
/// mutations. Port of `_verification_score`.
fn verification_score(events: &[Event]) -> Option<f64> {
    const LOOK_AHEAD: usize = 6;
    let mut mutations = 0usize;
    let mut verified = 0usize;
    let n = events.len();
    for i in 0..n {
        let e = &events[i];
        if e.kind != TOOL_CALL {
            continue;
        }
        let name = match e.tool_name.as_deref() {
            Some(s) if !s.is_empty() => s,
            _ => continue,
        };
        if !is_mutation(name) {
            continue;
        }
        mutations += 1;
        let end = std::cmp::min(n, i + 1 + LOOK_AHEAD);
        'inner: for j in (i + 1)..end {
            let nxt = &events[j];
            if nxt.kind != TOOL_CALL {
                continue;
            }
            let nm = match nxt.tool_name.as_deref() {
                Some(s) if !s.is_empty() => s,
                _ => continue,
            };
            if is_verify(nm) {
                verified += 1;
                break;
            }
            if nm == "Bash" {
                let cmd = nxt
                    .tool_input
                    .get("command")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if TEST_CMD_RE.is_match(cmd) {
                    verified += 1;
                    break;
                }
            }
            if is_mutation(nm) {
                // New mutation before any verification = not verified.
                break 'inner;
            }
        }
    }
    if mutations > 0 {
        Some(verified as f64 / mutations as f64)
    } else {
        None
    }
}

/// Mean seconds from a user prompt to the next assistant output (text /
/// thinking / tool_call). Drops absurd gaps (>=600s) as interrupted sessions.
/// Port of `_avg_latency`.
fn avg_latency(events: &[Event]) -> Option<f64> {
    let n = events.len();
    let mut deltas: Vec<f64> = Vec::new();
    for i in 0..n {
        if events[i].kind != USER_PROMPT {
            continue;
        }
        let t0 = events[i].ts;
        for j in (i + 1)..n {
            let nxt = &events[j];
            if matches!(nxt.kind.as_str(), ASSISTANT_TEXT | THINKING | TOOL_CALL) {
                let d = (nxt.ts - t0).num_milliseconds() as f64 / 1000.0;
                if (0.0..600.0).contains(&d) {
                    deltas.push(d);
                }
                break;
            }
        }
    }
    if deltas.is_empty() {
        None
    } else {
        Some(mean_f64(&deltas))
    }
}

// --------------------------------------------------------------------------- //
// Per-project aggregation — port of metrics.py:383-504
// --------------------------------------------------------------------------- //

fn working_style(dist: &Counter<String>) -> Vec<String> {
    let total = dist.values().sum::<usize>().max(1) as f64;
    let mut tags = Vec::new();
    let code = dist.get("Edit") + dist.get("Write") + dist.get("MultiEdit") + dist.get("NotebookEdit");
    let explore = dist.get("Read") + dist.get("Grep") + dist.get("Glob");
    let shell = dist.get("Bash");
    let delegate = dist.get("Agent") + dist.get("Task");
    for (label, val) in [
        ("coding-heavy", code),
        ("exploration-heavy", explore),
        ("shell-heavy", shell),
        ("delegation-heavy", delegate),
    ] {
        if val as f64 / total >= 0.3 {
            tags.push(label.to_string());
        }
    }
    if tags.is_empty() {
        vec!["mixed".to_string()]
    } else {
        tags
    }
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

/// English weekday abbreviation matching Python `strftime("%a")` on an en_US
/// locale (the typical dev-machine default). On non-en locales Python would
/// produce different strings — golden tests assume en_US.
fn weekday_abbr(d: DateTime<Utc>) -> &'static str {
    use chrono::Weekday::*;
    match d.weekday() {
        Mon => "Mon",
        Tue => "Tue",
        Wed => "Wed",
        Thu => "Thu",
        Fri => "Fri",
        Sat => "Sat",
        Sun => "Sun",
    }
}

pub fn compute_project_stats(sessions: &[SessionStats]) -> ProjectStats {
    assert!(
        !sessions.is_empty(),
        "compute_project_stats requires at least one session"
    );
    let source = sessions[0].source.clone();
    let project = sessions[0].project.clone();

    let mut tool_dist: Counter<String> = Counter::new();
    let mut commands: Counter<String> = Counter::new();
    let mut err_clusters: Counter<(String, String)> = Counter::new();
    let mut err_samples: HashMap<(String, String), String> = HashMap::new();
    let mut prompt_lengths: Vec<usize> = Vec::new();
    let mut lang_votes: Counter<String> = Counter::new();
    let mut total_turns = 0usize;
    let mut total_calls = 0usize;
    let mut total_err = 0usize;
    let mut subagent_sessions = 0usize;
    let mut durations: Vec<f64> = Vec::new();
    let mut first_ts: Option<DateTime<Utc>> = None;
    let mut last_ts: Option<DateTime<Utc>> = None;
    let mut size = 0usize;
    // PYTHON BUG (preserved): `retry` is initialized here and never
    // incremented — the per-session retry counter is not propagated to
    // project level. retry_signals stays 0; do not wire it up.
    let retry = 0usize;
    let mut languages: BTreeSet<String> = BTreeSet::new();
    let mut verification_num: Vec<f64> = Vec::new();
    let mut high_level = 0usize;
    let mut questions = 0usize;
    let mut imperatives = 0usize;

    let mut cadence_weekday: Counter<String> = Counter::new();
    let mut cadence_hour: Counter<String> = Counter::new();

    for s in sessions {
        tool_dist.merge(&s.tool_calls);
        commands.merge(&s.commands);
        err_clusters.merge(&s.error_clusters);
        for (k, v) in &s.error_samples {
            err_samples.entry(k.clone()).or_insert_with(|| v.clone());
        }
        prompt_lengths.extend(s.prompts.iter().map(|p| p.length));
        for p in &s.prompts {
            lang_votes.bump(p.lang.clone());
            high_level += p.is_high_level as usize;
            questions += p.is_question as usize;
            imperatives += p.is_command as usize;
        }
        total_turns += s.turns;
        total_calls += s.tool_calls.values().sum::<usize>();
        total_err += s.tool_errors;
        subagent_sessions += (s.sidechain_turns > 0) as usize;
        durations.push(s.duration_seconds);
        first_ts = Some(match (first_ts, s.first_ts) {
            (Some(a), Some(b)) => a.min(b),
            (None, Some(b)) => b,
            (a, None) => a.unwrap(), // s.first_ts None → keep prior (may be None)
        });
        last_ts = Some(match (last_ts, s.last_ts) {
            (Some(a), Some(b)) => a.max(b),
            (None, Some(b)) => b,
            (a, None) => a.unwrap(),
        });
        // PYTHON BUG (preserved): `size += 0` literally — do not replace with
        // real file size. Golden tests depend on size_bytes == 0.
        size += 0;
        for l in &s.languages {
            languages.insert(l.clone());
        }
        if s.verification_score.is_some() {
            verification_num.push(s.verification_score.unwrap());
        }
        if let Some(t) = s.first_ts {
            cadence_weekday.bump(weekday_abbr(t).to_string());
            cadence_hour.bump(hour_band(t.hour()).to_string());
        }
    }

    let n_sessions = sessions.len();
    let n_prompts = prompt_lengths.len().max(1);

    // Compute working_style before tool_dist is moved into the struct.
    let style = working_style(&tool_dist);

    let top_errors: Vec<ErrorCluster> = err_clusters
        .most_common(8)
        .into_iter()
        .map(|((tool, topic), c)| {
            let sample = err_samples
                .get(&(tool.clone(), topic.clone()))
                .cloned()
                .unwrap_or_default();
            ErrorCluster {
                tool,
                topic,
                count: c,
                sample,
            }
        })
        .collect();

    let verif = if verification_num.is_empty() {
        None
    } else {
        Some(mean_f64(&verification_num))
    };
    let mut_val: usize = tool_dist
        .iter()
        .filter(|(k, _)| is_mutation(k))
        .map(|(_, v)| v)
        .sum();
    let expl: usize = tool_dist
        .iter()
        .filter(|(k, _)| is_verify(k))
        .map(|(_, v)| v)
        .sum();
    let mut_expl = if expl > 0 {
        mut_val as f64 / expl as f64
    } else {
        0.0
    };

    let proficiency = ProficiencySignals {
        verification_score: verif,
        question_ratio: questions as f64 / n_prompts as f64,
        command_ratio: imperatives as f64 / n_prompts as f64,
        error_rate: if total_calls > 0 {
            total_err as f64 / total_calls as f64
        } else {
            0.0
        },
        top_error_clusters: top_errors,
        stack_breadth: languages.len(),
        languages: languages.iter().cloned().collect(),
        high_level_ratio: high_level as f64 / n_prompts as f64,
        avg_prompt_len: if prompt_lengths.is_empty() {
            0.0
        } else {
            mean_f64(&prompt_lengths.iter().map(|&x| x as f64).collect::<Vec<_>>())
        },
        mutation_to_exploration_ratio: mut_expl,
    };

    let clear_count: usize = commands
        .iter()
        .filter(|(cmd, _)| cmd.to_lowercase().contains("clear"))
        .map(|(_, c)| c)
        .sum();
    let compact_count: usize = commands
        .iter()
        .filter(|(cmd, _)| cmd.to_lowercase().contains("compact"))
        .map(|(_, c)| c)
        .sum();

    let language_majority = lang_votes
        .most_common(1)
        .into_iter()
        .next()
        .map(|(l, _)| l)
        .unwrap_or_else(|| "en".to_string());

    // PYTHON BUG (preserved): `retry` is reinitialized here and never read
    // from sessions — do not wire it up. retry_signals stays 0.
    let _ = retry;

    ProjectStats {
        source,
        project,
        sessions: n_sessions,
        total_turns,
        total_tool_calls: total_calls,
        total_tool_errors: total_err,
        tool_distribution: tool_dist,
        working_style: style,
        avg_session_turns: total_turns as f64 / n_sessions as f64,
        avg_session_duration_seconds: if durations.is_empty() {
            0.0
        } else {
            mean_f64(&durations)
        },
        commands,
        clear_count,
        compact_count,
        subagent_sessions,
        cadence: Cadence {
            weekday: cadence_weekday,
            hour_band: cadence_hour,
        },
        language_majority,
        prompt_lengths,
        retry_signals: 0,
        proficiency,
        first_ts,
        last_ts,
        size_bytes: size,
    }
}

// --------------------------------------------------------------------------- //
// Global aggregation — port of metrics.py:517-638
// --------------------------------------------------------------------------- //

fn pct(values: &[usize], q: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut s: Vec<usize> = values.to_vec();
    s.sort_unstable();
    let idx = max_f(0.0, min_f((s.len() - 1) as f64, py_round(q * (s.len() - 1) as f64))) as usize;
    s[idx] as f64
}

pub fn compute_global_stats(projects: &[ProjectStats]) -> GlobalStats {
    let mut tool_dist: Counter<String> = Counter::new();
    let mut per_source: HashMap<String, PerSourceBucket> = HashMap::new();
    let mut ranking: Vec<ProjectRankEntry> = Vec::new();
    let mut err_clusters: Counter<(String, String)> = Counter::new();
    let mut sources: BTreeSet<String> = BTreeSet::new();
    let mut total_turns = 0usize;
    let mut total_calls = 0usize;
    let mut sessions = 0usize;
    let mut first_ts: Option<DateTime<Utc>> = None;
    let mut last_ts: Option<DateTime<Utc>> = None;

    for p in projects {
        sources.insert(p.source.clone());
        tool_dist.merge(&p.tool_distribution);
        for ec in &p.proficiency.top_error_clusters {
            err_clusters.bump_by((ec.tool.clone(), ec.topic.clone()), ec.count);
        }
        ranking.push(ProjectRankEntry {
            source: p.source.clone(),
            project: p.project.clone(),
            sessions: p.sessions,
            turns: p.total_turns,
        });
        let bucket = per_source.entry(p.source.clone()).or_default();
        bucket.sessions += p.sessions;
        bucket.turns += p.total_turns;
        bucket.tool_calls += p.total_tool_calls;
        total_turns += p.total_turns;
        total_calls += p.total_tool_calls;
        sessions += p.sessions;
        first_ts = Some(match (first_ts, p.first_ts) {
            (Some(a), Some(b)) => a.min(b),
            (None, Some(b)) => b,
            (a, None) => a.unwrap(),
        });
        last_ts = Some(match (last_ts, p.last_ts) {
            (Some(a), Some(b)) => a.max(b),
            (None, Some(b)) => b,
            (a, None) => a.unwrap(),
        });
    }

    let common_errors: Vec<ErrorCluster> = err_clusters
        .most_common(10)
        .into_iter()
        .map(|((tool, topic), c)| ErrorCluster {
            tool,
            topic,
            count: c,
            sample: String::new(),
        })
        .collect();
    // Python: ranking.sort(key=lambda r: r["turns"], reverse=True).
    ranking.sort_by(|a, b| b.turns.cmp(&a.turns));

    GlobalStats {
        sources: sources.into_iter().collect(),
        projects: projects.len(),
        sessions,
        total_turns,
        total_tool_calls: total_calls,
        tool_distribution: tool_dist,
        project_ranking: ranking,
        per_source,
        common_error_clusters: common_errors,
        first_ts,
        last_ts,
    }
}

// --------------------------------------------------------------------------- //
// JSON serialization (model-facing projections only)
// --------------------------------------------------------------------------- //

/// JSON-serializable view for the analysis agent. No raw prompts or full tool
/// inputs are exposed — only counts / ratios / distributions / short redacted
/// samples. Port of `project_stats_to_dict`.
pub fn project_stats_to_json(p: &ProjectStats) -> serde_json::Value {
    let lengths = &p.prompt_lengths;
    let mut prof = serde_json::Map::new();
    prof.insert(
        "verification_score".into(),
        p.proficiency.verification_score.into(),
    );
    prof.insert(
        "question_ratio".into(),
        round4(p.proficiency.question_ratio).into(),
    );
    prof.insert(
        "command_ratio".into(),
        round4(p.proficiency.command_ratio).into(),
    );
    prof.insert(
        "error_rate".into(),
        round4(p.proficiency.error_rate).into(),
    );
    prof.insert(
        "top_error_clusters".into(),
        serde_json::to_value(&p.proficiency.top_error_clusters).unwrap_or_default(),
    );
    prof.insert(
        "stack_breadth".into(),
        p.proficiency.stack_breadth.into(),
    );
    prof.insert(
        "languages".into(),
        serde_json::to_value(&p.proficiency.languages).unwrap_or_default(),
    );
    prof.insert(
        "high_level_ratio".into(),
        round4(p.proficiency.high_level_ratio).into(),
    );
    prof.insert(
        "avg_prompt_len".into(),
        round1(p.proficiency.avg_prompt_len).into(),
    );
    prof.insert(
        "mutation_to_exploration_ratio".into(),
        round3(p.proficiency.mutation_to_exploration_ratio).into(),
    );

    let mut cadence = serde_json::Map::new();
    let mut weekday = serde_json::Map::new();
    for (k, c) in p.cadence.weekday.most_common_all() {
        weekday.insert(k, c.into());
    }
    let mut hour_band = serde_json::Map::new();
    for (k, c) in p.cadence.hour_band.most_common_all() {
        hour_band.insert(k, c.into());
    }
    cadence.insert("weekday".into(), weekday.into());
    cadence.insert("hour_band".into(), hour_band.into());

    let mut commands = serde_json::Map::new();
    for (k, c) in p.commands.most_common(15) {
        commands.insert(k, c.into());
    }
    let mut tool_distribution = serde_json::Map::new();
    for (k, c) in p.tool_distribution.most_common(20) {
        tool_distribution.insert(k, c.into());
    }

    serde_json::json!({
        "source": p.source,
        "project": p.project,
        "sessions": p.sessions,
        "total_turns": p.total_turns,
        "total_tool_calls": p.total_tool_calls,
        "total_tool_errors": p.total_tool_errors,
        "tool_error_rate": round4(p.tool_error_rate()),
        "tool_distribution": tool_distribution,
        "working_style": p.working_style,
        "avg_session_turns": round2(p.avg_session_turns),
        "avg_session_duration_seconds": round1(p.avg_session_duration_seconds),
        "commands": commands,
        "clear_count": p.clear_count,
        "compact_count": p.compact_count,
        "subagent_sessions": p.subagent_sessions,
        "cadence": cadence,
        "language_majority": p.language_majority,
        "prompt_count": lengths.len(),
        "prompt_len_mean": if lengths.is_empty() { 0.0 } else { round1(mean_f64(&lengths.iter().map(|&x| x as f64).collect::<Vec<_>>())) },
        "prompt_len_p50": round1(pct(lengths, 0.5)),
        "prompt_len_p90": round1(pct(lengths, 0.9)),
        "retry_signals": p.retry_signals,
        "first_ts": p.first_ts.map(|t| t.to_rfc3339()),
        "last_ts": p.last_ts.map(|t| t.to_rfc3339()),
        "proficiency": prof,
    })
}

/// Port of `global_stats_to_dict`.
pub fn global_stats_to_json(g: &GlobalStats) -> serde_json::Value {
    let mut tool_distribution = serde_json::Map::new();
    for (k, c) in g.tool_distribution.most_common(25) {
        tool_distribution.insert(k, c.into());
    }
    let ranking: Vec<serde_json::Value> = g
        .project_ranking
        .iter()
        .take(20)
        .map(|r| serde_json::to_value(r).unwrap_or_default())
        .collect();
    serde_json::json!({
        "sources": g.sources,
        "projects": g.projects,
        "sessions": g.sessions,
        "total_turns": g.total_turns,
        "total_tool_calls": g.total_tool_calls,
        "tool_distribution": tool_distribution,
        "project_ranking": ranking,
        "per_source": g.per_source,
        "common_error_clusters": g.common_error_clusters,
        "first_ts": g.first_ts.map(|t| t.to_rfc3339()),
        "last_ts": g.last_ts.map(|t| t.to_rfc3339()),
    })
}

// --------------------------------------------------------------------------- //
// Numeric helpers
// --------------------------------------------------------------------------- //

fn mean_f64(xs: &[f64]) -> f64 {
    if xs.is_empty() {
        return 0.0;
    }
    xs.iter().sum::<f64>() / xs.len() as f64
}

#[inline]
pub fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}
#[inline]
pub fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}
#[inline]
pub fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}
#[inline]
pub fn round4(x: f64) -> f64 {
    (x * 10000.0).round() / 10000.0
}

#[inline]
fn max_f(a: f64, b: f64) -> f64 {
    if a > b {
        a
    } else {
        b
    }
}
#[inline]
fn min_f(a: f64, b: f64) -> f64 {
    if a < b {
        a
    } else {
        b
    }
}

/// Banker's rounding (Python 3 `round`): half-to-even. Needed so `pct`'s
/// `int(round(q * (len-1)))` matches Python output on exact .5 cases.
fn py_round(x: f64) -> f64 {
    let floor = x.floor();
    let diff = x - floor;
    if diff < 0.5 {
        floor
    } else if diff > 0.5 {
        floor + 1.0
    } else if floor as i64 % 2 == 0 {
        floor
    } else {
        floor + 1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sources::base::{Event, TOOL_CALL};

    fn ev(kind: &str, ts: &str) -> Event {
        Event {
            source: "test".into(),
            session_id: "s1".into(),
            project: "demo".into(),
            ts: chrono::DateTime::parse_from_rfc3339(ts).unwrap().with_timezone(&Utc),
            kind: kind.into(),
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

    #[test]
    fn counter_most_common_tie_keeps_insertion_order() {
        let mut c: Counter<String> = Counter::new();
        // Insert in this order; all counts equal → most_common must preserve it.
        c.bump("Read".into());
        c.bump("Edit".into());
        c.bump("Bash".into());
        let order: Vec<String> = c.most_common(10).into_iter().map(|(k, _)| k).collect();
        assert_eq!(order, vec!["Read", "Edit", "Bash"]);
    }

    #[test]
    fn counter_most_common_sorts_by_count_desc() {
        let mut c: Counter<String> = Counter::new();
        c.bump("Read".into());
        c.bump("Edit".into());
        c.bump("Edit".into());
        c.bump("Bash".into());
        c.bump("Bash".into());
        c.bump("Bash".into());
        let order: Vec<(String, usize)> = c.most_common(10);
        assert_eq!(order[0], ("Bash".into(), 3));
        assert_eq!(order[1], ("Edit".into(), 2));
        assert_eq!(order[2], ("Read".into(), 1));
    }

    #[test]
    fn counter_merge_preserves_self_order_for_existing_keys() {
        let mut a: Counter<String> = Counter::new();
        a.bump("Read".into());
        a.bump("Edit".into());
        let mut b: Counter<String> = Counter::new();
        b.bump("Grep".into());
        b.bump("Edit".into()); // existing in a
        a.merge(&b);
        // Read, Edit were in a first; Grep appended. Use iter() (insertion
        // order) — most_common would re-sort by count and Edit has count 2.
        let order: Vec<String> = a.iter().map(|(k, _)| k.clone()).collect();
        assert_eq!(order, vec!["Read", "Edit", "Grep"]);
        // Edit got bumped to 2 by the merge.
        assert_eq!(a.get("Edit"), 2);
    }

    #[test]
    fn lang_of_classifies_cjk_vs_latin() {
        assert_eq!(lang_of(""), "en");
        assert_eq!(lang_of("hello world"), "en");
        assert_eq!(lang_of("你好世界"), "zh");
        // 5 CJK vs 2 Latin → cjk > lat → zh.
        assert_eq!(lang_of("你好世界啊 hi"), "zh");
        // 4 CJK vs 5 Latin → cjk not > lat, but cjk > lat*0.4 → mixed.
        assert_eq!(lang_of("你好世界 hello"), "mixed");
        // Mostly Latin, a little CJK → en (cjk not > lat*0.4).
        assert_eq!(lang_of("hello 你好 world foo bar baz"), "en");
    }

    #[test]
    fn is_question_detects_q_words() {
        assert!(is_question("how do I fix this?"));
        assert!(is_question("这是什么？"));
        assert!(is_question("why does it break"));
        assert!(!is_question("implement the foo"));
    }

    #[test]
    fn topic_of_extracts_canonical_token() {
        assert_eq!(topic_of("ValueError: invalid"), "valueerror");
        assert_eq!(topic_of("connection refused"), "refused");
        assert_eq!(topic_of("random text here"), "random");
        assert_eq!(topic_of(""), "other");
    }

    #[test]
    fn langs_from_tool_reads_file_extension() {
        let mut inp = serde_json::Map::new();
        inp.insert("file_path".into(), "src/main.py".into());
        let langs = langs_from_tool("Read", &inp);
        assert!(langs.contains("python"));
    }

    #[test]
    fn langs_from_tool_bash_command() {
        let mut inp = serde_json::Map::new();
        inp.insert("command".into(), "cargo test".into());
        let langs = langs_from_tool("Bash", &inp);
        assert!(langs.contains("rust"));
    }

    #[test]
    fn verification_score_none_when_no_mutations() {
        let events = vec![
            ev(TOOL_CALL, "2026-07-14T10:00:00Z"),
            ev(TOOL_CALL, "2026-07-14T10:00:01Z"),
        ];
        assert_eq!(verification_score(&events), None);
    }

    #[test]
    fn verification_score_detects_read_after_edit() {
        // Edit at idx 0, Read at idx 1 → verified.
        let mut e1 = ev(TOOL_CALL, "2026-07-14T10:00:00Z");
        e1.tool_name = Some("Edit".into());
        let mut e2 = ev(TOOL_CALL, "2026-07-14T10:00:01Z");
        e2.tool_name = Some("Read".into());
        assert_eq!(verification_score(&[e1, e2]), Some(1.0));
    }

    #[test]
    fn verification_score_edit_then_edit_unverified() {
        // Two edits back-to-back → 0/2 = 0.0 (not None — there were mutations).
        let mut e1 = ev(TOOL_CALL, "2026-07-14T10:00:00Z");
        e1.tool_name = Some("Edit".into());
        let mut e2 = ev(TOOL_CALL, "2026-07-14T10:00:01Z");
        e2.tool_name = Some("Edit".into());
        assert_eq!(verification_score(&[e1, e2]), Some(0.0));
    }

    #[test]
    fn verification_score_lookahead_window_6() {
        // Edit at idx 0, Read at idx 7 (>6 ahead) → not counted.
        let mut events: Vec<Event> = Vec::new();
        let mut e0 = ev(TOOL_CALL, "2026-07-14T10:00:00Z");
        e0.tool_name = Some("Edit".into());
        events.push(e0);
        for i in 1..=6 {
            events.push(ev(TOOL_CALL, &format!("2026-07-14T10:00:0{i}Z")));
        }
        let mut e7 = ev(TOOL_CALL, "2026-07-14T10:00:07Z");
        e7.tool_name = Some("Read".into());
        events.push(e7);
        assert_eq!(verification_score(&events), Some(0.0));
    }

    #[test]
    fn compute_session_stats_counts_tool_results_and_errors() {
        let mut events = Vec::new();
        // 2 user prompts
        events.push({
            let mut e = ev(USER_PROMPT, "2026-07-14T10:00:00Z");
            e.text = Some("帮我实现 foo".into());
            e
        });
        events.push({
            let mut e = ev(USER_PROMPT, "2026-07-14T10:01:00Z");
            e.text = Some("fix the bug".into());
            e
        });
        // 4 tool calls
        for name in ["Edit", "Read", "Bash", "Write"] {
            events.push({
                let mut e = ev(TOOL_CALL, "2026-07-14T10:00:30Z");
                e.tool_name = Some(name.into());
                e
            });
        }
        // 4 tool results, 1 error
        events.push({
            let mut e = ev(TOOL_RESULT, "2026-07-14T10:00:31Z");
            e.is_error = Some(true);
            e.tool_name = Some("Edit".into());
            e.text = Some("validation error".into());
            e
        });
        for _ in 0..3 {
            events.push({
                let mut e = ev(TOOL_RESULT, "2026-07-14T10:00:32Z");
                e.is_error = Some(false);
                e
            });
        }

        let s = compute_session_stats(&events);
        assert_eq!(s.turns, 2);
        assert_eq!(s.tool_results_total, 4);
        assert_eq!(s.tool_errors, 1);
        assert_eq!(s.tool_error_rate(), 0.25);
    }

    #[test]
    fn compute_project_stats_preserves_size_and_retry_zero_bug() {
        let s = SessionStats {
            source: "test".into(),
            project: "demo".into(),
            session_id: "s1".into(),
            first_ts: Some(Utc::now()),
            last_ts: Some(Utc::now()),
            duration_seconds: 60.0,
            turns: 5,
            tool_calls: Counter::new(),
            tool_results_total: 0,
            tool_errors: 0,
            assistant_text_chars: 0,
            thinking_chars: 0,
            commands: Counter::new(),
            sidechain_turns: 0,
            prompts: Vec::new(),
            error_clusters: Counter::new(),
            error_samples: HashMap::new(),
            verification_score: None,
            avg_latency_seconds: None,
            languages: BTreeSet::new(),
        };
        let p = compute_project_stats(&[s]);
        assert_eq!(p.size_bytes, 0);
        assert_eq!(p.retry_signals, 0);
    }

    #[test]
    fn working_style_tags_meet_30pct_threshold() {
        let mut dist: Counter<String> = Counter::new();
        // 4 Reads, 4 Edits → both meet 30%.
        for _ in 0..4 {
            dist.bump("Read".into());
            dist.bump("Edit".into());
        }
        let ws = working_style(&dist);
        assert!(ws.contains(&"coding-heavy".to_string()));
        assert!(ws.contains(&"exploration-heavy".to_string()));
    }

    #[test]
    fn py_round_halves_to_even() {
        assert_eq!(py_round(0.5), 0.0);
        assert_eq!(py_round(1.5), 2.0);
        assert_eq!(py_round(2.5), 2.0);
        assert_eq!(py_round(3.5), 4.0);
        assert_eq!(py_round(2.4), 2.0);
        assert_eq!(py_round(2.6), 3.0);
    }

    #[test]
    fn pct_50_median_of_even_count() {
        // len=4, sorted=[10,20,30,40], idx=round(0.5*3)=round(1.5)=2 → 30.
        assert_eq!(pct(&[10, 20, 30, 40], 0.5), 30.0);
    }

    #[test]
    fn project_stats_to_json_exposes_counts_not_raw_text() {
        let s = SessionStats {
            source: "test".into(),
            project: "demo".into(),
            session_id: "s1".into(),
            first_ts: Some(Utc::now()),
            last_ts: Some(Utc::now()),
            duration_seconds: 60.0,
            turns: 1,
            tool_calls: Counter::new(),
            tool_results_total: 0,
            tool_errors: 0,
            assistant_text_chars: 0,
            thinking_chars: 0,
            commands: Counter::new(),
            sidechain_turns: 0,
            prompts: vec![PromptSummary {
                length: 42,
                lang: "zh".into(),
                is_question: true,
                is_command: false,
                is_high_level: true,
                sample: "secret raw prompt text".into(),
            }],
            error_clusters: Counter::new(),
            error_samples: HashMap::new(),
            verification_score: None,
            avg_latency_seconds: None,
            languages: BTreeSet::new(),
        };
        let p = compute_project_stats(&[s]);
        let j = project_stats_to_json(&p);
        let s = j.to_string();
        // Sample never appears in the agent-facing JSON.
        assert!(!s.contains("secret raw prompt text"));
        assert!(s.contains("\"prompt_len_p50\""));
    }
}
