/**
 * Ported from analysis/coder_profile/metrics.py:
 *   - _verification_score (lines 334-359) — the 6-event window
 *   - _avg_latency (lines 362-376) — prompt-to-assistant gap, 600s cap
 *
 * FAITHFULNESS NOTES — do not "improve" without re-reading the Python.
 *
 * 1. The window is `[i+1, min(n, i+1+look_ahead))` = next 6 events after the
 *    mutation. `look_ahead = 6` default.
 * 2. Non-TOOL_CALL events within the window are SKIPPED, not counted against
 *    the window budget — the inner loop checks `if nxt.kind != TOOL_CALL` and
 *    `continue`s, so a tool_result between mutation and verification does not
 *    burn a slot.
 * 3. Within the window, the FIRST matching TOOL_CALL decides: if it's a
 *    _VERIFY_TOOLS member → verified; if Bash with a test command → verified;
 *    if it's another mutation → break (not verified).
 * 4. Bash-verification check uses `_TEST_CMD` against
 *    `nxt.tool_input.command` (empty string fallback).
 */

import type { ParsedEvent } from '../sources/base';
import { TOOL_CALL, USER_PROMPT, ASSISTANT_TEXT, THINKING } from '../sources/base';
import { MUTATION_TOOLS, VERIFY_TOOLS, TEST_CMD } from './lang';

/**
 * Fraction of mutation tool calls followed (within 6 events) by a verification
 * action (Read/Grep/Glob, or Bash with a test command). Returns null when
 * there were no mutations to score.
 */
export function verificationScore(events: ParsedEvent[], lookAhead = 6): number | null {
  let mut = 0;
  let verified = 0;
  const n = events.length;
  for (let i = 0; i < n; i++) {
    const e = events[i];
    if (!e) continue;
    if (e.kind !== TOOL_CALL || !e.tool_name) continue;
    if (!MUTATION_TOOLS.has(e.tool_name)) continue;
    mut += 1;
    const upper = Math.min(n, i + 1 + lookAhead);
    for (let j = i + 1; j < upper; j++) {
      const nxt = events[j];
      if (!nxt) continue;
      if (nxt.kind !== TOOL_CALL || !nxt.tool_name) continue;
      const nm = nxt.tool_name;
      if (VERIFY_TOOLS.has(nm)) {
        verified += 1;
        break;
      }
      if (nm === 'Bash') {
        const cmd = ((nxt.tool_input['command'] as string | undefined) ?? '') || '';
        if (TEST_CMD.test(cmd)) {
          verified += 1;
          break;
        }
      }
      // New mutation before any verification → not verified, stop looking.
      if (MUTATION_TOOLS.has(nm)) break;
    }
  }
  return mut ? verified / mut : null;
}

/**
 * Mean seconds from a user prompt to the next assistant output / thinking /
 * tool call. Ignores gaps ≥ 600s (interrupted sessions). Returns null when
 * no usable deltas were collected.
 *
 * Magic constant: 600 (10 minutes).
 */
export function avgLatency(events: ParsedEvent[]): number | null {
  const deltas: number[] = [];
  const n = events.length;
  for (let i = 0; i < n; i++) {
    const e = events[i];
    if (!e || e.kind !== USER_PROMPT || !e.ts) continue;
    for (let j = i + 1; j < n; j++) {
      const nxt = events[j];
      if (!nxt) continue;
      if (
        (nxt.kind === ASSISTANT_TEXT || nxt.kind === THINKING || nxt.kind === TOOL_CALL) &&
        nxt.ts
      ) {
        const d = (nxt.ts.getTime() - e.ts.getTime()) / 1000;
        if (0 <= d && d < 600) deltas.push(d);
        break;
      }
    }
  }
  if (deltas.length === 0) return null;
  return deltas.reduce((a, b) => a + b, 0) / deltas.length;
}
