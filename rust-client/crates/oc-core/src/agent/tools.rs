//! Agent tool definitions, `ToolContext`, and pure-logic dispatch.
//!
//! Port of `agent/tools.py`. 11 tools split into exploration / gated-peek /
//! submit groups. Privacy gating (`no_samples`, `full_context`,
//! `project_context`) changes tool availability — semantics must match Python
//! since the TUI exposes these as toggles.
//!
//! The dispatch `call(name, args) -> String` returns a JSON string. Each tool
//! returns a `serde_json::Value`; errors are caught and rendered as
//! `{"error": "..."}` so no single tool can abort the agent loop (matching
//! Python's blanket `except Exception`).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::metrics::{
    compute_global_stats, compute_project_stats, compute_session_stats,
    project_stats_to_json, Counter, GlobalStats, ProjectStats, SessionStats,
};
use crate::project;
use crate::report::Narrative;
use crate::sources::base::{Event, SessionRef, TranscriptSource};

// --------------------------------------------------------------------------- //
// TOOL_DEFINITIONS — Anthropic SDK tool-use schema. The 11 tool names are a
// wire contract with the model — do NOT rename.
// --------------------------------------------------------------------------- //

pub static TOOL_DEFINITIONS: LazyLock<serde_json::Value> = LazyLock::new(|| {
    serde_json::json!([
        {
            "name": "list_sources",
            "description": "列出检测到的数据源 (claude_code / codex 等) 及各自的会话数。先调用它了解全局。",
            "input_schema": {"type": "object", "properties": {}, "required": []},
        },
        {
            "name": "list_projects",
            "description": "列出项目清单(可选按数据源过滤),含每个项目的会话数与时间范围。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string", "description": "可选:只列出来自该源的项目"},
                },
                "required": [],
            },
        },
        {
            "name": "load_project_stats",
            "description": "返回某个 (源, 项目) 的完整统计 JSON:工具分布、错误率、熟练度信号(验证得分、提问/指令比、错误聚类、技术栈、prompt 抽象层级等)。对每个项目都必须先调一次它再下判断。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                },
                "required": ["source", "project"],
            },
        },
        {
            "name": "peek_errors",
            "description": "按主题抽样反复出现的失败 tool_result(类别 + 计数 + 单条截断样本),用于定位用户的薄弱知识点。若样本门控已关闭会返回提示。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                    "n": {"type": "integer", "default": 6, "description": "返回条数上限"},
                },
                "required": ["source", "project"],
            },
        },
        {
            "name": "peek_prompts",
            "description": "抽几条截断/脱敏的 prompt 样本,用于判断 prompt 风格与抽象层级。若样本门控已关闭会返回提示。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                    "n": {"type": "integer", "default": 6},
                    "max_len": {"type": "integer", "default": 200, "description": "每条 prompt 截断长度"},
                },
                "required": ["source", "project"],
            },
        },
        {
            "name": "list_sessions",
            "description": "下钻某项目的会话清单(可选)。通常 load_project_stats 已够用。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                },
                "required": ["source", "project"],
            },
        },
        {
            "name": "submit_narrative",
            "description": "对一个项目提交你的结构化判断。每个项目都必须调用一次,且只调用一次。提交后该项目的分析完成。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                    "tier": {"type": "string", "enum": ["初学", "进阶", "资深"]},
                    "tier_evidence": {"type": "string", "description": "一句话,列出支撑评级的关键数字"},
                    "persona": {"type": "array", "items": {"type": "string"}},
                    "strengths": {"type": "array", "items": {"type": "string"}},
                    "weaknesses": {"type": "array", "items": {"type": "string"}},
                    "usage_tips": {"type": "array", "items": {"type": "string"}},
                    "growth_advice": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["source", "project", "tier", "tier_evidence"],
            },
        },
        {
            "name": "submit_aggregate",
            "description": "所有项目分析完成后,提交一次全局聚合判断,然后停止(不再调用任何工具)。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "growth_advice": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "跨项目的共性建议(2-5 条)",
                    },
                    "cross_project_patterns": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "跨项目观察到的共性模式(好/坏均可)",
                    },
                },
                "required": ["growth_advice"],
            },
        },
        {
            "name": "peek_project_meta",
            "description": "拉取项目元数据:顶层目录结构、manifest(package.json/pyproject.toml/pom.xml 等)、README 预览、CLAUDE.md/AGENTS.md 项目指令预览。**每个项目都建议先调一次它**,把项目主题和技术栈真伪核对清楚,避免只凭 transcript 瞎猜。门控由 --no-project-context 控制。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                },
                "required": ["source", "project"],
            },
        },
        {
            "name": "peek_git_activity",
            "description": "拉取项目的 git 提交记录摘要:最近若干条 commit message、提交时间分布、贡献者、是否带「Co-Authored-By: Claude / Generated with Claude」痕迹。项目无 .git 或 --no-project-context 时返回提示。用于判断工程习惯(提交频率/message 质量)和 agent 依赖度。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                    "since": {"type": "string", "description": "可选:只看某个时间点后的提交(ISO 日期或相对 e.g. 30d)"},
                },
                "required": ["source", "project"],
            },
        },
        {
            "name": "peek_file",
            "description": "读取项目内任意文件的截断内容(默认 2000 字符),用于按需核对具体源码/配置/测试。路径越权(跳出项目根)会被拒。**由你自己判断哪些文件值得读**——典型用法:看完 transcript 知道用户反复改 foo.py,先 peek_file 确认现状;或看 README 提到某模块,peek 验证其实现风格。门控由 --no-project-context 控制。",
            "input_schema": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "project": {"type": "string"},
                    "path": {"type": "string", "description": "相对项目根的路径,e.g. 'src/foo.py' 或 'tests/test_bar.py'"},
                    "max_chars": {"type": "integer", "default": 2000},
                },
                "required": ["source", "project", "path"],
            },
        },
    ])
});

// --------------------------------------------------------------------------- //
// Submit-side containers
// --------------------------------------------------------------------------- //

/// Global aggregate judgment submitted by the agent at the end of the run.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AggregateNarrative {
    pub growth_advice: Vec<String>,
    pub cross_project_patterns: Vec<String>,
}

// --------------------------------------------------------------------------- //
// ToolContext — holds everything the tools need to answer agent queries
// --------------------------------------------------------------------------- //

/// The runner pre-loads session events once (lazily per project on first
/// access) so repeated `load_project_stats` / `peek_*` calls don't reparse
/// the JSONL transcripts.
pub struct ToolContext {
    pub refs_by_source: HashMap<String, Vec<SessionRef>>,
    pub sources: HashMap<String, Box<dyn TranscriptSource>>,
    pub no_samples: bool,
    pub full_context: bool,
    pub project_context: bool,
    // Lazily-populated caches. `session_events` / `global_stats` mirror
    // Python's `_session_events` / `_global_stats` — defined for parity but
    // not yet read inside the dispatch path (Python's `_events_for` / `_global`
    // are likewise uncalled). Kept so Phase 3's agent loop can reach them
    // without further surgery.
    #[allow(dead_code)]
    session_events: HashMap<(String, String), Vec<Event>>,
    session_stats: HashMap<(String, String), Vec<SessionStats>>,
    project_stats: HashMap<(String, String), ProjectStats>,
    project_root_cache: HashMap<(String, String), Option<PathBuf>>,
    global_stats: Option<GlobalStats>,
    // Outputs the runner picks up after the loop ends.
    pub narratives: HashMap<(String, String), Narrative>,
    pub aggregate_narrative: Option<AggregateNarrative>,
    // Diagnostics.
    pub tool_call_log: Vec<String>,
}

impl ToolContext {
    pub fn new(
        refs_by_source: HashMap<String, Vec<SessionRef>>,
        sources: HashMap<String, Box<dyn TranscriptSource>>,
        no_samples: bool,
        full_context: bool,
        project_context: bool,
    ) -> Self {
        Self {
            refs_by_source,
            sources,
            no_samples,
            full_context,
            project_context,
            session_events: HashMap::new(),
            session_stats: HashMap::new(),
            project_stats: HashMap::new(),
            project_root_cache: HashMap::new(),
            global_stats: None,
            narratives: HashMap::new(),
            aggregate_narrative: None,
            tool_call_log: Vec::new(),
        }
    }

    // ----- helpers -------------------------------------------------------- //

    fn refs_for(&self, source: &str, project: &str) -> Vec<SessionRef> {
        self.refs_by_source
            .get(source)
            .into_iter()
            .flatten()
            .filter(|r| r.project == project)
            .cloned()
            .collect()
    }

    #[allow(dead_code)]
    fn events_for(&mut self, source: &str, project: &str) -> Result<Vec<Event>, String> {
        let key = (source.to_string(), project.to_string());
        if !self.session_events.contains_key(&key) {
            let adapter = self
                .sources
                .get(source)
                .ok_or_else(|| format!("unknown source: {source}"))?
                .as_ref();
            let refs = self.refs_for(source, project);
            let mut events: Vec<Event> = Vec::new();
            for r in &refs {
                events.extend(adapter.load_session(r));
            }
            events.sort_by_key(|e| e.ts);
            self.session_events.insert(key.clone(), events);
        }
        Ok(self.session_events.get(&key).cloned().unwrap_or_default())
    }

    fn session_stats_for(
        &mut self,
        source: &str,
        project: &str,
    ) -> Result<Vec<SessionStats>, String> {
        let key = (source.to_string(), project.to_string());
        if !self.session_stats.contains_key(&key) {
            let adapter = self
                .sources
                .get(source)
                .ok_or_else(|| format!("unknown source: {source}"))?
                .as_ref();
            let refs = self.refs_for(source, project);
            let mut per_session: Vec<SessionStats> = Vec::new();
            for r in &refs {
                let mut evs = adapter.load_session(r);
                evs.sort_by_key(|e| e.ts);
                per_session.push(compute_session_stats(&evs));
            }
            self.session_stats.insert(key.clone(), per_session);
        }
        Ok(self.session_stats.get(&key).cloned().unwrap_or_default())
    }

    fn project_stats_for(&mut self, source: &str, project: &str) -> Result<ProjectStats, String> {
        let key = (source.to_string(), project.to_string());
        if !self.project_stats.contains_key(&key) {
            let sessions = self.session_stats_for(source, project)?;
            if sessions.is_empty() {
                return Err(format!("no sessions for {source}/{project}"));
            }
            let p = compute_project_stats(&sessions);
            self.project_stats.insert(key.clone(), p);
        }
        Ok(self.project_stats.get(&key).cloned().unwrap())
    }

    #[allow(dead_code)]
    fn global(&mut self) -> GlobalStats {
        if self.global_stats.is_none() {
            let mut projects = Vec::new();
            let source_keys: Vec<String> = self.refs_by_source.keys().cloned().collect();
            for s in &source_keys {
                let mut project_set: Vec<String> = self.refs_by_source[s]
                    .iter()
                    .map(|r| r.project.clone())
                    .collect();
                project_set.sort();
                project_set.dedup();
                for p in project_set {
                    if let Ok(stats) = self.project_stats_for(&s, &p) {
                        projects.push(stats);
                    }
                }
            }
            self.global_stats = Some(compute_global_stats(&projects));
        }
        self.global_stats.clone().unwrap()
    }

    /// Find the on-disk project root for a (source, project). The first
    /// session's cwd wins. Port of `_resolve_project_root`.
    fn resolve_project_root(
        &mut self,
        source: &str,
        project: &str,
    ) -> Option<PathBuf> {
        let key = (source.to_string(), project.to_string());
        if self.project_root_cache.contains_key(&key) {
            return self.project_root_cache.get(&key).cloned().unwrap();
        }
        let cwd = self
            .refs_for(source, project)
            .iter()
            .find_map(|r| r.cwd.clone());
        let root = project::find_project_root(cwd.as_deref().map(Path::new));
        self.project_root_cache.insert(key, root.clone());
        root
    }

    // ----- tool implementations ------------------------------------------ //

    fn list_sources(&mut self) -> serde_json::Value {
        let sources: Vec<serde_json::Value> = self
            .refs_by_source
            .iter()
            .map(|(s, refs)| {
                let projects: std::collections::BTreeSet<&str> =
                    refs.iter().map(|r| r.project.as_str()).collect();
                serde_json::json!({
                    "source": s,
                    "sessions": refs.len(),
                    "projects": projects.len(),
                })
            })
            .collect();
        self.tool_call_log.push("list_sources".into());
        serde_json::json!({"sources": sources})
    }

    fn list_projects(&mut self, source: Option<&str>) -> serde_json::Value {
        let mut rows: Vec<serde_json::Value> = Vec::new();
        let sources: Vec<String> = match source {
            Some(s) => vec![s.to_string()],
            None => self.refs_by_source.keys().cloned().collect(),
        };
        for s in &sources {
            let refs = self.refs_by_source.get(s).cloned().unwrap_or_default();
            let mut by_proj: HashMap<&str, Vec<&SessionRef>> = HashMap::new();
            let mut order: Vec<String> = Vec::new();
            for r in &refs {
                if !by_proj.contains_key(r.project.as_str()) {
                    order.push(r.project.clone());
                }
                by_proj.entry(r.project.as_str()).or_default().push(r);
            }
            // Python: `sorted(by_proj.items())` — sort by project name.
            order.sort();
            for proj in &order {
                let prrefs = &by_proj[proj.as_str()];
                let ts_first = prrefs
                    .iter()
                    .filter_map(|r| r.first_ts)
                    .min();
                let ts_last = prrefs.iter().filter_map(|r| r.last_ts).max();
                rows.push(serde_json::json!({
                    "source": s,
                    "project": proj,
                    "sessions": prrefs.len(),
                    "first_ts": ts_first.map(|t| ts_iso(&t)),
                    "last_ts": ts_last.map(|t| ts_iso(&t)),
                }));
            }
        }
        self.tool_call_log
            .push(format!("list_projects(source={:?})", source));
        serde_json::json!({"projects": rows})
    }

    fn load_project_stats(&mut self, source: &str, project: &str) -> serde_json::Value {
        match self.project_stats_for(source, project) {
            Ok(stats) => {
                self.tool_call_log
                    .push(format!("load_project_stats({source},{project})"));
                project_stats_to_json(&stats)
            }
            Err(e) => {
                self.tool_call_log
                    .push(format!("load_project_stats({source},{project}) -> error"));
                serde_json::json!({"error": e})
            }
        }
    }

    fn peek_errors(&mut self, source: &str, project: &str, n: usize) -> serde_json::Value {
        self.tool_call_log
            .push(format!("peek_errors({source},{project},n={n})"));
        if self.no_samples {
            return serde_json::json!({
                "disabled": "样本门控已关闭(--no-samples)。统计里的 top_error_clusters 仍可用。"
            });
        }
        let sessions = match self.session_stats_for(source, project) {
            Ok(s) => s,
            Err(e) => return serde_json::json!({"error": e}),
        };
        let mut counts: Counter<(String, String)> = Counter::new();
        let mut samples: HashMap<(String, String), String> = HashMap::new();
        for s in &sessions {
            for ((tool, topic), c) in s.error_clusters.iter() {
                counts.bump_by((tool.clone(), topic.clone()), c);
            }
            for (k, v) in &s.error_samples {
                samples.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        let cap = if self.full_context { 240 } else { 140 };
        let rows: Vec<serde_json::Value> = counts
            .most_common(n)
            .into_iter()
            .map(|((tool, topic), c)| {
                let sample: String = samples
                    .get(&(tool.clone(), topic.clone()))
                    .cloned()
                    .unwrap_or_default()
                    .chars()
                    .take(cap)
                    .collect();
                serde_json::json!({
                    "tool": tool,
                    "topic": topic,
                    "count": c,
                    "sample": sample,
                })
            })
            .collect();
        serde_json::json!({"clusters": rows})
    }

    fn peek_prompts(
        &mut self,
        source: &str,
        project: &str,
        n: usize,
        max_len: usize,
    ) -> serde_json::Value {
        self.tool_call_log
            .push(format!("peek_prompts({source},{project},n={n})"));
        if self.no_samples {
            return serde_json::json!({"disabled": "样本门控已关闭(--no-samples)。"});
        }
        let sessions = match self.session_stats_for(source, project) {
            Ok(s) => s,
            Err(e) => return serde_json::json!({"error": e}),
        };
        let cap = if self.full_context {
            max_len
        } else {
            std::cmp::min(max_len, 200)
        };
        // Round-robin through sessions.
        let mut queues: Vec<VecDeque<crate::metrics::PromptSummary>> = sessions
            .iter()
            .filter(|s| !s.prompts.is_empty())
            .map(|s| s.prompts.iter().cloned().collect())
            .collect();
        let mut samples: Vec<serde_json::Value> = Vec::new();
        for _ in 0..1000 {
            if samples.len() >= n || queues.is_empty() {
                break;
            }
            for q in queues.iter_mut() {
                if samples.len() >= n {
                    break;
                }
                if let Some(p) = q.pop_front() {
                    let text: String = p.sample.chars().take(cap).collect();
                    samples.push(serde_json::json!({
                        "lang": p.lang,
                        "is_question": p.is_question,
                        "is_command": p.is_command,
                        "is_high_level": p.is_high_level,
                        "length": p.length,
                        "text": text,
                    }));
                }
            }
            queues.retain(|q| !q.is_empty());
        }
        serde_json::json!({"prompts": samples})
    }

    fn list_sessions(&mut self, source: &str, project: &str) -> serde_json::Value {
        self.tool_call_log
            .push(format!("list_sessions({source},{project})"));
        let refs = self.refs_for(source, project);
        let sessions: Vec<serde_json::Value> = refs
            .iter()
            .map(|r| {
                serde_json::json!({
                    "session_id": r.session_id,
                    "first_ts": r.first_ts.map(|t| ts_iso(&t)),
                    "last_ts": r.last_ts.map(|t| ts_iso(&t)),
                    "size_bytes": r.size_bytes,
                    "cwd": r.cwd,
                })
            })
            .collect();
        serde_json::json!({"sessions": sessions})
    }

    fn submit_narrative(
        &mut self,
        source: &str,
        project: &str,
        payload: &serde_json::Value,
    ) -> serde_json::Value {
        let key = (source.to_string(), project.to_string());
        if self.narratives.contains_key(&key) {
            return serde_json::json!({
                "error": format!("{source}/{project} 已提交过 narrative,不可重复提交。")
            });
        }
        let narrative = Narrative {
            tier: payload
                .get("tier")
                .and_then(|v| v.as_str())
                .unwrap_or("进阶")
                .to_string(),
            tier_evidence: payload
                .get("tier_evidence")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            persona: str_list(payload, "persona"),
            strengths: str_list(payload, "strengths"),
            weaknesses: str_list(payload, "weaknesses"),
            usage_tips: str_list(payload, "usage_tips"),
            growth_advice: str_list(payload, "growth_advice"),
        };
        self.tool_call_log
            .push(format!("submit_narrative({source},{project})"));
        let received_fields: Vec<&str> = [
            "tier",
            "tier_evidence",
            "persona",
            "strengths",
            "weaknesses",
            "usage_tips",
            "growth_advice",
        ]
        .into_iter()
        .collect();
        self.narratives.insert(key, narrative);
        serde_json::json!({"ok": true, "received_fields": received_fields})
    }

    fn submit_aggregate(&mut self, payload: &serde_json::Value) -> serde_json::Value {
        if self.aggregate_narrative.is_some() {
            return serde_json::json!({"error": "aggregate 已提交,不可重复提交。"});
        }
        self.aggregate_narrative = Some(AggregateNarrative {
            growth_advice: str_list(payload, "growth_advice"),
            cross_project_patterns: str_list(payload, "cross_project_patterns"),
        });
        self.tool_call_log.push("submit_aggregate".into());
        serde_json::json!({"ok": true})
    }

    fn peek_project_meta(&mut self, source: &str, project: &str) -> serde_json::Value {
        self.tool_call_log
            .push(format!("peek_project_meta({source},{project})"));
        if !self.project_context {
            return serde_json::json!({"disabled": "项目上下文门控已关闭(--no-project-context)。"});
        }
        let root = self.resolve_project_root(source, project);
        project::build_project_meta(root.as_deref())
    }

    fn peek_git_activity(
        &mut self,
        source: &str,
        project: &str,
        since: Option<&str>,
    ) -> serde_json::Value {
        self.tool_call_log
            .push(format!("peek_git_activity({source},{project},since={since:?})"));
        if !self.project_context {
            return serde_json::json!({"disabled": "项目上下文门控已关闭(--no-project-context)。"});
        }
        let root = self.resolve_project_root(source, project);
        if root.is_none() || !root.as_ref().unwrap().join(".git").exists() {
            return serde_json::json!({
                "available": false,
                "reason": "项目无 .git 或项目根未解析"
            });
        }
        let root = root.unwrap();
        match project::git_log_summary(&root, since) {
            Some(v) => v,
            None => serde_json::json!({"available": false, "reason": "git 调用失败"}),
        }
    }

    fn peek_file(
        &mut self,
        source: &str,
        project: &str,
        path: &str,
        max_chars: usize,
    ) -> serde_json::Value {
        self.tool_call_log
            .push(format!("peek_file({source},{project},{path})"));
        if !self.project_context {
            return serde_json::json!({"disabled": "项目上下文门控已关闭(--no-project-context)。"});
        }
        let root = self.resolve_project_root(source, project);
        match root {
            None => serde_json::json!({"error": "项目根未解析或已不存在"}),
            Some(r) if !r.exists() => serde_json::json!({"error": "项目根未解析或已不存在"}),
            Some(r) => project::read_file_snippet(&r, path, max_chars)
                .unwrap_or_else(|| serde_json::json!({"error": "读取失败"})),
        }
    }

    // ----- dispatch ------------------------------------------------------- //

    /// Execute one tool call by name, return a JSON-serializable string.
    /// Port of `ToolContext.call`. Any internal error is caught and returned
    /// as `{"error": "..."}` so the agent loop continues.
    pub fn call(&mut self, name: &str, arguments: &serde_json::Value) -> String {
        let result = self.dispatch(name, arguments);
        serde_json::to_string(&result).unwrap_or_else(|_| "{}".to_string())
    }

    fn dispatch(&mut self, name: &str, args: &serde_json::Value) -> serde_json::Value {
        match name {
            "list_sources" => self.list_sources(),
            "list_projects" => {
                let source = args.get("source").and_then(|v| v.as_str());
                self.list_projects(source)
            }
            "load_project_stats" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.load_project_stats(s, p)
            }
            "peek_errors" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.peek_errors(s, p, int_arg(args, "n", 6))
            }
            "peek_prompts" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.peek_prompts(s, p, int_arg(args, "n", 6), int_arg(args, "max_len", 200))
            }
            "list_sessions" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.list_sessions(s, p)
            }
            "submit_narrative" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.submit_narrative(s, p, args)
            }
            "submit_aggregate" => self.submit_aggregate(args),
            "peek_project_meta" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.peek_project_meta(s, p)
            }
            "peek_git_activity" => {
                let (Some(s), Some(p)) = (str_arg(args, "source"), str_arg(args, "project")) else {
                    return serde_json::json!({"error": "missing source/project"});
                };
                self.peek_git_activity(s, p, args.get("since").and_then(|v| v.as_str()))
            }
            "peek_file" => {
                let (Some(s), Some(p), Some(path)) = (
                    str_arg(args, "source"),
                    str_arg(args, "project"),
                    str_arg(args, "path"),
                ) else {
                    return serde_json::json!({"error": "missing source/project/path"});
                };
                self.peek_file(s, p, path, int_arg(args, "max_chars", project::FILE_SNIPPET_CAP))
            }
            _ => serde_json::json!({"error": format!("unknown tool: {name}")}),
        }
    }
}

// --------------------------------------------------------------------------- //
// Small accessors
// --------------------------------------------------------------------------- //

fn str_arg<'a>(args: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str())
}

fn int_arg(args: &serde_json::Value, key: &str, default: usize) -> usize {
    args.get(key)
        .and_then(|v| v.as_i64())
        .map(|i| i.max(0) as usize)
        .unwrap_or(default)
}

fn str_list(args: &serde_json::Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(String::from))
        .collect()
}

fn ts_iso(t: &DateTime<Utc>) -> String {
    t.to_rfc3339()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sources::base::{Event, SessionRef};

    struct StubSource {
        id: String,
        events: Vec<Event>,
    }

    impl TranscriptSource for StubSource {
        fn source_id(&self) -> &str {
            &self.id
        }
        fn default_root(&self) -> &std::path::Path {
            std::path::Path::new(".")
        }
        fn discover(
            &self,
            _root: &std::path::Path,
            _since: Option<DateTime<Utc>>,
        ) -> Vec<SessionRef> {
            Vec::new()
        }
        fn load_session(&self, _session_ref: &SessionRef) -> Vec<Event> {
            self.events.clone()
        }
    }

    fn make_ctx(events: Vec<Event>) -> ToolContext {
        let session_ref = SessionRef {
            source: "stub".into(),
            project: "demo".into(),
            session_id: "s1".into(),
            path: std::path::PathBuf::from("/tmp/stub.jsonl"),
            first_ts: events.first().map(|e| e.ts),
            last_ts: events.last().map(|e| e.ts),
            size_bytes: 0,
            cwd: None,
        };
        let mut refs_by_source = HashMap::new();
        refs_by_source.insert("stub".into(), vec![session_ref]);
        let mut sources: HashMap<String, Box<dyn TranscriptSource>> = HashMap::new();
        sources.insert(
            "stub".into(),
            Box::new(StubSource {
                id: "stub".into(),
                events,
            }),
        );
        ToolContext::new(refs_by_source, sources, false, false, true)
    }

    fn ev(kind: &str) -> Event {
        Event {
            source: "stub".into(),
            session_id: "s1".into(),
            project: "demo".into(),
            ts: Utc::now(),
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
    fn tool_definitions_has_eleven_tools() {
        let arr = TOOL_DEFINITIONS.as_array().unwrap();
        assert_eq!(arr.len(), 11, "expected 11 tool definitions");
    }

    #[test]
    fn list_sources_returns_counts() {
        let mut ctx = make_ctx(vec![ev("user_prompt"), ev("tool_call")]);
        let out = ctx.call("list_sources", &serde_json::json!({}));
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["sources"][0]["source"].as_str().unwrap(), "stub");
        assert_eq!(v["sources"][0]["sessions"].as_i64().unwrap(), 1);
    }

    #[test]
    fn list_projects_returns_project_row() {
        let mut ctx = make_ctx(vec![ev("user_prompt")]);
        let out = ctx.call("list_projects", &serde_json::json!({}));
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["projects"][0]["project"].as_str().unwrap(), "demo");
    }

    #[test]
    fn load_project_stats_returns_json_view() {
        let mut ctx = make_ctx(vec![ev("user_prompt")]);
        let args = serde_json::json!({"source": "stub", "project": "demo"});
        let out = ctx.call("load_project_stats", &args);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["project"].as_str().unwrap(), "demo");
        assert!(v.get("proficiency").is_some());
    }

    #[test]
    fn submit_narrative_stores_and_dedups() {
        let mut ctx = make_ctx(vec![ev("user_prompt")]);
        let args = serde_json::json!({
            "source": "stub",
            "project": "demo",
            "tier": "资深",
            "tier_evidence": "验证得分 0.6",
            "strengths": ["错误率低"],
        });
        let out1 = ctx.call("submit_narrative", &args);
        let v1: serde_json::Value = serde_json::from_str(&out1).unwrap();
        assert_eq!(v1["ok"].as_bool().unwrap(), true);
        // Second submit is rejected.
        let out2 = ctx.call("submit_narrative", &args);
        let v2: serde_json::Value = serde_json::from_str(&out2).unwrap();
        assert!(v2.get("error").is_some());
        // Stored narrative accessible.
        let stored = ctx.narratives.get(&("stub".into(), "demo".into())).unwrap();
        assert_eq!(stored.tier, "资深");
        assert_eq!(stored.strengths, vec!["错误率低".to_string()]);
    }

    #[test]
    fn submit_aggregate_stores_and_dedups() {
        let mut ctx = make_ctx(vec![]);
        let args = serde_json::json!({
            "growth_advice": ["建议 A"],
            "cross_project_patterns": ["模式 B"],
        });
        let out1 = ctx.call("submit_aggregate", &args);
        let v1: serde_json::Value = serde_json::from_str(&out1).unwrap();
        assert_eq!(v1["ok"].as_bool().unwrap(), true);
        assert!(ctx.aggregate_narrative.is_some());
        let agg = ctx.aggregate_narrative.as_ref().unwrap();
        assert_eq!(agg.growth_advice, vec!["建议 A".to_string()]);
        // Second submit rejected.
        let out2 = ctx.call("submit_aggregate", &args);
        let v2: serde_json::Value = serde_json::from_str(&out2).unwrap();
        assert!(v2.get("error").is_some());
    }

    #[test]
    fn unknown_tool_returns_error_json() {
        let mut ctx = make_ctx(vec![]);
        let out = ctx.call("nope", &serde_json::json!({}));
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert!(v["error"].as_str().unwrap().contains("unknown tool"));
    }

    #[test]
    fn peek_errors_respects_no_samples_gate() {
        let mut ctx = make_ctx(vec![ev("tool_result")]);
        ctx.no_samples = true;
        let args = serde_json::json!({"source": "stub", "project": "demo"});
        let out = ctx.call("peek_errors", &args);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert!(v.get("disabled").is_some());
    }
}
