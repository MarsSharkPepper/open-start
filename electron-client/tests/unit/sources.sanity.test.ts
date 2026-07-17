/**
 * Sources sanity check: parse the cc + codex fixtures, assert the event
 * sequence matches the Python selftest expectations. This is a coarse check
 * before metrics are ported; the byte-exact golden test comes once metrics
 * land (Phase 1 task #21).
 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { ClaudeCodeSource } from '#/sources/claude_code';
import { CodexSource } from '#/sources/codex';
import type { ParsedEvent, SessionRef } from '#/sources/base';

const FIXTURES = join(process.cwd(), 'tests', 'golden', 'fixtures');

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of iter) out.push(x);
  return out;
}

function kinds(events: ParsedEvent[]): Record<string, number> {
  const k: Record<string, number> = {};
  for (const e of events) k[e.kind] = (k[e.kind] ?? 0) + 1;
  return k;
}

describe('ClaudeCodeSource', () => {
  it('discovers sess-cc-1.jsonl', async () => {
    const src = new ClaudeCodeSource();
    const root = join(FIXTURES, 'cc');
    const refs = await src.discover(root);
    expect(refs.length).toBe(1);
    expect(refs[0]?.project).toBe('demo-cc');
    expect(refs[0]?.session_id).toBe('sess-cc-1');
  });

  it('parses events matching selftest counts', async () => {
    const src = new ClaudeCodeSource();
    const refs = await src.discover(join(FIXTURES, 'cc'));
    const ref = refs[0] as SessionRef;
    const events = await collect(src.loadSession(ref));
    const k = kinds(events);
    // selftest.py:46-49
    expect(k['user_prompt'] ?? 0).toBe(2);
    expect(k['tool_call'] ?? 0).toBe(4);
    expect(k['tool_result'] ?? 0).toBe(4);
    expect(k['assistant_text'] ?? 0).toBeGreaterThanOrEqual(2);
  });
});

describe('CodexSource', () => {
  it('discovers rollout-sess-codex-1.jsonl', async () => {
    const src = new CodexSource();
    const root = join(FIXTURES, 'codex');
    const refs = await src.discover(root);
    expect(refs.length).toBe(1);
    // project comes from session_meta.payload.cwd basename
    expect(refs[0]?.project).toBe('demo-codex');
  });

  it('parses events matching selftest counts', async () => {
    const src = new CodexSource();
    const refs = await src.discover(join(FIXTURES, 'codex'));
    const ref = refs[0] as SessionRef;
    const events = await collect(src.loadSession(ref));
    const k = kinds(events);
    // selftest.py:71-74
    expect(k['user_prompt'] ?? 0).toBe(2);
    expect(k['tool_call'] ?? 0).toBe(1);
    expect(k['tool_result'] ?? 0).toBe(1);
    expect(k['thinking'] ?? 0).toBe(1);
  });
});
