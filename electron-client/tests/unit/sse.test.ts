/**
 * SSE accumulator unit tests. Feeds recorded event sequences directly into
 * SseAccumulator.feed(event, data) — no Gateway, no HTTP.
 *
 * Covers:
 *   - text/thinking/tool_use block assembly
 *   - input_json_delta concatenation + final JSON parse
 *   - empty tool_use input → {} (Anthropic emits no deltas)
 *   - usage aggregation (input_tokens from message_start, output from message_delta)
 *   - stop_reason propagation
 *   - AgentEvent emission order
 */

import { describe, it, expect } from 'vitest';
import { SseAccumulator, type AgentEvent } from '#/agent/sse';

function feedAll(
  events: Array<{ event: string; data: unknown }>,
): { emitted: AgentEvent[]; acc: SseAccumulator } {
  const emitted: AgentEvent[] = [];
  const acc = new SseAccumulator((e) => emitted.push(e));
  for (const e of events) {
    acc.feed(e.event, JSON.stringify(e.data));
  }
  return { emitted, acc };
}

describe('SseAccumulator', () => {
  it('assembles a text block from start + deltas', () => {
    const { emitted, acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm1', usage: { input_tokens: 10 } } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text: 'Hello' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text: ', ' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text: 'world.' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_delta', data: { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } } },
      { event: 'message_stop', data: {} },
    ]);

    const result = acc.result();
    expect(result.stopReason).toBe('end_turn');
    expect(result.message.content).toEqual([{ type: 'text', text: 'Hello, world.' }]);
    expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 5 });

    // AgentEvent order: stream_open, 3x text_delta, turn_end is emitted by caller.
    expect(emitted).toEqual([
      { type: 'stream_open', messageId: 'm1' },
      { type: 'text_delta', text: 'Hello' },
      { type: 'text_delta', text: ', ' },
      { type: 'text_delta', text: 'world.' },
    ]);
  });

  it('assembles a thinking block', () => {
    const { emitted, acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm2' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'thinking', thinking: '' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_stop', data: {} },
    ]);
    const result = acc.result();
    expect(result.message.content).toEqual([{ type: 'thinking', thinking: 'hmm' }]);
    expect(emitted.find((e) => e.type === 'thinking_delta')).toEqual({ type: 'thinking_delta', text: 'hmm' });
  });

  it('assembles tool_use with input_json_delta fragments', () => {
    const { emitted, acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm3' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'peek_file' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'input_json_delta', partial_json: '"/tmp/a","lines":10}' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_stop', data: {} },
    ]);
    const result = acc.result();
    expect(result.message.content).toEqual([
      { type: 'tool_use', id: 'tu_1', name: 'peek_file', input: { path: '/tmp/a', lines: 10 } },
    ]);
    expect(emitted).toContainEqual({ type: 'tool_use_start', id: 'tu_1', name: 'peek_file' });
    expect(emitted).toContainEqual({ type: 'tool_use_input_delta', id: 'tu_1', partial: '{"path":' });
    expect(emitted).toContainEqual({ type: 'tool_use_input_delta', id: 'tu_1', partial: '"/tmp/a","lines":10}' });
  });

  it('treats empty input_json as empty object', () => {
    const { acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm4' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'tool_use', id: 'tu_2', name: 'list_sources' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_stop', data: {} },
    ]);
    const result = acc.result();
    expect(result.message.content).toEqual([
      { type: 'tool_use', id: 'tu_2', name: 'list_sources', input: {} },
    ]);
  });

  it('falls back to empty input on malformed partial_json', () => {
    const { acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm5' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'tool_use', id: 'tu_3', name: 'peek_file' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'input_json_delta', partial_json: '{not json' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_stop', data: {} },
    ]);
    const result = acc.result();
    expect(result.message.content[0]).toMatchObject({ type: 'tool_use', input: {} });
  });

  it('preserves multi-block order (text, thinking, tool_use)', () => {
    const { acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm6' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text: 'A' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'content_block_start', data: { index: 1, content_block: { type: 'thinking', thinking: '' } } },
      { event: 'content_block_delta', data: { index: 1, delta: { type: 'thinking_delta', thinking: 'B' } } },
      { event: 'content_block_stop', data: { index: 1 } },
      { event: 'content_block_start', data: { index: 2, content_block: { type: 'tool_use', id: 'tu_4', name: 'noop' } } },
      { event: 'content_block_stop', data: { index: 2 } },
      { event: 'message_stop', data: {} },
    ]);
    const result = acc.result();
    expect(result.message.content.map((b) => b.type)).toEqual(['text', 'thinking', 'tool_use']);
  });

  it('drops malformed data lines without throwing', () => {
    const emitted: AgentEvent[] = [];
    const acc = new SseAccumulator((e) => emitted.push(e));
    acc.feed('content_block_delta', 'not-json');
    acc.feed(null, '{"type":"ping"}');
    expect(emitted.length).toBe(0);
    expect(acc.result().message.content).toEqual([]);
  });

  it('ignores [DONE] sentinel', () => {
    const { acc } = feedAll([
      { event: 'message_start', data: { message: { id: 'm7' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: 'hi' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_stop', data: {} },
    ]);
    // Direct feed of [DONE] — should be a no-op.
    acc.feed(null, '[DONE]');
    const result = acc.result();
    expect(result.message.content).toEqual([{ type: 'text', text: 'hi' }]);
  });
});
