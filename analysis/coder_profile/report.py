"""Markdown report rendering + rules-based narrative fallback.

When the analysis agent is unavailable (no API key / failure), the rules-based
narrative here produces a usable report so the tool always emits output. The
agent's narrative, when present, overrides the rules-based one.
"""

from __future__ import annotations

from typing import Optional


def _fmt_duration(seconds: float) -> str:
    s = int(seconds)
    if s < 60:
        return f"{s}s"
    m, s = divmod(s, 60)
    if m < 60:
        return f"{m}m{s}s"
    h, m = divmod(m, 60)
    return f"{h}h{m}m"


def infer_skill_tier(stats: dict) -> tuple[str, str]:
    """Coarse tier guess for the rules-based fallback. Returns (tier, evidence)."""
    prof = stats.get("proficiency", {})
    verif = prof.get("verification_score")
    err = prof.get("error_rate", 0) or 0
    breadth = prof.get("stack_breadth", 0) or 0
    q = prof.get("question_ratio", 0) or 0
    cmd = prof.get("command_ratio", 0) or 0
    high = prof.get("high_level_ratio", 0) or 0

    parts = []
    if verif is not None:
        parts.append(f"验证得分 {verif:.2f}")
    parts.append(f"错误率 {err:.1%}")
    parts.append(f"技术栈广度 {breadth}")
    parts.append(f"提问比 {q:.2f}/指令比 {cmd:.2f}")
    evidence = "；".join(parts)

    if verif is not None and verif >= 0.5 and err < 0.02 and breadth >= 5:
        return "资深", evidence
    if (verif is not None and verif < 0.2) and (cmd > 0.4 or q < 0.1) and breadth <= 3:
        return "初学", evidence
    if high > 0.5 and q < 0.1 and verif is not None and verif < 0.3:
        return "初学", evidence
    return "进阶", evidence


def rules_based_narrative(stats: dict) -> dict:
    """Generate the five-section narrative from thresholds (no LLM)."""
    prof = stats.get("proficiency", {}) or {}
    verif = prof.get("verification_score")
    err = prof.get("error_rate", 0) or 0
    p90 = stats.get("prompt_len_p90", 0) or 0
    clear = stats.get("clear_count", 0)
    compact = stats.get("compact_count", 0)
    sessions = stats.get("sessions", 0)
    style = stats.get("working_style", [])
    errs = prof.get("top_error_clusters", []) or []

    tier, evidence = infer_skill_tier(stats)
    persona_bits = [
        f"工作风格：{'、'.join(style) if style else '混合型'}",
        f"主要语言：{stats.get('language_majority', '未知')}",
        f"技术栈：{', '.join(prof.get('languages', [])[:6]) or '未知'}",
    ]
    cad = stats.get("cadence", {}) or {}
    hb = cad.get("hour_band", {})
    if hb:
        peak = max(hb, key=lambda k: hb[k]) if hb else ""
        persona_bits.append(f"活跃时段：{peak}")

    strengths, weaknesses, tips, growth = [], [], [], []

    if verif is not None and verif >= 0.4:
        strengths.append(f"会在 agent 修改后主动验证（验证得分 {verif:.2f}）")
    if err < 0.02:
        strengths.append(f"工具调用错误率低（{err:.1%}）")
    if clear or compact:
        strengths.append(f"有管理上下文的习惯（/clear {clear} 次、/compact {compact} 次）")
    if prof.get("stack_breadth", 0) >= 5:
        strengths.append(f"接触技术栈较广（{prof.get('stack_breadth')} 种语言）")

    if verif is not None and verif < 0.2:
        weaknesses.append(f"较少验证 agent 的改动（验证得分仅 {verif:.2f}，建议改完读 diff/跑测试）")
    if p90 > 800:
        weaknesses.append(f"prompt 偏长（P90 {p90:.0f} 字符），信息密度可能偏低")
    if sessions > 10 and not (clear or compact):
        weaknesses.append("多会话项目中从不 /clear，上下文易膨胀拖慢响应")
    for e in errs[:3]:
        if e.get("count", 0) >= 5:
            weaknesses.append(
                f"反复出现同类错误：{e.get('tool')} / {e.get('topic')}（{e.get('count')} 次）"
            )

    if verif is not None and verif < 0.3:
        tips.append("每次让 agent 改完代码，自己用 Read 看一遍 diff 或跑一次测试再继续")
    if p90 > 800:
        tips.append("把超长 prompt 拆成目标 + 约束 + 验收标准三句，减少模型走偏")
    if sessions > 10 and not clear:
        tips.append("长会话阶段性执行 /clear 或 /compact，控制上下文成本")

    # Growth advice scales with tier.
    if tier == "资深":
        growth.append("熟练度高，保持验证习惯即可；可把重复操作沉淀成 slash command / hook。")
    else:
        for e in errs[:4]:
            topic = e.get("topic") or "unknown"
            if e.get("count", 0) >= 4:
                if "read" in (e.get("sample", "") + topic).lower() and e.get("tool") == "Edit":
                    growth.append("养成「先 Read 再 Edit」的习惯：Edit 前确认文件已读，避免 64 次同类报错。")
                    continue
                growth.append(f"针对反复出错的「{e.get('tool')}/{topic}」（{e.get('count')} 次），花 10 分钟读懂根因，比反复让 agent 修更省时。")
        growth.append("把每条 agent 建议当作学习材料：让它解释「为什么这样改」，而不只是接受改动。")
        if prof.get("command_ratio", 0) > 0.4 and prof.get("question_ratio", 0) < 0.1:
            growth.append("尝试多用「为什么 / 怎么实现」提问，少用纯指令，借助 agent 把概念补起来。")
        if prof.get("stack_breadth", 0) <= 3:
            growth.append(f"目前主要在 {prof.get('stack_breadth')} 种语言里操作，建议系统补一门主语言的工程基础。")

    return {
        "tier": tier,
        "tier_evidence": evidence,
        "persona": persona_bits,
        "strengths": strengths or ["数据量不足以判定明显优势"],
        "weaknesses": weaknesses or ["未发现明显问题"],
        "usage_tips": tips or ["暂无额外建议"],
        "growth_advice": growth or ["暂无额外建议"],
    }


def _section(items: list[str]) -> str:
    return "\n".join(f"- {x}" for x in items) if items else "- _(无)_"


def render_project_report(stats: dict, narrative: Optional[dict] = None) -> str:
    n = narrative or rules_based_narrative(stats)
    src = stats.get("source", "?")
    proj = stats.get("project", "?")
    lines = [
        f"# 用法画像 · {proj} ({src})",
        "",
        f"- 会话数：**{stats.get('sessions', 0)}**　总轮次：**{stats.get('total_turns', 0)}**"
        f"　总工具调用：**{stats.get('total_tool_calls', 0)}**",
        f"- 时间范围：{stats.get('first_ts')} ~ {stats.get('last_ts')}",
        f"- 工作风格：{'、'.join(stats.get('working_style', []) or ['未知'])}"
        f"　平均会话：{_fmt_duration(stats.get('avg_session_duration_seconds', 0))}"
        f" / {stats.get('avg_session_turns', 0):.1f} 轮",
        "",
        "## 用户画像",
        "",
        f"**编程熟练度：{n.get('tier', '未知')}**（依据：{n.get('tier_evidence', '')}）",
        "",
        _section(n.get("persona", [])),
        "",
        "## 优点",
        "",
        _section(n.get("strengths", [])),
        "",
        "## 不足",
        "",
        _section(n.get("weaknesses", [])),
        "",
        "## 用法建议",
        "",
        _section(n.get("usage_tips", [])),
        "",
        "## 编程成长建议",
        "",
        _section(n.get("growth_advice", [])),
        "",
        "## 工具分布",
        "",
        "| 工具 | 次数 |",
        "|---|---:|",
    ]
    for tool, c in (stats.get("tool_distribution", {}) or {}).items():
        lines.append(f"| {tool} | {c} |")

    prof = stats.get("proficiency", {}) or {}
    lines += [
        "",
        "## 熟练度信号",
        "",
        "| 指标 | 值 |",
        "|---|---|",
        f"| 验证得分 | {prof.get('verification_score')} |",
        f"| 错误率 | {prof.get('error_rate')} |",
        f"| 提问比 / 指令比 | {prof.get('question_ratio')} / {prof.get('command_ratio')} |",
        f"| 高层 prompt 占比 | {prof.get('high_level_ratio')} |",
        f"| 改动/探索比 | {prof.get('mutation_to_exploration_ratio')} |",
        f"| 技术栈广度 | {prof.get('stack_breadth')}（{', '.join(prof.get('languages', [])[:8])}）|",
        "",
        "## 高频错误聚类",
        "",
    ]
    errs = prof.get("top_error_clusters", []) or []
    if errs:
        lines += ["| 工具 | 主题 | 次数 | 样本 |", "|---|---|---:|---|"]
        for e in errs[:8]:
            sample = (e.get("sample", "") or "")[:80].replace("|", "\\|").replace("\n", " ")
            lines.append(f"| {e.get('tool')} | {e.get('topic')} | {e.get('count')} | {sample} |")
    else:
        lines.append("_(无错误样本)_")

    cad = stats.get("cadence", {}) or {}
    if cad.get("hour_band"):
        lines += ["", "## 活跃时段", ""]
        lines.append("| 时段 | 会话数 |"); lines.append("|---|---:|")
        for k, v in cad["hour_band"].items():
            lines.append(f"| {k} | {v} |")

    return "\n".join(lines) + "\n"


def render_aggregate_report(gstats: dict, narrative: Optional[dict] = None) -> str:
    lines = [
        "# 用法画像 · 全局聚合",
        "",
        f"- 源：{', '.join(gstats.get('sources', []) or [])}",
        f"- 项目数：**{gstats.get('projects', 0)}**　会话数：**{gstats.get('sessions', 0)}**"
        f"　总轮次：**{gstats.get('total_turns', 0)}**",
        f"- 时间范围：{gstats.get('first_ts')} ~ {gstats.get('last_ts')}",
        "",
        "## 项目活跃度排名",
        "",
        "| 源 | 项目 | 会话 | 轮次 |",
        "|---|---|---:|---:|",
    ]
    for r in gstats.get("project_ranking", []) or []:
        lines.append(f"| {r.get('source')} | {r.get('project')} | {r.get('sessions')} | {r.get('turns')} |")

    lines += ["", "## 全局工具分布", "", "| 工具 | 次数 |", "|---|---:|"]
    for tool, c in (gstats.get("tool_distribution", {}) or {}).items():
        lines.append(f"| {tool} | {c} |")

    lines += ["", "## 跨项目共性错误", "", "| 工具 | 主题 | 次数 |", "|---|---|---:|"]
    for e in gstats.get("common_error_clusters", []) or []:
        lines.append(f"| {e.get('tool')} | {e.get('topic')} | {e.get('count')} |")

    if narrative:
        lines += ["", "## 全局建议", "", _section(narrative.get("growth_advice", []))]

    return "\n".join(lines) + "\n"
