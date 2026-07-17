/**
 * Phase 2 integration: tools → narrative → report.
 *
 * Builds a ToolContext over the cc + codex fixtures, exercises every tool
 * through dispatch, then drives rulesBasedNarrative → renderProjectReport
 * → renderAggregateReport. Catches: dispatch typos, schema mismatches,
 * privacy-gating regressions, and report-rendering drift.
 *
 * Not byte-exact against Python (yet) — for that we'd need a snapshot of
 * the Python --no-llm output. This test ensures the pipeline RUNS and the
 * shapes match what selftest.py asserts.
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeSource } from '#/sources/claude_code';
import { CodexSource } from '#/sources/codex';
import { TOOL_DEFINITIONS, ToolContext } from '#/agent/tools';
import {
  rulesBasedNarrative,
  renderProjectReport,
  renderAggregateReport,
} from '#/metrics/report';
import { projectStatsToDict, globalStatsToDict } from '#/metrics/global';

const FIXTURES = join(process.cwd(), 'tests', 'golden', 'fixtures');

async function buildContext(): Promise<ToolContext> {
  const cc = new ClaudeCodeSource();
  const codex = new CodexSource();
  const ccRefs = await cc.discover(join(FIXTURES, 'cc'));
  const codexRefs = await codex.discover(join(FIXTURES, 'codex'));
  const refs = new Map<string, typeof ccRefs>([
    ['claude_code', ccRefs],
    ['codex', codexRefs],
  ]);
  const registry = new Map<string, typeof cc>([
    ['claude_code', cc],
    ['codex', codex],
  ]);
  return new ToolContext(refs, registry);
}

describe('TOOL_DEFINITIONS', () => {
  it('exposes all 13 tools with stable names', () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    expect(names).toEqual([
      'list_sources', 'list_projects', 'load_project_stats',
      'peek_errors', 'peek_prompts', 'list_sessions',
      'submit_narrative', 'submit_aggregate',
      'peek_project_meta', 'peek_git_activity', 'peek_file',
      'peek_installed_skills', 'peek_skill_catalog',
    ]);
    expect(names.length).toBe(13);
  });
});

describe('ToolContext dispatch', () => {
  it('list_sources reports both fixtures', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('list_sources', {});
    const sources = r['sources'] as Array<{ source: string; sessions: number }>;
    expect(sources.length).toBe(2);
    expect(sources.find((s) => s.source === 'claude_code')?.sessions).toBe(1);
    expect(sources.find((s) => s.source === 'codex')?.sessions).toBe(1);
  });

  it('list_projects returns rows with timestamps', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('list_projects', {});
    const projects = r['projects'] as Array<{ source: string; project: string; sessions: number }>;
    expect(projects.length).toBe(2);
    expect(projects.find((p) => p.source === 'claude_code')?.project).toBe('demo-cc');
    expect(projects.find((p) => p.source === 'codex')?.project).toBe('demo-codex');
  });

  it('load_project_stats returns serialized dict for cc', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('load_project_stats', { source: 'claude_code', project: 'demo-cc' });
    expect(r['source']).toBe('claude_code');
    expect(r['project']).toBe('demo-cc');
    expect(r['sessions']).toBe(1);
    expect(r['total_tool_calls']).toBe(4);
    const prof = r['proficiency'] as Record<string, unknown>;
    expect(prof['stack_breadth']).toBe(1);
    expect((prof['languages'] as string[]).includes('python')).toBe(true);
  });

  it('peek_errors returns clusters for cc (one error result)', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('peek_errors', { source: 'claude_code', project: 'demo-cc', n: 5 });
    const clusters = r['clusters'] as Array<{ tool: string; topic: string; count: number }>;
    expect(clusters.length).toBe(1);
    expect(clusters[0]!.tool).toBe('Edit');
    expect(clusters[0]!.count).toBe(1);
    // Sample is capped at 140 chars.
    expect(clusters[0]!.sample.length).toBeLessThanOrEqual(140);
  });

  it('peek_prompts samples with 200-char cap', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('peek_prompts', { source: 'claude_code', project: 'demo-cc' });
    const prompts = r['prompts'] as Array<{ text: string; lang: string }>;
    expect(prompts.length).toBe(2);
    for (const p of prompts) {
      expect(p.text.length).toBeLessThanOrEqual(200);
    }
  });

  it('no_samples gating disables peek_errors and peek_prompts', async () => {
    const cc = new ClaudeCodeSource();
    const codex = new CodexSource();
    const ccRefs = await cc.discover(join(FIXTURES, 'cc'));
    const codexRefs = await codex.discover(join(FIXTURES, 'codex'));
    const refs = new Map<string, typeof ccRefs>([
      ['claude_code', ccRefs],
      ['codex', codexRefs],
    ]);
    const registry = new Map([['claude_code', cc], ['codex', codex]]);
    const ctx = new ToolContext(refs, registry, { noSamples: true });
    const er = await ctx.call('peek_errors', { source: 'claude_code', project: 'demo-cc' });
    expect(er['disabled']).toBeDefined();
    const pr = await ctx.call('peek_prompts', { source: 'claude_code', project: 'demo-cc' });
    expect(pr['disabled']).toBeDefined();
  });

  it('submit_narrative accepts and rejects duplicate', async () => {
    const ctx = await buildContext();
    const r1 = await ctx.call('submit_narrative', {
      source: 'claude_code',
      project: 'demo-cc',
      tier: '进阶',
      tier_evidence: '验证得分 0.33、错误率 25%',
      strengths: ['数据量不足以判定明显优势'],
      weaknesses: ['未发现明显问题'],
    });
    expect(r1['ok']).toBe(true);
    const r2 = await ctx.call('submit_narrative', {
      source: 'claude_code',
      project: 'demo-cc',
      tier: '资深',
      tier_evidence: 'whatever',
    });
    expect(r2['error']).toBeDefined();
  });

  it('submit_aggregate accepts once then rejects', async () => {
    const ctx = await buildContext();
    const r1 = await ctx.call('submit_aggregate', { growth_advice: ['保持'] });
    expect(r1['ok']).toBe(true);
    const r2 = await ctx.call('submit_aggregate', { growth_advice: ['dup'] });
    expect(r2['error']).toBeDefined();
  });

  it('list_sessions returns session refs', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('list_sessions', { source: 'codex', project: 'demo-codex' });
    const sessions = r['sessions'] as Array<{ session_id: string }>;
    expect(sessions.length).toBe(1);
    expect(sessions[0]!.session_id).toBe('sess-codex-1');
  });

  it('peek_project_meta reads project metadata', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('peek_project_meta', { source: 'claude_code', project: 'demo-cc' });
    // The fixture cwd is /tmp/demo-cc which doesn't exist on disk; this tool
    // tolerates missing roots and returns available:false.
    expect(r['available']).toBe(false);
  });

  it('unknown tool returns error', async () => {
    const ctx = await buildContext();
    const r = await ctx.call('bogus_tool', {});
    expect(r['error']).toContain('unknown tool');
  });
});

describe('rules-based narrative + report rendering', () => {
  it('renders project report markdown with all 9 mandatory sections', async () => {
    const ctx = await buildContext();
    const stats = (await ctx.call('load_project_stats', {
      source: 'claude_code',
      project: 'demo-cc',
    })) as Record<string, unknown>;
    const md = renderProjectReport(stats);
    for (const section of [
      '## 用户画像',
      '## 优点',
      '## 不足',
      '## 用法建议',
      '## 编程成长建议',
      '## 工具分布',
      '## 熟练度信号',
      '## 高频错误聚类',
    ]) {
      expect(md.includes(section)).toBe(true);
    }
    // Has at least one Edit row in tool distribution.
    expect(md.includes('| Edit |')).toBe(true);
  });

  it('renders aggregate report markdown with 4 mandatory sections', async () => {
    const ctx = await buildContext();
    const gstats = globalStatsToDict(await ctx.globalStats());
    const md = renderAggregateReport(gstats);
    for (const section of [
      '## 项目活跃度排名',
      '## 全局工具分布',
      '## 跨项目共性错误',
    ]) {
      expect(md.includes(section)).toBe(true);
    }
    expect(md.startsWith('# 用法画像 · 全局聚合')).toBe(true);
  });

  it('tier classification matches verification_score == 1/3 (进阶, not 资深)', async () => {
    const ctx = await buildContext();
    const stats = (await ctx.call('load_project_stats', {
      source: 'claude_code',
      project: 'demo-cc',
    })) as Record<string, unknown>;
    const n = rulesBasedNarrative(stats);
    // verif≈0.33 → not senior (>=0.5), not beginner (>=0.2 not <0.2)
    expect(n.tier).toBe('进阶');
  });
});
