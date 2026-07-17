/**
 * Golden tests — byte-exact port verification against Python selftest.py.
 *
 * These run the full sources → session metrics → project aggregation →
 * serialization pipeline on the cc + codex fixtures, asserting every
 * numeric invariant Python asserts. Anything that breaks here means the
 * TS port diverged from Python.
 *
 * Also enforces the two known Python bugs as REQUIRED behaviors:
 *   - ProjectStats.size_bytes === 0
 *   - ProjectStats.retry_signals === 0
 * And the privacy contract (no raw prompt text or tool input content in the
 * serialized project dict).
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeSource } from '#/sources/claude_code';
import { CodexSource } from '#/sources/codex';
import type { ParsedEvent, SessionRef, TranscriptSource } from '#/sources/base';
import { computeSessionStats } from '#/metrics/session';
import { computeProjectStats } from '#/metrics/project';
import { computeGlobalStats, globalStatsToDict, projectStatsToDict } from '#/metrics/global';
import { Counter } from '#/metrics/counter';
import { scanInstalledSkills } from '#/skills';

const FIXTURES = join(process.cwd(), 'tests', 'golden', 'fixtures');

async function loadAll(src: TranscriptSource, root: string): Promise<{ ref: SessionRef; events: ParsedEvent[] }[]> {
  const refs = await src.discover(root);
  const out: { ref: SessionRef; events: ParsedEvent[] }[] = [];
  for (const ref of refs) {
    const events: ParsedEvent[] = [];
    for await (const e of src.loadSession(ref)) events.push(e);
    out.push({ ref, events });
  }
  return out;
}

function kindCounts(events: ParsedEvent[]): Record<string, number> {
  const k: Record<string, number> = {};
  for (const e of events) k[e.kind] = (k[e.kind] ?? 0) + 1;
  return k;
}

// ─── selftest.py:test_cc_loader_and_metrics (lines 38-60) ────────────────
describe('CC golden — test_cc_loader_and_metrics', () => {
  it('discovers one ref, parses events, computes session metrics', async () => {
    const src = new ClaudeCodeSource();
    const loaded = await loadAll(src, join(FIXTURES, 'cc'));
    expect(loaded.length).toBe(1);
    const { ref, events } = loaded[0]!;
    expect(ref.project).toBe('demo-cc');

    const kinds = kindCounts(events);
    expect(kinds['user_prompt'] ?? 0).toBe(2);
    expect(kinds['tool_call'] ?? 0).toBe(4);
    expect(kinds['tool_result'] ?? 0).toBe(4);
    expect(kinds['assistant_text'] ?? 0).toBeGreaterThanOrEqual(2);

    const s = computeSessionStats(events);
    expect(s.turns).toBe(2);
    expect(s.tool_errors).toBe(1);
    expect(s.tool_results_total).toBe(4);
    expect(Math.abs(s.tool_errors / s.tool_results_total - 0.25)).toBeLessThan(1e-6);

    expect(s.verification_score).not.toBeNull();
    expect(Math.abs((s.verification_score as number) - 1 / 3)).toBeLessThan(1e-6);
    expect(s.languages.has('python')).toBe(true);
  });
});

// ─── selftest.py:test_codex_loader_and_metrics (lines 63-79) ─────────────
describe('Codex golden — test_codex_loader_and_metrics', () => {
  it('discovers one ref, parses events, computes session metrics', async () => {
    const src = new CodexSource();
    const loaded = await loadAll(src, join(FIXTURES, 'codex'));
    expect(loaded.length).toBe(1);
    const { ref, events } = loaded[0]!;
    expect(ref.project).toBe('demo-codex');

    const kinds = kindCounts(events);
    expect(kinds['user_prompt'] ?? 0).toBe(2);
    expect(kinds['tool_call'] ?? 0).toBe(1);
    expect(kinds['tool_result'] ?? 0).toBe(1);
    expect(kinds['thinking'] ?? 0).toBe(1);

    const s = computeSessionStats(events);
    expect(s.turns).toBe(2);
    expect(s.tool_errors).toBe(1);
  });
});

// ─── selftest.py:test_project_aggregation_and_privacy (lines 81-103) ─────
describe('CC project aggregation + privacy', () => {
  it('aggregates one session into ProjectStats matching selftest invariants', async () => {
    const src = new ClaudeCodeSource();
    const loaded = await loadAll(src, join(FIXTURES, 'cc'));
    const sessions = loaded.map(({ events }) => computeSessionStats(events));
    const p = computeProjectStats(sessions);
    const d = projectStatsToDict(p) as Record<string, unknown>;
    const prof = d['proficiency'] as Record<string, unknown>;

    expect(d['sessions']).toBe(1);
    expect(d['total_turns']).toBe(2);
    expect(d['total_tool_calls']).toBe(4);
    expect(prof['stack_breadth']).toBe(1);
    expect((prof['languages'] as string[]).includes('python')).toBe(true);
    expect((d['working_style'] as string[]).includes('coding-heavy')).toBe(true);
    expect(prof['verification_score']).not.toBeNull();
  });

  it('preserves the known Python bugs: size_bytes=0, retry_signals=0', async () => {
    const src = new ClaudeCodeSource();
    const loaded = await loadAll(src, join(FIXTURES, 'cc'));
    const sessions = loaded.map(({ events }) => computeSessionStats(events));
    const p = computeProjectStats(sessions);
    expect(p.size_bytes).toBe(0);
    expect(p.retry_signals).toBe(0);
  });

  it('does not leak raw prompt text or tool input content into the serialized dict', async () => {
    const src = new ClaudeCodeSource();
    const loaded = await loadAll(src, join(FIXTURES, 'cc'));
    const sessions = loaded.map(({ events }) => computeSessionStats(events));
    const p = computeProjectStats(sessions);
    const d = projectStatsToDict(p);
    const flat = JSON.stringify(d);
    expect(flat.includes('帮我实现')).toBe(false); // raw prompt text
    expect(flat.includes('def foo')).toBe(false); // tool input content
    expect(flat.includes('def test')).toBe(false); // tool input content
    expect(flat.includes('new_string')).toBe(false); // tool input key value
  });
});

// ─── cross-source global aggregation smoke test ──────────────────────────
describe('Global aggregation', () => {
  it('aggregates both sources into a coherent GlobalStats', async () => {
    const cc = await loadAll(new ClaudeCodeSource(), join(FIXTURES, 'cc'));
    const codex = await loadAll(new CodexSource(), join(FIXTURES, 'codex'));

    const ccSessions = cc.map(({ events }) => computeSessionStats(events));
    const codexSessions = codex.map(({ events }) => computeSessionStats(events));

    const projects = [
      computeProjectStats(ccSessions),
      computeProjectStats(codexSessions),
    ];
    const g = computeGlobalStats(projects);
    const d = globalStatsToDict(g) as Record<string, unknown>;

    expect(g.sources.length).toBe(2);
    expect(d['projects']).toBe(2);
    expect(g.total_tool_calls).toBe(5); // 4 CC + 1 Codex
    expect((g.project_ranking).length).toBe(2);
    // Ranking sorted by turns desc
    expect(g.project_ranking[0]!.turns).toBeGreaterThanOrEqual(g.project_ranking[1]!.turns);
  });
});

// ─── counter stability — important for byte-exact most_common ────────────
describe('Counter stable sort', () => {
  it('preserves insertion order on ties', () => {
    const c = new Counter();
    c.inc('first');
    c.inc('second');
    c.inc('third');
    c.inc('first');
    c.inc('second');
    c.inc('third');
    // All tied at 2 — order should be first, second, third (insertion order)
    const top = c.most_common(2);
    expect(top[0]![0]).toBe('first');
    expect(top[1]![0]).toBe('second');
  });

  it('sorts by count desc when counts differ', () => {
    const c = new Counter();
    c.inc('rare');
    c.inc('common'); c.inc('common'); c.inc('common');
    c.inc('mid'); c.inc('mid');
    const top = c.most_common();
    expect(top.map(([k]) => k)).toEqual(['common', 'mid', 'rare']);
  });
});

// ─── selftest.py:test_skill_usage_extraction (lines 124-140) ─────────────
describe('CC skills — test_skill_usage_extraction', () => {
  it('tracks slash commands and Skill tool calls; filters built-in CLI commands', async () => {
    const src = new ClaudeCodeSource();
    const loaded = await loadAll(src, join(FIXTURES, 'cc_skills'));
    expect(loaded.length).toBe(1);
    const { events } = loaded[0]!;
    const s = computeSessionStats(events);
    // /commit slash command (bare form, matched by _SLASH_RE), with leading / stripped
    expect(s.skill_usage.get('commit')).toBe(1);
    // <command-name>/review-pr</command-name> via XML tag — regression coverage
    // for the COMMAND_RE closing-tag fix (was </command>, now </command-name>).
    expect(s.skill_usage.get('review-pr')).toBe(1);
    // Skill tool call carries {"skill": "frontend-design"}
    expect(s.skill_usage.get('frontend-design')).toBe(1);
    // /clear is in the built-in CLI command blocklist — Counter.has mirrors
    // Python's `in` operator (Counter.get returns 0 for missing keys here).
    expect(s.skill_usage.has('clear')).toBe(false);
  });
});

// ─── selftest.py:test_scan_installed_skills_mocked (lines 143-163) ───────
describe('scanInstalledSkills — mocked plugins dir', () => {
  it('discovers fake-skill + fake-cmd + builtins; does not leak skill bodies', async () => {
    const result = await scanInstalledSkills({ pluginsHome: join(FIXTURES, 'plugins') });
    const names = new Set(result.installed.map((s) => s.name));
    expect(names.has('fake-skill')).toBe(true);
    expect(names.has('fake-cmd')).toBe(true);
    // built-in skills always appear
    expect(names.has('claude-api')).toBe(true);
    // skill body must not leak — only frontmatter is read
    const flat = JSON.stringify(result);
    expect(flat.includes('should NOT be read')).toBe(false);
    expect(flat.includes('Should not be read')).toBe(false);
    // fixture install should not produce unscannable entries
    expect(result.unscannable).toBeNull();
  });
});
