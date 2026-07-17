/**
 * Ported from analysis/coder_profile/report.py:
 *   - _fmt_duration (lines 13-21)
 *   - _section (lines 133-134)
 *   - infer_skill_tier (lines 24-48)
 *   - rules_based_narrative (lines 51-130)
 *   - render_project_report (lines 137-205)
 *   - render_aggregate_report (lines 208-245)
 *
 * Single-argument rules_based_narrative(stats) — takes the output of
 * projectStatsToDict (NOT a separate global dict). This was mislabeled in
 * the original plan as two-argument; the Python original is single-arg.
 *
 * Faithful port including the hardcoded "64 次同类报错" literal in the
 * Read-before-Edit growth heuristic — see report.py:104.
 */

// ─── _fmt_duration (report.py:13-21) ─────────────────────────────────────
//
// "<60s" → "Ns"; "<60m" → "MmSs"; else "HhMm".
export function fmtDuration(seconds: number): string {
  let s = Math.trunc(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  s = s % 60;
  if (m < 60) return `${m}m${s}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h${mm}m`;
}

// ─── _section (report.py:133-134) ────────────────────────────────────────
export function section(items: string[] | null | undefined): string {
  if (!items || items.length === 0) return '- _(无)_';
  return items.map((x) => `- ${x}`).join('\n');
}

// ─── infer_skill_tier (report.py:24-48) ──────────────────────────────────
//
// Three-band threshold. Evaluated in order — first match wins:
//   1. 资深:   verif >= 0.5 AND err < 0.02 AND breadth >= 5
//   2. 初学 A: verif < 0.2 AND (cmd > 0.4 OR q < 0.1) AND breadth <= 3
//   3. 初学 B: high > 0.5 AND q < 0.1 AND verif < 0.3
//   4. fallback: 进阶
export function inferSkillTier(stats: Record<string, unknown>): { tier: string; evidence: string } {
  const prof = (stats['proficiency'] ?? {}) as Record<string, unknown>;
  const verif = prof['verification_score'] as number | null | undefined;
  const err = (prof['error_rate'] as number | undefined) ?? 0;
  const breadth = (prof['stack_breadth'] as number | undefined) ?? 0;
  const q = (prof['question_ratio'] as number | undefined) ?? 0;
  const cmd = (prof['command_ratio'] as number | undefined) ?? 0;
  const high = (prof['high_level_ratio'] as number | undefined) ?? 0;

  const parts: string[] = [];
  if (verif !== null && verif !== undefined) {
    parts.push(`验证得分 ${verif.toFixed(2)}`);
  }
  parts.push(`错误率 ${pctFmt(err)}`);
  parts.push(`技术栈广度 ${breadth}`);
  parts.push(`提问比 ${q.toFixed(2)}/指令比 ${cmd.toFixed(2)}`);
  const evidence = parts.join('；');

  if (verif !== null && verif !== undefined && verif >= 0.5 && err < 0.02 && breadth >= 5) {
    return { tier: '资深', evidence };
  }
  if (
    verif !== null && verif !== undefined && verif < 0.2 &&
    (cmd > 0.4 || q < 0.1) && breadth <= 3
  ) {
    return { tier: '初学', evidence };
  }
  if (high > 0.5 && q < 0.1 && verif !== null && verif !== undefined && verif < 0.3) {
    return { tier: '初学', evidence };
  }
  return { tier: '进阶', evidence };
}

// Python: f"{err:.1%}" — percentage with 1 decimal place.
function pctFmt(x: number): string {
  return `${(x * 100).toFixed(1)}%`;
}

// ─── rules_based_narrative (report.py:51-130) ────────────────────────────
export interface Narrative {
  tier: string;
  tier_evidence: string;
  persona: string[];
  strengths: string[];
  weaknesses: string[];
  usage_tips: string[];
  growth_advice: string[];
}

export function rulesBasedNarrative(stats: Record<string, unknown>): Narrative {
  const prof = (stats['proficiency'] ?? {}) as Record<string, unknown>;
  const verif = prof['verification_score'] as number | null | undefined;
  const err = (prof['error_rate'] as number | undefined) ?? 0;
  const p90 = (stats['prompt_len_p90'] as number | undefined) ?? 0;
  const clear = (stats['clear_count'] as number | undefined) ?? 0;
  const compact = (stats['compact_count'] as number | undefined) ?? 0;
  const sessions = (stats['sessions'] as number | undefined) ?? 0;
  const style = (stats['working_style'] as string[] | undefined) ?? [];
  const errs = (prof['top_error_clusters'] as Array<Record<string, unknown>> | undefined) ?? [];

  const { tier, evidence } = inferSkillTier(stats);

  const personaBits: string[] = [
    `工作风格：${style.length > 0 ? style.join('、') : '混合型'}`,
    `主要语言：${(stats['language_majority'] as string | undefined) ?? '未知'}`,
    `技术栈：${(prof['languages'] as string[] | undefined)?.slice(0, 6).join(', ') || '未知'}`,
  ];
  const cad = (stats['cadence'] ?? {}) as Record<string, unknown>;
  const hb = (cad['hour_band'] ?? {}) as Record<string, number>;
  if (hb && Object.keys(hb).length > 0) {
    let peak = '';
    let peakCount = -1;
    for (const [k, v] of Object.entries(hb)) {
      if (v > peakCount) {
        peak = k;
        peakCount = v;
      }
    }
    personaBits.push(`活跃时段：${peak}`);
  }

  const strengths: string[] = [];
  const weaknesses: string[] = [];
  const tips: string[] = [];
  const growth: string[] = [];

  if (verif !== null && verif !== undefined && verif >= 0.4) {
    strengths.push(`会在 agent 修改后主动验证（验证得分 ${verif.toFixed(2)}）`);
  }
  if (err < 0.02) {
    strengths.push(`工具调用错误率低（${pctFmt(err)}）`);
  }
  if (clear || compact) {
    strengths.push(`有管理上下文的习惯（/clear ${clear} 次、/compact ${compact} 次）`);
  }
  if (((prof['stack_breadth'] as number | undefined) ?? 0) >= 5) {
    strengths.push(`接触技术栈较广（${prof['stack_breadth']} 种语言）`);
  }

  if (verif !== null && verif !== undefined && verif < 0.2) {
    weaknesses.push(`较少验证 agent 的改动（验证得分仅 ${verif.toFixed(2)}，建议改完读 diff/跑测试）`);
  }
  if (p90 > 800) {
    weaknesses.push(`prompt 偏长（P90 ${p90.toFixed(0)} 字符），信息密度可能偏低`);
  }
  if (sessions > 10 && !(clear || compact)) {
    weaknesses.push('多会话项目中从不 /clear，上下文易膨胀拖慢响应');
  }
  for (const e of errs.slice(0, 3)) {
    const count = (e['count'] as number | undefined) ?? 0;
    if (count >= 5) {
      weaknesses.push(
        `反复出现同类错误：${e['tool']} / ${e['topic']}（${count} 次）`,
      );
    }
  }

  if (verif !== null && verif !== undefined && verif < 0.3) {
    tips.push('每次让 agent 改完代码，自己用 Read 看一遍 diff 或跑一次测试再继续');
  }
  if (p90 > 800) {
    tips.push('把超长 prompt 拆成目标 + 约束 + 验收标准三句，减少模型走偏');
  }
  if (sessions > 10 && !clear) {
    tips.push('长会话阶段性执行 /clear 或 /compact，控制上下文成本');
  }

  // Growth advice scales with tier.
  if (tier === '资深') {
    growth.push('熟练度高，保持验证习惯即可；可把重复操作沉淀成 slash command / hook。');
  } else {
    for (const e of errs.slice(0, 4)) {
      const topic = ((e['topic'] as string | undefined) ?? 'unknown');
      const count = (e['count'] as number | undefined) ?? 0;
      if (count >= 4) {
        const sampleStr = ((e['sample'] as string | undefined) ?? '') + topic;
        if (sampleStr.toLowerCase().includes('read') && e['tool'] === 'Edit') {
          growth.push('养成「先 Read 再 Edit」的习惯：Edit 前确认文件已读，避免 64 次同类报错。');
          continue;
        }
        growth.push(`针对反复出错的「${e['tool']}/${topic}」（${count} 次），花 10 分钟读懂根因，比反复让 agent 修更省时。`);
      }
    }
    growth.push('把每条 agent 建议当作学习材料：让它解释「为什么这样改」，而不只是接受改动。');
    if (((prof['command_ratio'] as number | undefined) ?? 0) > 0.4 &&
        ((prof['question_ratio'] as number | undefined) ?? 0) < 0.1) {
      growth.push('尝试多用「为什么 / 怎么实现」提问，少用纯指令，借助 agent 把概念补起来。');
    }
    if (((prof['stack_breadth'] as number | undefined) ?? 0) <= 3) {
      growth.push(`目前主要在 ${prof['stack_breadth']} 种语言里操作，建议系统补一门主语言的工程基础。`);
    }
  }

  return {
    tier,
    tier_evidence: evidence,
    persona: personaBits,
    strengths: strengths.length > 0 ? strengths : ['数据量不足以判定明显优势'],
    weaknesses: weaknesses.length > 0 ? weaknesses : ['未发现明显问题'],
    usage_tips: tips.length > 0 ? tips : ['暂无额外建议'],
    growth_advice: growth.length > 0 ? growth : ['暂无额外建议'],
  };
}

// ─── render_project_report (report.py:137-205) ───────────────────────────
export function renderProjectReport(
  stats: Record<string, unknown>,
  narrative: Narrative | null = null,
): string {
  const n = narrative ?? rulesBasedNarrative(stats);
  const src = (stats['source'] as string | undefined) ?? '?';
  const proj = (stats['project'] as string | undefined) ?? '?';
  const lines: string[] = [
    `# 用法画像 · ${proj} (${src})`,
    '',
    `- 会话数：**${stats['sessions'] ?? 0}**　总轮次：**${stats['total_turns'] ?? 0}**` +
      `　总工具调用：**${stats['total_tool_calls'] ?? 0}**`,
    `- 时间范围：${stats['first_ts'] ?? ''} ~ ${stats['last_ts'] ?? ''}`,
    `- 工作风格：${(((stats['working_style'] as string[] | undefined) ?? []).length > 0
      ? (stats['working_style'] as string[]).join('、')
      : '未知')}` +
      `　平均会话：${fmtDuration((stats['avg_session_duration_seconds'] as number | undefined) ?? 0)}` +
      ` / ${(((stats['avg_session_turns'] as number | undefined) ?? 0)).toFixed(1)} 轮`,
    '',
    '## 用户画像',
    '',
    `**编程熟练度：${n.tier}**（依据：${n.tier_evidence}）`,
    '',
    section(n.persona),
    '',
    '## 优点',
    '',
    section(n.strengths),
    '',
    '## 不足',
    '',
    section(n.weaknesses),
    '',
    '## 用法建议',
    '',
    section(n.usage_tips),
    '',
    '## 编程成长建议',
    '',
    section(n.growth_advice),
    '',
    '## 工具分布',
    '',
    '| 工具 | 次数 |',
    '|---|---:|',
  ];
  const toolDist = (stats['tool_distribution'] ?? {}) as Record<string, number>;
  for (const [tool, c] of Object.entries(toolDist)) {
    lines.push(`| ${tool} | ${c} |`);
  }

  const prof = (stats['proficiency'] ?? {}) as Record<string, unknown>;
  lines.push(
    '',
    '## 熟练度信号',
    '',
    '| 指标 | 值 |',
    '|---|---|',
    `| 验证得分 | ${prof['verification_score'] ?? ''} |`,
    `| 错误率 | ${prof['error_rate'] ?? ''} |`,
    `| 提问比 / 指令比 | ${prof['question_ratio'] ?? ''} / ${prof['command_ratio'] ?? ''} |`,
    `| 高层 prompt 占比 | ${prof['high_level_ratio'] ?? ''} |`,
    `| 改动/探索比 | ${prof['mutation_to_exploration_ratio'] ?? ''} |`,
    `| 技术栈广度 | ${prof['stack_breadth']}（${((prof['languages'] as string[] | undefined) ?? []).slice(0, 8).join(', ')}）|`,
    '',
    '## 高频错误聚类',
    '',
  );
  const errs = (prof['top_error_clusters'] ?? []) as Array<Record<string, unknown>>;
  if (errs.length > 0) {
    lines.push('| 工具 | 主题 | 次数 | 样本 |', '|---|---|---:|---|');
    for (const e of errs.slice(0, 8)) {
      const sample = (((e['sample'] as string | undefined) ?? '').slice(0, 80))
        .replace(/\|/g, '\\|')
        .replace(/\n/g, ' ');
      lines.push(`| ${e['tool']} | ${e['topic']} | ${e['count']} | ${sample} |`);
    }
  } else {
    lines.push('_(无错误样本)_');
  }

  const cad = (stats['cadence'] ?? {}) as Record<string, unknown>;
  const hourBand = (cad['hour_band'] ?? {}) as Record<string, number>;
  if (hourBand && Object.keys(hourBand).length > 0) {
    lines.push('', '## 活跃时段', '');
    lines.push('| 时段 | 会话数 |');
    lines.push('|---|---:|');
    for (const [k, v] of Object.entries(hourBand)) {
      lines.push(`| ${k} | ${v} |`);
    }
  }

  return lines.join('\n') + '\n';
}

// ─── render_aggregate_report (report.py:208-245) ─────────────────────────
export function renderAggregateReport(
  gstats: Record<string, unknown>,
  narrative: Record<string, unknown> | null = null,
): string {
  const lines: string[] = [
    '# 用法画像 · 全局聚合',
    '',
    `- 源：${(((gstats['sources'] as string[] | undefined) ?? []).join(', '))}`,
    `- 项目数：**${gstats['projects'] ?? 0}**　会话数：**${gstats['sessions'] ?? 0}**` +
      `　总轮次：**${gstats['total_turns'] ?? 0}**`,
    `- 时间范围：${gstats['first_ts'] ?? ''} ~ ${gstats['last_ts'] ?? ''}`,
    '',
    '## 项目活跃度排名',
    '',
    '| 源 | 项目 | 会话 | 轮次 |',
    '|---|---|---:|---:|',
  ];
  const ranking = (gstats['project_ranking'] ?? []) as Array<Record<string, unknown>>;
  for (const r of ranking) {
    lines.push(`| ${r['source']} | ${r['project']} | ${r['sessions']} | ${r['turns']} |`);
  }

  lines.push('', '## 全局工具分布', '', '| 工具 | 次数 |', '|---|---:|');
  const toolDist = (gstats['tool_distribution'] ?? {}) as Record<string, number>;
  for (const [tool, c] of Object.entries(toolDist)) {
    lines.push(`| ${tool} | ${c} |`);
  }

  lines.push('', '## 跨项目共性错误', '', '| 工具 | 主题 | 次数 |', '|---|---|---:|');
  const errs = (gstats['common_error_clusters'] ?? []) as Array<Record<string, unknown>>;
  for (const e of errs) {
    lines.push(`| ${e['tool']} | ${e['topic']} | ${e['count']} |`);
  }

  if (narrative) {
    const advice = (narrative['growth_advice'] as string[] | undefined) ?? [];
    lines.push('', '## 全局建议', '', section(advice));
  }

  return lines.join('\n') + '\n';
}
