/**
 * Ported from analysis/coder_profile/metrics.py:
 *   - PromptSummary / SessionStats dataclasses (lines 87-121)
 *   - compute_session_stats (lines 246-331)
 *
 * Tuple keys: Python uses `(tool_name, topic)` tuples as Counter/dict keys.
 * JS has no tuple hashing — we encode as `${tool}|${topic}` string. Round-trip
 * via `decodeClusterKey` for serialization.
 */

import type { ParsedEvent } from '../sources/base';
import {
  ASSISTANT_TEXT,
  COMMAND,
  THINKING,
  TOOL_CALL,
  TOOL_RESULT,
  USER_PROMPT,
} from '../sources/base';
import { Counter } from './counter';
import {
  BUILTIN_CLI_COMMANDS,
  isCommand,
  isHighLevel,
  isQuestion,
  langOf,
  langsFromTool,
  topicOf,
} from './lang';
import { avgLatency, verificationScore } from './verification';

export interface PromptSummary {
  length: number;
  lang: 'zh' | 'en' | 'mixed';
  is_question: boolean;
  is_command: boolean;
  is_high_level: boolean;
  sample: string;
}

export interface SessionStats {
  source: string;
  project: string;
  session_id: string;
  first_ts: Date | null;
  last_ts: Date | null;
  duration_seconds: number;
  turns: number;
  tool_calls: Counter;
  tool_results_total: number;
  tool_errors: number;
  assistant_text_chars: number;
  thinking_chars: number;
  commands: Counter;
  sidechain_turns: number;
  prompts: PromptSummary[];
  error_clusters: Counter; // key: `${tool}|${topic}`
  error_samples: Record<string, string>; // same key as error_clusters
  verification_score: number | null;
  avg_latency_seconds: number | null;
  languages: Set<string>;
  skill_usage: Counter; // skill name (no leading /) → call count
}

// Convenience helpers for tuple-encoded keys.
export function clusterKey(tool: string, topic: string): string {
  return `${tool}|${topic}`;
}
export function decodeClusterKey(key: string): { tool: string; topic: string } {
  const idx = key.indexOf('|');
  if (idx === -1) return { tool: key, topic: '' };
  return { tool: key.slice(0, idx), topic: key.slice(idx + 1) };
}

// Magic constants (metrics.py:284, 304)
const SAMPLE_CAP_PROMPT = 120;
const SAMPLE_CAP_ERROR = 140;

/**
 * Single-pass accumulation over events → SessionStats.
 *
 * Faithful to the Python original including the discarded `retry` count
 * (computed locally, never stored — relevant to the known project-level bug
 * where `retry_signals` is always 0).
 */
export function computeSessionStats(events: ParsedEvent[]): SessionStats {
  const toolCalls = new Counter();
  const commands = new Counter();
  const skillUsage = new Counter();
  const errorClusters = new Counter();
  const errorSamples: Record<string, string> = {};
  const prompts: PromptSummary[] = [];
  const languages = new Set<string>();

  let assistantChars = 0;
  let thinkingChars = 0;
  let toolResultsTotal = 0;
  let toolErrors = 0;
  let turns = 0;
  let sidechain = 0;
  let firstTs: Date | null = null;
  let lastTs: Date | null = null;
  // Python computes `retry` locally but never stores it. We track it for
  // faithful parity — future bug-fix would surface this through SessionStats.
  let retry = 0;

  for (const e of events) {
    if (e.ts) {
      if (firstTs === null) firstTs = e.ts;
      lastTs = e.ts;
    }
    if (e.is_sidechain && (e.kind === TOOL_CALL || e.kind === USER_PROMPT || e.kind === ASSISTANT_TEXT)) {
      sidechain += 1;
    }
    if (e.extra['retryAttempt'] !== undefined && e.extra['retryAttempt'] !== null) {
      retry += 1;
    }

    if (e.kind === USER_PROMPT) {
      turns += 1;
      const text = e.text ?? '';
      prompts.push({
        length: text.length,
        lang: langOf(text),
        is_question: isQuestion(text),
        // Python: bool(_CMD_WORDS.search(text)) → isCommand helper.
        is_command: isCommand(text),
        is_high_level: isHighLevel(text),
        sample: text.slice(0, SAMPLE_CAP_PROMPT).replace(/\n/g, ' '),
      });
    } else if (e.kind === ASSISTANT_TEXT) {
      assistantChars += (e.text ?? '').length;
    } else if (e.kind === THINKING) {
      thinkingChars += (e.text ?? '').length;
    } else if (e.kind === COMMAND) {
      const cmdText = (e.text ?? '').trim();
      const cmdKey = cmdText || '/unknown';
      commands.inc(cmdKey);
      // Normalize: strip leading "/", take first whitespace-delimited token,
      // skip built-in CLI subcommands (/clear, /compact, etc.).
      const snRaw = cmdText.startsWith('/') ? cmdText.slice(1) : cmdText;
      const sn = snRaw.split(/\s+/)[0] ?? '';
      if (sn && !BUILTIN_CLI_COMMANDS.has(sn.toLowerCase())) {
        skillUsage.inc(sn);
      }
    } else if (e.kind === TOOL_CALL) {
      const name = e.tool_name ?? 'unknown';
      toolCalls.inc(name);
      for (const lang of langsFromTool(name, e.tool_input)) languages.add(lang);
      // Skill tool calls carry {"skill": "<name>"} in tool_input.
      if (name === 'Skill') {
        const sn = e.tool_input?.['skill'];
        if (typeof sn === 'string' && sn.length > 0) {
          skillUsage.inc(sn);
        }
      }
    } else if (e.kind === TOOL_RESULT) {
      toolResultsTotal += 1;
      if (e.is_error) {
        toolErrors += 1;
        const topic = topicOf(e.text ?? '');
        const name = e.tool_name ?? 'unknown';
        const key = clusterKey(name, topic);
        errorClusters.inc(key);
        if (!(key in errorSamples) && e.text) {
          errorSamples[key] = e.text.slice(0, SAMPLE_CAP_ERROR).replace(/\n/g, ' ');
        }
      }
    }
  }
  // `retry` is computed but not stored — preserve this faithful omission.
  void retry;

  const duration =
    firstTs && lastTs ? (lastTs.getTime() - firstTs.getTime()) / 1000 : 0.0;
  const verification = verificationScore(events);
  const latency = avgLatency(events);

  const first = events[0];
  return {
    source: first ? first.source : '',
    project: first ? first.project : '',
    session_id: first ? first.session_id : '',
    first_ts: firstTs,
    last_ts: lastTs,
    duration_seconds: duration,
    turns,
    tool_calls: toolCalls,
    tool_results_total: toolResultsTotal,
    tool_errors: toolErrors,
    assistant_text_chars: assistantChars,
    thinking_chars: thinkingChars,
    commands,
    sidechain_turns: sidechain,
    prompts,
    error_clusters: errorClusters,
    error_samples: errorSamples,
    verification_score: verification,
    avg_latency_seconds: latency,
    languages,
    skill_usage: skillUsage,
  };
}

// Derived property parity (Python @property tool_error_rate).
export function sessionToolErrorRate(s: SessionStats): number {
  return s.tool_results_total ? s.tool_errors / s.tool_results_total : 0.0;
}
