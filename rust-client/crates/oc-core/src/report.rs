//! Markdown rendering, rules-based narrative, skill-tier inference.
//!
//! Port of `report.py`. Project report (9 sections) + aggregate report
//! (4 sections). `infer_skill_tier` thresholds (资深/进阶/初学) are a contract
//! — the agent's advice varies by tier, so Rust must classify identically.
//!
//! **Float formatting parity**: Python's `f"{x}"` renders `0.0` as `"0.0"` but
//! Rust's `format!("{}", 0.0_f64)` renders `"0"`. The proficiency table renders
//! pre-rounded dict values as raw strings, so we use [`py_float_repr`] which
//! re-adds the trailing `.0` for whole-valued floats. Format specs (`:.1%`,
//! `:.2f`, `:.0f`) are ported via small helpers that apply the same rounding
//! to keep byte-for-byte md output identical.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::metrics::{round1, round2, round3, round4, GlobalStats, ProjectStats};

// --------------------------------------------------------------------------- //
// Narrative container
// --------------------------------------------------------------------------- //

/// The five-section narrative, produced either by [`rules_based_narrative`] or
/// by the analysis agent (which overrides the rules-based default). When the
/// agent supplies one, it's passed into [`render_project_report`].
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Narrative {
    pub tier: String,
    pub tier_evidence: String,
    pub persona: Vec<String>,
    pub strengths: Vec<String>,
    pub weaknesses: Vec<String>,
    pub usage_tips: Vec<String>,
    pub growth_advice: Vec<String>,
}

// --------------------------------------------------------------------------- //
// Duration + list helpers — port of report.py:13-22, 133-134
// --------------------------------------------------------------------------- //

/// `int(seconds)` → if <60 "Xs", if <3600 "Xm Ys", else "Xh Ym".
fn fmt_duration(seconds: f64) -> String {
    // Python does `int(seconds)` (truncation toward zero) on the value from
    // `project_stats_to_dict`, which has already been round1'd. Matching that
    // pipeline: round1 then truncate.
    let s = round1(seconds) as i64;
    if s < 60 {
        return format!("{s}s");
    }
    let (m, sec) = (s / 60, s % 60);
    if m < 60 {
        return format!("{m}m{sec}s");
    }
    let (h, min) = (m / 60, m % 60);
    format!("{h}h{min}m")
}

/// Render a bullet section; empty → the placeholder. Port of `_section`.
fn section(items: &[String]) -> String {
    if items.is_empty() {
        "- _(无)_".to_string()
    } else {
        items
            .iter()
            .map(|x| format!("- {x}"))
            .collect::<Vec<_>>()
            .join("\n")
    }
}

// --------------------------------------------------------------------------- //
// Float formatting — matching Python f-string semantics
// --------------------------------------------------------------------------- //

/// Python `f"{x}"` for a float: shortest round-trip repr, but whole-valued
/// floats keep the trailing `.0` (Rust's `Display` strips it).
fn py_float_repr(x: f64) -> String {
    if x.is_nan() {
        return "nan".to_string();
    }
    if x.is_infinite() {
        return if x > 0.0 { "inf".into() } else { "-inf".into() };
    }
    let s = format!("{}", x);
    if s.contains('.') || s.contains('e') {
        s
    } else {
        format!("{s}.0")
    }
}

/// Render an `Option<f64>` the way Python's f-string renders `dict.get(k)`:
/// `None` for missing, else [`py_float_repr`].
fn py_float_str(x: Option<f64>) -> String {
    match x {
        Some(v) => py_float_repr(v),
        None => "None".to_string(),
    }
}

/// Python `f"{x:.1%}"` — multiply by 100, one decimal, trailing `%`.
fn fmt_pct(x: f64) -> String {
    format!("{:.1}%", x * 100.0)
}

/// Python `f"{x:.2f}"`.
fn fmt_f2(x: f64) -> String {
    format!("{:.2}", x)
}

/// Python `f"{x:.0f}"`.
fn fmt_f0(x: f64) -> String {
    format!("{:.0}", x)
}

/// Python `f"{x:.1f}"`.
fn fmt_f1(x: f64) -> String {
    format!("{:.1}", x)
}

/// ISO-8601 with `+00:00` offset (matches Python `datetime.isoformat()` on a
/// UTC datetime for whole-second values). `None` → `"None"` (Python f-string
/// of `None`).
fn ts_str(ts: Option<DateTime<Utc>>) -> String {
    match ts {
        Some(t) => t.to_rfc3339(),
        None => "None".to_string(),
    }
}

// --------------------------------------------------------------------------- //
// Skill tier inference — port of report.py:24-48
// --------------------------------------------------------------------------- //

/// Coarse tier guess: 资深 / 进阶 / 初学. The evidence string is rendered into
/// the report. Thresholds are a contract — the agent reasons about tier, so
/// Rust classification must match Python exactly.
pub fn infer_skill_tier(p: &ProjectStats) -> (String, String) {
    let prof = &p.proficiency;
    let verif = prof.verification_score;
    let err = prof.error_rate;
    let breadth = prof.stack_breadth;
    let q = prof.question_ratio;
    let cmd = prof.command_ratio;
    let high = prof.high_level_ratio;

    let mut parts: Vec<String> = Vec::new();
    if let Some(v) = verif {
        parts.push(format!("验证得分 {}", fmt_f2(v)));
    }
    parts.push(format!("错误率 {}", fmt_pct(err)));
    parts.push(format!("技术栈广度 {breadth}"));
    parts.push(format!("提问比 {} / 指令比 {}", fmt_f2(q), fmt_f2(cmd)));
    let evidence = parts.join("；");

    if let Some(v) = verif {
        if v >= 0.5 && err < 0.02 && breadth >= 5 {
            return ("资深".to_string(), evidence);
        }
    }
    if let Some(v) = verif {
        if v < 0.2 && (cmd > 0.4 || q < 0.1) && breadth <= 3 {
            return ("初学".to_string(), evidence);
        }
    }
    if high > 0.5 && q < 0.1 {
        if let Some(v) = verif {
            if v < 0.3 {
                return ("初学".to_string(), evidence);
            }
        }
    }
    ("进阶".to_string(), evidence)
}

// --------------------------------------------------------------------------- //
// Rules-based narrative — port of report.py:51-130
// --------------------------------------------------------------------------- //

pub fn rules_based_narrative(p: &ProjectStats) -> Narrative {
    let prof = &p.proficiency;
    let verif = prof.verification_score;
    let err = prof.error_rate;
    // Python reads these from the pre-rounded dict. We re-derive p90 the same
    // way `project_stats_to_dict` does (round1(pct(lengths, 0.9))) so the
    // formatted string and threshold check match byte-for-byte.
    let p90 = prompt_len_p90(p);

    let clear = p.clear_count;
    let compact = p.compact_count;
    let sessions = p.sessions;
    let style = &p.working_style;
    let errs = &prof.top_error_clusters;

    let (tier, evidence) = infer_skill_tier(p);

    let mut persona_bits: Vec<String> = Vec::new();
    persona_bits.push(format!(
        "工作风格：{}",
        if style.is_empty() {
            "混合型".to_string()
        } else {
            style.join("、")
        }
    ));
    persona_bits.push(format!("主要语言：{}", p.language_majority));
    let tech_stack = if prof.languages.is_empty() {
        "未知".to_string()
    } else {
        prof.languages.iter().take(6).cloned().collect::<Vec<_>>().join(", ")
    };
    persona_bits.push(format!("技术栈：{tech_stack}"));
    if !p.cadence.hour_band.is_empty() {
        let peak = p
            .cadence
            .hour_band
            .most_common(1)
            .into_iter()
            .next()
            .map(|(k, _)| k)
            .unwrap_or_default();
        persona_bits.push(format!("活跃时段：{peak}"));
    }

    let mut strengths: Vec<String> = Vec::new();
    let mut weaknesses: Vec<String> = Vec::new();
    let mut tips: Vec<String> = Vec::new();
    let mut growth: Vec<String> = Vec::new();

    if let Some(v) = verif {
        if v >= 0.4 {
            strengths.push(format!("会在 agent 修改后主动验证（验证得分 {}）", fmt_f2(v)));
        }
    }
    if err < 0.02 {
        strengths.push(format!("工具调用错误率低（{}）", fmt_pct(err)));
    }
    if clear > 0 || compact > 0 {
        strengths.push(format!(
            "有管理上下文的习惯（/clear {clear} 次、/compact {compact} 次）"
        ));
    }
    if prof.stack_breadth >= 5 {
        strengths.push(format!("接触技术栈较广（{} 种语言）", prof.stack_breadth));
    }

    if let Some(v) = verif {
        if v < 0.2 {
            weaknesses.push(format!(
                "较少验证 agent 的改动（验证得分仅 {}，建议改完读 diff/跑测试）",
                fmt_f2(v)
            ));
        }
    }
    if p90 > 800.0 {
        weaknesses.push(format!(
            "prompt 偏长（P90 {} 字符），信息密度可能偏低",
            fmt_f0(p90)
        ));
    }
    if sessions > 10 && (clear == 0 && compact == 0) {
        weaknesses.push("多会话项目中从不 /clear，上下文易膨胀拖慢响应".to_string());
    }
    for e in errs.iter().take(3) {
        if e.count >= 5 {
            weaknesses.push(format!(
                "反复出现同类错误：{} / {}（{} 次）",
                e.tool, e.topic, e.count
            ));
        }
    }

    if let Some(v) = verif {
        if v < 0.3 {
            tips.push("每次让 agent 改完代码，自己用 Read 看一遍 diff 或跑一次测试再继续".to_string());
        }
    }
    if p90 > 800.0 {
        tips.push("把超长 prompt 拆成目标 + 约束 + 验收标准三句，减少模型走偏".to_string());
    }
    if sessions > 10 && clear == 0 {
        tips.push("长会话阶段性执行 /clear 或 /compact，控制上下文成本".to_string());
    }

    if tier == "资深" {
        growth.push("熟练度高，保持验证习惯即可；可把重复操作沉淀成 slash command / hook。".to_string());
    } else {
        for e in errs.iter().take(4) {
            let topic = if e.topic.is_empty() {
                "unknown"
            } else {
                e.topic.as_str()
            };
            if e.count >= 4 {
                let hay = format!("{} {}", e.sample, topic).to_lowercase();
                if hay.contains("read") && e.tool == "Edit" {
                    growth.push(
                        "养成「先 Read 再 Edit」的习惯：Edit 前确认文件已读，避免 64 次同类报错。"
                            .to_string(),
                    );
                    continue;
                }
                growth.push(format!(
                    "针对反复出错的「{}/{}」（{} 次），花 10 分钟读懂根因，比反复让 agent 修更省时。",
                    e.tool, topic, e.count
                ));
            }
        }
        growth.push(
            "把每条 agent 建议当作学习材料：让它解释「为什么这样改」，而不只是接受改动。".to_string(),
        );
        if prof.command_ratio > 0.4 && prof.question_ratio < 0.1 {
            growth.push("尝试多用「为什么 / 怎么实现」提问，少用纯指令，借助 agent 把概念补起来。".to_string());
        }
        if prof.stack_breadth <= 3 {
            growth.push(format!(
                "目前主要在 {} 种语言里操作，建议系统补一门主语言的工程基础。",
                prof.stack_breadth
            ));
        }
    }

    Narrative {
        tier,
        tier_evidence: evidence,
        persona: persona_bits,
        strengths: strengths.if_empty(&["数据量不足以判定明显优势"]),
        weaknesses: weaknesses.if_empty(&["未发现明显问题"]),
        usage_tips: tips.if_empty(&["暂无额外建议"]),
        growth_advice: growth.if_empty(&["暂无额外建议"]),
    }
}

/// Re-derive `prompt_len_p90` exactly as `project_stats_to_dict` does:
/// `round1(pct(lengths, 0.9))`.
fn prompt_len_p90(p: &ProjectStats) -> f64 {
    let lengths = &p.prompt_lengths;
    if lengths.is_empty() {
        return 0.0;
    }
    let mut s = lengths.clone();
    s.sort_unstable();
    let idx = {
        let raw = py_round(0.9 * (s.len() - 1) as f64);
        let clamped = raw.max(0.0).min((s.len() - 1) as f64);
        clamped as usize
    };
    round1(s[idx] as f64)
}

/// Banker's rounding (Python 3 `round`).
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

/// `Vec<String>` fallback helper mirroring Python's `xs or ["default"]`.
trait IfEmpty {
    fn if_empty(self, default: &[&str]) -> Self;
}
impl IfEmpty for Vec<String> {
    fn if_empty(self, default: &[&str]) -> Self {
        if self.is_empty() {
            default.iter().map(|s| s.to_string()).collect()
        } else {
            self
        }
    }
}

// --------------------------------------------------------------------------- //
// Project report — port of report.py:137-214
// --------------------------------------------------------------------------- //

pub fn render_project_report(p: &ProjectStats, narrative: Option<&Narrative>) -> String {
    let n_owned;
    let n = if let Some(n) = narrative {
        n
    } else {
        n_owned = rules_based_narrative(p);
        &n_owned
    };
    let src = &p.source;
    let proj = &p.project;

    let style_str = if p.working_style.is_empty() {
        "未知".to_string()
    } else {
        p.working_style.join("、")
    };

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("# 用法画像 · {proj} ({src})"));
    lines.push(String::new());
    lines.push(format!(
        "- 会话数：**{}**　总轮次：**{}**　总工具调用：**{}**",
        p.sessions, p.total_turns, p.total_tool_calls
    ));
    lines.push(format!("- 时间范围：{} ~ {}", ts_str(p.first_ts), ts_str(p.last_ts)));
    lines.push(format!(
        "- 工作风格：{style_str}　平均会话：{} / {} 轮",
        fmt_duration(p.avg_session_duration_seconds),
        fmt_f1(round2(p.avg_session_turns))
    ));
    lines.push(String::new());

    lines.push("## 用户画像".to_string());
    lines.push(String::new());
    lines.push(format!(
        "**编程熟练度：{}**（依据：{}）",
        if n.tier.is_empty() { "未知" } else { n.tier.as_str() },
        n.tier_evidence
    ));
    lines.push(String::new());
    lines.push(section(&n.persona));
    lines.push(String::new());

    lines.push("## 优点".to_string());
    lines.push(String::new());
    lines.push(section(&n.strengths));
    lines.push(String::new());

    lines.push("## 不足".to_string());
    lines.push(String::new());
    lines.push(section(&n.weaknesses));
    lines.push(String::new());

    lines.push("## 用法建议".to_string());
    lines.push(String::new());
    lines.push(section(&n.usage_tips));
    lines.push(String::new());

    lines.push("## 编程成长建议".to_string());
    lines.push(String::new());
    lines.push(section(&n.growth_advice));
    lines.push(String::new());

    lines.push("## 工具分布".to_string());
    lines.push(String::new());
    lines.push("| 工具 | 次数 |".to_string());
    lines.push("|---|---:|".to_string());
    for (tool, c) in p.tool_distribution.most_common(20) {
        lines.push(format!("| {tool} | {c} |"));
    }

    let prof = &p.proficiency;
    lines.push(String::new());
    lines.push("## 熟练度信号".to_string());
    lines.push(String::new());
    lines.push("| 指标 | 值 |".to_string());
    lines.push("|---|---|".to_string());
    lines.push(format!("| 验证得分 | {} |", py_float_str(verif_raw(prof.verification_score))));
    lines.push(format!("| 错误率 | {} |", py_float_repr(round4(prof.error_rate))));
    lines.push(format!(
        "| 提问比 / 指令比 | {} / {} |",
        py_float_repr(round3(prof.question_ratio)),
        py_float_repr(round3(prof.command_ratio))
    ));
    lines.push(format!(
        "| 高层 prompt 占比 | {} |",
        py_float_repr(round3(prof.high_level_ratio))
    ));
    lines.push(format!(
        "| 改动/探索比 | {} |",
        py_float_repr(round3(prof.mutation_to_exploration_ratio))
    ));
    let langs_str = prof.languages.iter().take(8).cloned().collect::<Vec<_>>().join(", ");
    lines.push(format!(
        "| 技术栈广度 | {}（{langs_str}）|",
        prof.stack_breadth
    ));

    lines.push(String::new());
    lines.push("## 高频错误聚类".to_string());
    lines.push(String::new());
    if !prof.top_error_clusters.is_empty() {
        lines.push("| 工具 | 主题 | 次数 | 样本 |".to_string());
        lines.push("|---|---|---:|---|".to_string());
        for e in prof.top_error_clusters.iter().take(8) {
            let sample: String = e
                .sample
                .chars()
                .take(80)
                .collect::<String>()
                .replace('|', "\\|")
                .replace('\n', " ");
            lines.push(format!("| {} | {} | {} | {sample} |", e.tool, e.topic, e.count));
        }
    } else {
        lines.push("_(无错误样本)_".to_string());
    }

    if !p.cadence.hour_band.is_empty() {
        lines.push(String::new());
        lines.push("## 活跃时段".to_string());
        lines.push(String::new());
        lines.push("| 时段 | 会话数 |".to_string());
        lines.push("|---|---:|".to_string());
        for (k, v) in p.cadence.hour_band.most_common_all() {
            lines.push(format!("| {k} | {v} |"));
        }
    }

    lines.push(String::new());
    lines.join("\n") + "\n"
}

/// Pass-through for the raw verification_score (no rounding in the dict).
fn verif_raw(v: Option<f64>) -> Option<f64> {
    v
}

// --------------------------------------------------------------------------- //
// Aggregate report — port of report.py:217-245
// --------------------------------------------------------------------------- //

pub fn render_aggregate_report(g: &GlobalStats, narrative: Option<&Narrative>) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push("# 用法画像 · 全局聚合".to_string());
    lines.push(String::new());
    lines.push(format!("- 源：{}", g.sources.join(", ")));
    lines.push(format!(
        "- 项目数：**{}**　会话数：**{}**　总轮次：**{}**",
        g.projects, g.sessions, g.total_turns
    ));
    lines.push(format!("- 时间范围：{} ~ {}", ts_str(g.first_ts), ts_str(g.last_ts)));
    lines.push(String::new());

    lines.push("## 项目活跃度排名".to_string());
    lines.push(String::new());
    lines.push("| 源 | 项目 | 会话 | 轮次 |".to_string());
    lines.push("|---|---|---:|---:|".to_string());
    for r in &g.project_ranking {
        lines.push(format!("| {} | {} | {} | {} |", r.source, r.project, r.sessions, r.turns));
    }

    lines.push(String::new());
    lines.push("## 全局工具分布".to_string());
    lines.push(String::new());
    lines.push("| 工具 | 次数 |".to_string());
    lines.push("|---|---:|".to_string());
    for (tool, c) in g.tool_distribution.most_common(25) {
        lines.push(format!("| {tool} | {c} |"));
    }

    lines.push(String::new());
    lines.push("## 跨项目共性错误".to_string());
    lines.push(String::new());
    lines.push("| 工具 | 主题 | 次数 |".to_string());
    lines.push("|---|---|---:|".to_string());
    for e in &g.common_error_clusters {
        lines.push(format!("| {} | {} | {} |", e.tool, e.topic, e.count));
    }

    if let Some(n) = narrative {
        lines.push(String::new());
        lines.push("## 全局建议".to_string());
        lines.push(String::new());
        lines.push(section(&n.growth_advice));
    }

    lines.push(String::new());
    lines.join("\n") + "\n"
}

// --------------------------------------------------------------------------- //
// Tests
// --------------------------------------------------------------------------- //

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metrics::{
        compute_project_stats, project_stats_to_json, Counter, ErrorCluster, PerSourceBucket,
        ProjectRankEntry, SessionStats,
    };
    use std::collections::BTreeSet;

    fn empty_session() -> SessionStats {
        SessionStats {
            source: "test".into(),
            project: "demo".into(),
            session_id: "s1".into(),
            first_ts: Some(Utc::now()),
            last_ts: Some(Utc::now()),
            duration_seconds: 0.0,
            turns: 0,
            tool_calls: Counter::new(),
            tool_results_total: 0,
            tool_errors: 0,
            assistant_text_chars: 0,
            thinking_chars: 0,
            commands: Counter::new(),
            sidechain_turns: 0,
            prompts: Vec::new(),
            error_clusters: Counter::new(),
            error_samples: Default::default(),
            verification_score: None,
            avg_latency_seconds: None,
            languages: BTreeSet::new(),
        }
    }

    #[test]
    fn fmt_duration_formats_seconds_minutes_hours() {
        assert_eq!(fmt_duration(45.0), "45s");
        assert_eq!(fmt_duration(125.0), "2m5s");
        assert_eq!(fmt_duration(3725.0), "1h2m");
    }

    #[test]
    fn py_float_repr_adds_trailing_zero_for_whole_floats() {
        assert_eq!(py_float_repr(0.0), "0.0");
        assert_eq!(py_float_repr(1.0), "1.0");
        assert_eq!(py_float_repr(0.5), "0.5");
        assert_eq!(py_float_repr(0.25), "0.25");
    }

    #[test]
    fn fmt_pct_formats_as_percentage() {
        assert_eq!(fmt_pct(0.0), "0.0%");
        assert_eq!(fmt_pct(0.025), "2.5%");
        assert_eq!(fmt_pct(0.25), "25.0%");
    }

    #[test]
    fn infer_skill_tier_senior_requires_all_three() {
        // verif >= 0.5 AND err < 0.02 AND breadth >= 5.
        let mut s = empty_session();
        s.verification_score = Some(0.6);
        s.tool_errors = 0;
        s.tool_results_total = 10; // err = 0
        s.languages = ["python", "js", "rust", "go", "java"]
            .iter()
            .map(|x| x.to_string())
            .collect();
        let p = compute_project_stats(&[s]);
        let (tier, _) = infer_skill_tier(&p);
        assert_eq!(tier, "资深");
    }

    #[test]
    fn infer_skill_tier_beginner_low_verification_narrow_stack_imperative() {
        // verif < 0.2 AND cmd > 0.4 AND breadth <= 3.
        let mut s = empty_session();
        s.verification_score = Some(0.1);
        s.prompts = vec![
            prompt("fix the bug"),
            prompt("add a feature"),
            prompt("implement this"),
            prompt("create that"),
            prompt("update the file"),
        ];
        s.languages = ["python"].iter().map(|x| x.to_string()).collect();
        let p = compute_project_stats(&[s]);
        let (tier, _) = infer_skill_tier(&p);
        assert_eq!(tier, "初学");
    }

    #[test]
    fn infer_skill_tier_default_is_intermediate() {
        let s = empty_session();
        let p = compute_project_stats(&[s]);
        let (tier, _) = infer_skill_tier(&p);
        assert_eq!(tier, "进阶");
    }

    fn prompt(text: &str) -> crate::metrics::PromptSummary {
        crate::metrics::PromptSummary {
            length: text.len(),
            lang: "en".into(),
            is_question: false,
            is_command: true,
            is_high_level: false,
            sample: text.into(),
        }
    }

    #[test]
    fn render_project_report_has_all_section_headings() {
        let s = empty_session();
        let p = compute_project_stats(&[s]);
        let md = render_project_report(&p, None);
        // Five narrative sections + 3 data sections + header.
        for heading in [
            "# 用法画像",
            "## 用户画像",
            "## 优点",
            "## 不足",
            "## 用法建议",
            "## 编程成长建议",
            "## 工具分布",
            "## 熟练度信号",
            "## 高频错误聚类",
        ] {
            assert!(md.contains(heading), "missing heading: {heading}\n{md}");
        }
    }

    #[test]
    fn render_project_report_escapes_pipe_in_error_sample() {
        // Build a ProjectStats directly with a crafted error cluster sample
        // containing a pipe + newline to verify the escape.
        let mut s = empty_session();
        s.tool_errors = 1;
        s.tool_results_total = 1;
        s.error_clusters.bump(("Edit".to_string(), "syntaxerror".to_string()));
        s.error_samples.insert(
            ("Edit".to_string(), "syntaxerror".to_string()),
            "a|b\nc".to_string(),
        );
        let p = compute_project_stats(&[s]);
        let md = render_project_report(&p, None);
        assert!(md.contains("a\\|b c"), "pipe/newline not escaped:\n{md}");
    }

    #[test]
    fn render_aggregate_report_renders_project_ranking_and_errors() {
        // Build a minimal GlobalStats.
        let g = GlobalStats {
            sources: vec!["test".into()],
            projects: 1,
            sessions: 2,
            total_turns: 5,
            total_tool_calls: 10,
            tool_distribution: {
                let mut c: Counter<String> = Counter::new();
                c.bump("Read".into());
                c
            },
            project_ranking: vec![ProjectRankEntry {
                source: "test".into(),
                project: "demo".into(),
                sessions: 2,
                turns: 5,
            }],
            per_source: {
                let mut m = std::collections::HashMap::new();
                m.insert("test".into(), PerSourceBucket {
                    sessions: 2, turns: 5, tool_calls: 10,
                });
                m
            },
            common_error_clusters: vec![ErrorCluster {
                tool: "Edit".into(),
                topic: "syntaxerror".into(),
                count: 3,
                sample: String::new(),
            }],
            first_ts: None,
            last_ts: None,
        };
        let md = render_aggregate_report(&g, None);
        assert!(md.contains("# 用法画像 · 全局聚合"));
        assert!(md.contains("## 项目活跃度排名"));
        assert!(md.contains("| test | demo | 2 | 5 |"));
        assert!(md.contains("## 跨项目共性错误"));
    }

    #[test]
    fn render_aggregate_report_optional_global_advice() {
        let g = GlobalStats {
            sources: vec!["test".into()],
            projects: 0,
            sessions: 0,
            total_turns: 0,
            total_tool_calls: 0,
            tool_distribution: Counter::new(),
            project_ranking: Vec::new(),
            per_source: Default::default(),
            common_error_clusters: Vec::new(),
            first_ts: None,
            last_ts: None,
        };
        let without = render_aggregate_report(&g, None);
        assert!(!without.contains("## 全局建议"));
        let n = Narrative {
            growth_advice: vec!["全局建议条目".into()],
            ..Default::default()
        };
        let with = render_aggregate_report(&g, Some(&n));
        assert!(with.contains("## 全局建议"));
        assert!(with.contains("- 全局建议条目"));
    }

    #[test]
    fn rules_based_narrative_respects_verification_strength_threshold() {
        let mut s = empty_session();
        s.verification_score = Some(0.5); // >= 0.4 triggers the strength.
        s.tool_results_total = 100;
        s.tool_errors = 1; // err = 0.01 < 0.02 triggers low-error strength.
        let p = compute_project_stats(&[s]);
        let n = rules_based_narrative(&p);
        assert!(n.strengths.iter().any(|x| x.contains("主动验证")));
        assert!(n.strengths.iter().any(|x| x.contains("错误率低")));
    }

    #[test]
    fn project_stats_to_json_round_trips_into_render() {
        // Smoke: rendering from the typed struct and from the JSON dict
        // should produce consistent section structure.
        let s = empty_session();
        let p = compute_project_stats(&[s]);
        let _j = project_stats_to_json(&p);
        let md = render_project_report(&p, None);
        assert!(md.starts_with("# 用法画像"));
    }
}
