/**
 * Ported from analysis/coder_profile/project.py:
 *   - git_log_summary (lines 206-268)
 *   - _parse_git_iso (lines 271-277)
 *   - _hour_band (lines 280-287)  -- duplicated from metrics.py for parity
 *
 * Spawns `git log` with format `%h|%aI|%an|%s`, capped at 60 commits. Returns
 * null when the path isn't a repo or git is unavailable / errors.
 *
 * Agent-visible commits are capped to 30 (full count still reported). Commit
 * subjects truncated to 140 chars. Agent-trace heuristics look for three
 * substrings in the subject: "Co-Authored-By: Claude", "Generated with
 * [Claude", and either "🤖" or "Claude Code".
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Counter } from '../metrics/counter';

const GIT_DIR = '.git';
const GIT_LOG_LIMIT = 60;
const COMMIT_SUBJECT_CAP = 140;
const COMMITS_VISIBLE_CAP = 30;
const TOP_AUTHORS_CAP = 5;
const SPAWN_TIMEOUT_MS = 10_000;

export interface GitCommit {
  hash: string;
  ts: string;
  author: string;
  subject: string;
}

export interface GitLogSummary {
  commit_count: number;
  commits: GitCommit[];
  first_ts: string | null;
  last_ts: string | null;
  top_authors: Array<[string, number]>;
  hour_band: Record<string, number>;
  weekday: Record<string, number>;
  agent_traces: Record<string, number>;
}

function hourBand(h: number): string {
  if (0 <= h && h < 6) return 'night';
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'evening';
}

// Python: date.strftime("%a") in C locale — Mon/Tue/Wed/Thu/Fri/Sat/Sun,
// isoweekday order (Mon=1). JS getDay(): Sun=0..Sat=6.
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
function weekdayAbbr(d: Date): string {
  const jsDay = d.getDay();
  const pyIdx = jsDay === 0 ? 6 : jsDay - 1;
  return WEEKDAYS[pyIdx] ?? 'Mon';
}

function parseGitIso(s: string): Date | null {
  if (!s) return null;
  // Python: fromisoformat(s.replace("Z", "+00:00"))
  const iso = s.replace(/Z$/, '+00:00');
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ─── git_log_summary ─────────────────────────────────────────────────────
export async function gitLogSummary(
  root: string,
  since: string | null = null,
): Promise<GitLogSummary | null> {
  if (!existsSync(join(root, GIT_DIR))) return null;

  const fmt = '%h|%aI|%an|%s';
  const args = ['log', `--format=${fmt}`, `-n ${GIT_LOG_LIMIT}`];
  if (since) args.push(`--since=${since}`);

  let stdout: string;
  try {
    stdout = await runGit(root, args);
  } catch {
    return null;
  }

  const commits: GitCommit[] = [];
  const hours = new Counter();
  const weekdays = new Counter();
  const authors = new Counter();
  const agentTraces = new Counter();
  let firstTs: Date | null = null;
  let lastTs: Date | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    // Python: split("|", 3) → at most 4 parts.
    const parts = line.split('|', 4);
    if (parts.length !== 4) continue;
    const [h, tsStr, author, subject] = parts as [string, string, string, string];
    const ts = parseGitIso(tsStr);
    if (ts) {
      hours.inc(hourBand(ts.getHours()));
      weekdays.inc(weekdayAbbr(ts));
      if (firstTs === null || ts.getTime() < firstTs.getTime()) firstTs = ts;
      if (lastTs === null || ts.getTime() > lastTs.getTime()) lastTs = ts;
    }
    authors.inc(author);

    const traces: Array<[string, boolean]> = [
      ['co_authored_claude', subject.includes('Co-Authored-By: Claude')],
      ['generated_with_claude', subject.includes('Generated with [Claude')],
      ['claude_code_tag', subject.includes('🤖') || subject.includes('Claude Code')],
    ];
    for (const [label, hit] of traces) {
      if (hit) agentTraces.inc(label);
    }

    commits.push({
      hash: h,
      ts: tsStr,
      author,
      subject: subject.slice(0, COMMIT_SUBJECT_CAP),
    });
  }

  return {
    commit_count: commits.length,
    commits: commits.slice(0, COMMITS_VISIBLE_CAP),
    first_ts: firstTs ? isoFormat(firstTs) : null,
    last_ts: lastTs ? isoFormat(lastTs) : null,
    top_authors: authors.most_common(TOP_AUTHORS_CAP),
    hour_band: counterToRecord(hours),
    weekday: counterToRecord(weekdays),
    agent_traces: counterToRecord(agentTraces),
  };
}

function counterToRecord(c: Counter): Record<string, number> {
  const o: Record<string, number> = {};
  for (const [k, v] of c.entries()) o[k] = v;
  return o;
}

function isoFormat(d: Date): string {
  return d.toISOString();
}

function runGit(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', root, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, SPAWN_TIMEOUT_MS);

    child.stdout.on('data', (b: Buffer) => stdoutChunks.push(b));
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Error('spawn failed'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut || code !== 0) {
        reject(new Error(`git exited ${code ?? 'null'}`));
        return;
      }
      resolve(Buffer.concat(stdoutChunks).toString('utf8'));
    });
  });
}
