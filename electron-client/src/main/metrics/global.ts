/**
 * Ported from analysis/coder_profile/metrics.py:
 *   - GlobalStats dataclass (lines 173-184)
 *   - compute_global_stats (lines 588-638)
 *   - project_stats_to_dict / global_stats_to_dict (lines 529-585)
 *
 * Serialization is the model-facing surface: round numbers to the same number
 * of decimals Python does, expose the same field names in the same order.
 * The agent's RUBRIC references these field names verbatim.
 */

import { Counter } from './counter';
import {
  decodeClusterKey,
} from './session';
import { pct, type ProjectStats, projectToolErrorRate } from './project';

export interface ProjectRankingEntry {
  source: string;
  project: string;
  sessions: number;
  turns: number;
}

export interface CommonErrorEntry {
  tool: string;
  topic: string;
  count: number;
}

export interface PerSourceBucket {
  sessions: number;
  turns: number;
  tool_calls: number;
}

export interface GlobalStats {
  sources: string[];
  projects: number;
  sessions: number;
  total_turns: number;
  total_tool_calls: number;
  tool_distribution: Counter;
  project_ranking: ProjectRankingEntry[];
  per_source: Record<string, PerSourceBucket>;
  common_error_clusters: CommonErrorEntry[];
  first_ts: Date | null;
  last_ts: Date | null;
}

function minDate(a: Date | null, b: Date | null): Date | null {
  if (a === null) return b;
  if (b === null) return a;
  return a.getTime() <= b.getTime() ? a : b;
}
function maxDate(a: Date | null, b: Date | null): Date | null {
  if (a === null) return b;
  if (b === null) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

// ─── compute_global_stats (metrics.py:588-638) ───────────────────────────
export function computeGlobalStats(projects: ProjectStats[]): GlobalStats {
  const toolDist = new Counter();
  const perSource: Record<string, PerSourceBucket> = {};
  const ranking: ProjectRankingEntry[] = [];
  const errClusters = new Counter();
  const sources = new Set<string>();
  let totalTurns = 0;
  let totalCalls = 0;
  let sessions = 0;
  let firstTs: Date | null = null;
  let lastTs: Date | null = null;

  for (const p of projects) {
    sources.add(p.source);
    toolDist.add(p.tool_distribution);
    for (const ec of p.proficiency.top_error_clusters) {
      const key = `${ec.tool}|${ec.topic}`;
      errClusters.inc(key, ec.count);
    }
    ranking.push({
      source: p.source,
      project: p.project,
      sessions: p.sessions,
      turns: p.total_turns,
    });
    const bucket = perSource[p.source] ?? { sessions: 0, turns: 0, tool_calls: 0 };
    bucket.sessions += p.sessions;
    bucket.turns += p.total_turns;
    bucket.tool_calls += p.total_tool_calls;
    perSource[p.source] = bucket;

    totalTurns += p.total_turns;
    totalCalls += p.total_tool_calls;
    sessions += p.sessions;
    firstTs = firstTs === null ? p.first_ts : minDate(firstTs, p.first_ts);
    lastTs = lastTs === null ? p.last_ts : maxDate(lastTs, p.last_ts);
  }

  const commonErrors: CommonErrorEntry[] = errClusters
    .most_common(10)
    .map(([key, count]) => {
      const { tool, topic } = decodeClusterKey(key);
      return { tool, topic, count };
    });

  ranking.sort((a, b) => b.turns - a.turns);

  return {
    sources: Array.from(sources).sort(),
    projects: projects.length,
    sessions,
    total_turns: totalTurns,
    total_tool_calls: totalCalls,
    tool_distribution: toolDist,
    project_ranking: ranking,
    per_source: perSource,
    common_error_clusters: commonErrors,
    first_ts: firstTs,
    last_ts: lastTs,
  };
}

// ─── project_stats_to_dict (metrics.py:529-569) ──────────────────────────
export function projectStatsToDict(p: ProjectStats): Record<string, unknown> {
  const lengths = p.prompt_lengths;
  return {
    source: p.source,
    project: p.project,
    sessions: p.sessions,
    total_turns: p.total_turns,
    total_tool_calls: p.total_tool_calls,
    total_tool_errors: p.total_tool_errors,
    tool_error_rate: roundTo(projectToolErrorRate(p), 4),
    tool_distribution: counterToRecord(p.tool_distribution.most_common(20)),
    working_style: p.working_style,
    avg_session_turns: roundTo(p.avg_session_turns, 2),
    avg_session_duration_seconds: roundTo(p.avg_session_duration_seconds, 1),
    commands: counterToRecord(p.commands.most_common(15)),
    clear_count: p.clear_count,
    compact_count: p.compact_count,
    subagent_sessions: p.subagent_sessions,
    cadence: p.cadence,
    language_majority: p.language_majority,
    prompt_count: lengths.length,
    prompt_len_mean: lengths.length ? roundTo(mean(lengths), 1) : 0,
    prompt_len_p50: roundTo(pct(lengths, 0.5), 1),
    prompt_len_p90: roundTo(pct(lengths, 0.9), 1),
    retry_signals: p.retry_signals,
    first_ts: p.first_ts ? isoFormat(p.first_ts) : null,
    last_ts: p.last_ts ? isoFormat(p.last_ts) : null,
    proficiency: {
      verification_score: p.proficiency.verification_score,
      question_ratio: roundTo(p.proficiency.question_ratio, 3),
      command_ratio: roundTo(p.proficiency.command_ratio, 3),
      error_rate: roundTo(p.proficiency.error_rate, 4),
      top_error_clusters: p.proficiency.top_error_clusters,
      stack_breadth: p.proficiency.stack_breadth,
      languages: p.proficiency.languages,
      high_level_ratio: roundTo(p.proficiency.high_level_ratio, 3),
      avg_prompt_len: roundTo(p.proficiency.avg_prompt_len, 1),
      mutation_to_exploration_ratio: roundTo(p.proficiency.mutation_to_exploration_ratio, 3),
      skills_used: p.proficiency.skills_used,
      skills_total_uses: p.proficiency.skills_total_uses,
    },
  };
}

// ─── global_stats_to_dict (metrics.py:572-585) ───────────────────────────
export function globalStatsToDict(g: GlobalStats): Record<string, unknown> {
  return {
    sources: g.sources,
    projects: g.projects,
    sessions: g.sessions,
    total_turns: g.total_turns,
    total_tool_calls: g.total_tool_calls,
    tool_distribution: counterToRecord(g.tool_distribution.most_common(25)),
    project_ranking: g.project_ranking.slice(0, 20),
    per_source: g.per_source,
    common_error_clusters: g.common_error_clusters,
    first_ts: g.first_ts ? isoFormat(g.first_ts) : null,
    last_ts: g.last_ts ? isoFormat(g.last_ts) : null,
  };
}

// ─── helpers ─────────────────────────────────────────────────────────────
function counterToRecord(entries: Array<[string, number]>): Record<string, number> {
  const o: Record<string, number> = {};
  for (const [k, v] of entries) o[k] = v;
  return o;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0.0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function roundTo(x: number, decimals: number): number {
  const f = Math.pow(10, decimals);
  // Match Python's round() banker's-rounding for the digit being dropped.
  // For our fields (small decimal counts) the difference vs Math.round only
  // matters at exact .5 — handled explicitly.
  const scaled = x * f;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded: number;
  if (diff < 0.5) rounded = floor;
  else if (diff > 0.5) rounded = floor + 1;
  else rounded = floor % 2 === 0 ? floor : floor + 1;
  return rounded / f;
}

// Python datetime.isoformat() with no tz → "YYYY-MM-DDTHH:MM:SS.ffffff".
// Python datetime ISO with tz → "YYYY-MM-DDTHH:MM:SS+HH:MM".
// We emit UTC ISO without microseconds (Date has ms precision); this matches
// the agent's parser regardless. If exact-iso parity becomes required for
// golden test, revisit here.
function isoFormat(d: Date): string {
  return d.toISOString();
}
