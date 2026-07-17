/**
 * Ported from analysis/coder_profile/metrics.py:
 *   - ProficiencySignals / ProjectStats dataclasses (lines 125-169)
 *   - _working_style (lines 383-395)
 *   - _hour_band (lines 507-514)
 *   - _pct (lines 521-526)
 *   - compute_project_stats (lines 398-504)
 *
 * KNOWN BUGS preserved faithfully (do NOT fix):
 *   - `size_bytes` is always 0 (line 449: `size += 0`)
 *   - `retry_signals` is always 0 (line 419 init, line 499 assignment; retry
 *     is never updated in the loop)
 *
 * Tuple keys: Python uses `(tool, topic)` tuples. We reuse the encoded
 * `${tool}|${topic}` from session.ts throughout. Decoded for serialization
 * in `top_error_clusters`.
 */

import { Counter } from './counter';
import { MUTATION_TOOLS, VERIFY_TOOLS } from './lang';
import { decodeClusterKey, type SessionStats } from './session';

// ─── result types ────────────────────────────────────────────────────────
export interface ErrorClusterEntry {
  tool: string;
  topic: string;
  count: number;
  sample: string;
}

export interface ProficiencySignals {
  verification_score: number | null;
  question_ratio: number;
  command_ratio: number;
  error_rate: number;
  top_error_clusters: ErrorClusterEntry[];
  stack_breadth: number;
  languages: string[];
  high_level_ratio: number;
  avg_prompt_len: number;
  mutation_to_exploration_ratio: number;
  // Auxiliary signals — NOT used for tier rating. Derived from skill_usage.
  skills_used: string[]; // deduped, sorted skill names
  skills_total_uses: number;
}

export interface Cadence {
  weekday: Record<string, number>;
  hour_band: Record<string, number>;
}

export interface ProjectStats {
  source: string;
  project: string;
  sessions: number;
  total_turns: number;
  total_tool_calls: number;
  total_tool_errors: number;
  tool_distribution: Counter;
  working_style: string[];
  avg_session_turns: number;
  avg_session_duration_seconds: number;
  commands: Counter;
  clear_count: number;
  compact_count: number;
  subagent_sessions: number;
  cadence: Cadence;
  language_majority: string;
  prompt_lengths: number[];
  retry_signals: number;
  proficiency: ProficiencySignals;
  first_ts: Date | null;
  last_ts: Date | null;
  size_bytes: number;
}

// ─── _working_style (metrics.py:383-395) ─────────────────────────────────
//
// Tag when category count / total >= 0.3. Empty → ["mixed"].
// Magic constant: 0.3.
export function workingStyle(dist: Counter): string[] {
  const total = dist.sum() || 1;
  const tags: string[] = [];
  const code =
    dist.get('Edit') + dist.get('Write') + dist.get('MultiEdit') + dist.get('NotebookEdit');
  const explore = dist.get('Read') + dist.get('Grep') + dist.get('Glob');
  const shell = dist.get('Bash');
  const delegate = dist.get('Agent') + dist.get('Task');
  const entries: Array<[string, number]> = [
    ['coding-heavy', code],
    ['exploration-heavy', explore],
    ['shell-heavy', shell],
    ['delegation-heavy', delegate],
  ];
  for (const [label, val] of entries) {
    if (val / total >= 0.3) tags.push(label);
  }
  return tags.length > 0 ? tags : ['mixed'];
}

// ─── _hour_band (metrics.py:507-514) ─────────────────────────────────────
//
// [0,6)=night, [6,12)=morning, [12,18)=afternoon, [18,24)=evening.
export function hourBand(h: number): string {
  if (0 <= h && h < 6) return 'night';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

// Python strftime("%a") in C locale → "Mon/Tue/Wed/Thu/Fri/Sat/Sun".
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
function weekdayAbbr(d: Date): string {
  // Python: date.isoweekday() Mon=1..Sun=7; %a returns Mon..Sun.
  // JS getDay(): Sun=0..Sat=6. Map to Python's Mon-first indexing.
  const jsDay = d.getDay(); // 0 (Sun) .. 6 (Sat)
  const pyIdx = jsDay === 0 ? 6 : jsDay - 1; // 0 (Mon) .. 6 (Sun)
  return WEEKDAYS[pyIdx] ?? 'Mon';
}

// ─── _pct (metrics.py:521-526) ───────────────────────────────────────────
//
// Nearest-rank percentile. Python round() uses banker's rounding; JS Math.round
// is round-half-up. Faithful port — replicate banker's rounding explicitly.
export function pct(values: number[], q: number): number {
  if (values.length === 0) return 0.0;
  const s = [...values].sort((a, b) => a - b);
  const raw = q * (s.length - 1);
  const idx = Math.max(0, Math.min(s.length - 1, bankersRound(raw)));
  const v = s[idx];
  return v ?? 0;
}

function bankersRound(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  // Exact 0.5 → round to even.
  return floor % 2 === 0 ? floor : floor + 1;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0.0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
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

// ─── compute_project_stats (metrics.py:398-504) ──────────────────────────
export function computeProjectStats(sessions: SessionStats[]): ProjectStats {
  if (sessions.length === 0) {
    throw new Error('compute_project_stats requires at least one session');
  }
  const first = sessions[0];
  if (!first) throw new Error('unreachable: sessions[0] missing');
  const source = first.source;
  const project = first.project;

  const toolDist = new Counter();
  const commands = new Counter();
  const skillUsage = new Counter();
  const errClusters = new Counter();
  const errSamples: Record<string, string> = {};
  const promptLengths: number[] = [];
  const langVotes = new Counter();
  const cadenceWeekday = new Counter();
  const cadenceHour = new Counter();
  const languages = new Set<string>();
  const verificationNum: number[] = [];

  let totalTurns = 0;
  let totalCalls = 0;
  let totalErr = 0;
  let subagentSessions = 0;
  const durations: number[] = [];
  let firstTs: Date | null = null;
  let lastTs: Date | null = null;
  let size = 0; // BUG: never updated; size_bytes always 0
  let retry = 0; // BUG: never updated; retry_signals always 0
  let highLevel = 0;
  let questions = 0;
  let imperatives = 0;

  for (const s of sessions) {
    toolDist.add(s.tool_calls);
    commands.add(s.commands);
    skillUsage.add(s.skill_usage);
    errClusters.add(s.error_clusters);
    for (const [k, v] of Object.entries(s.error_samples)) {
      if (!(k in errSamples)) errSamples[k] = v;
    }
    for (const p of s.prompts) {
      promptLengths.push(p.length);
      langVotes.inc(p.lang);
      highLevel += p.is_high_level ? 1 : 0;
      questions += p.is_question ? 1 : 0;
      imperatives += p.is_command ? 1 : 0;
    }
    totalTurns += s.turns;
    totalCalls += s.tool_calls.sum();
    totalErr += s.tool_errors;
    subagentSessions += s.sidechain_turns > 0 ? 1 : 0;
    durations.push(s.duration_seconds);
    firstTs = firstTs === null ? s.first_ts : minDate(firstTs, s.first_ts);
    lastTs = lastTs === null ? s.last_ts : maxDate(lastTs, s.last_ts);
    size += 0; // BUG preserved verbatim (metrics.py:449)
    for (const lang of s.languages) languages.add(lang);
    if (s.verification_score !== null) {
      verificationNum.push(s.verification_score);
    }
    if (s.first_ts) {
      cadenceWeekday.inc(weekdayAbbr(s.first_ts));
      cadenceHour.inc(hourBand(s.first_ts.getHours()));
    }
  }
  // retry never assigned in loop — preserve faithful omission.
  void retry;

  const nSessions = sessions.length;
  const nPrompts = promptLengths.length || 1;

  const topErrors: ErrorClusterEntry[] = errClusters
    .most_common(8)
    .map(([key, count]) => {
      const { tool, topic } = decodeClusterKey(key);
      return { tool, topic, count, sample: errSamples[key] ?? '' };
    });

  const verif =
    verificationNum.length > 0 ? verificationNum.reduce((a, b) => a + b, 0) / verificationNum.length : null;

  let mut = 0;
  for (const x of MUTATION_TOOLS) mut += toolDist.get(x);
  let expl = 0;
  for (const x of VERIFY_TOOLS) expl += toolDist.get(x);
  const mutExpl = expl ? mut / expl : 0.0;

  let clearCount = 0;
  let compactCount = 0;
  for (const [cmd, c] of commands.entries()) {
    if (cmd.toLowerCase().includes('clear')) clearCount += c;
    if (cmd.toLowerCase().includes('compact')) compactCount += c;
  }

  const languageMajorityTop = langVotes.most_common(1);
  const languageMajority = languageMajorityTop.length > 0 && languageMajorityTop[0]
    ? (languageMajorityTop[0][0] ?? 'en')
    : 'en';

  const proficiency: ProficiencySignals = {
    verification_score: verif,
    question_ratio: questions / nPrompts,
    command_ratio: imperatives / nPrompts,
    error_rate: totalCalls ? totalErr / totalCalls : 0.0,
    top_error_clusters: topErrors,
    stack_breadth: languages.size,
    languages: Array.from(languages).sort(),
    high_level_ratio: highLevel / nPrompts,
    avg_prompt_len: mean(promptLengths),
    mutation_to_exploration_ratio: mutExpl,
    skills_used: Array.from(skillUsage.entries())
      .filter(([_k, c]) => c > 0)
      .map(([k]) => k)
      .sort(),
    skills_total_uses: skillUsage.sum(),
  };

  return {
    source,
    project,
    sessions: nSessions,
    total_turns: totalTurns,
    total_tool_calls: totalCalls,
    total_tool_errors: totalErr,
    tool_distribution: toolDist,
    working_style: workingStyle(toolDist),
    avg_session_turns: totalTurns / nSessions,
    avg_session_duration_seconds: mean(durations),
    commands,
    clear_count: clearCount,
    compact_count: compactCount,
    subagent_sessions: subagentSessions,
    cadence: { weekday: counterToRecord(cadenceWeekday), hour_band: counterToRecord(cadenceHour) },
    language_majority: languageMajority,
    prompt_lengths: promptLengths,
    retry_signals: 0, // BUG preserved (metrics.py:499)
    proficiency,
    first_ts: firstTs,
    last_ts: lastTs,
    size_bytes: size,
  };
}

function counterToRecord(c: Counter): Record<string, number> {
  const o: Record<string, number> = {};
  for (const [k, v] of c.entries()) o[k] = v;
  return o;
}

export function projectToolErrorRate(p: ProjectStats): number {
  return p.total_tool_calls ? p.total_tool_errors / p.total_tool_calls : 0.0;
}
