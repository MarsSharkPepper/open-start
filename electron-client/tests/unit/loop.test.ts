/**
 * Agent loop driver unit tests.
 *
 * Uses a scripted mock Gateway that yields canned SSE event sequences. No
 * real HTTP. Exercises the four termination conditions + nudge injection.
 *
 *   1. end_turn        — model says stop_reason=end_turn with no tool_use
 *   2. aggregate_submitted — submit_aggregate returns {ok:true} → early exit
 *   3. max_iterations  — cap exhausted without end_turn or tool_use
 *   4. nudge injection — no tool_use + no end_turn → nudge_injected emitted
 *   5. error propagation — stream throws → done({error})
 *   6. abort signal     — pre-aborted signal → done({error:'aborted'})
 */

import { describe, it, expect } from 'vitest';
import { runAgentLoop } from '#/agent/loop';
import { ToolContext } from '#/agent/tools';
import type { AgentEvent } from '#/agent/sse';
import type { Gateway } from '#/net/client';

// ─── SSE event builders ───────────────────────────────────────────────────

type SseRaw = Array<{ event: string; data: unknown }>;

function textTurn(text: string, stopReason: string = 'end_turn'): SseRaw {
  return [
    { event: 'message_start', data: { message: { id: 'm', usage: { input_tokens: 1 } } } },
    { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text } } },
    { event: 'content_block_stop', data: { index: 0 } },
    { event: 'message_delta', data: { delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } } },
    { event: 'message_stop', data: {} },
  ];
}

function toolUseTurn(id: string, name: string, inputJson: string): SseRaw {
  return [
    { event: 'message_start', data: { message: { id: 'm', usage: { input_tokens: 1 } } } },
    { event: 'content_block_start', data: { index: 0, content_block: { type: 'tool_use', id, name } } },
    { event: 'content_block_delta', data: { index: 0, delta: { type: 'input_json_delta', partial_json: inputJson } } },
    { event: 'content_block_stop', data: { index: 0 } },
    { event: 'message_delta', data: { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } } },
    { event: 'message_stop', data: {} },
  ];
}

// ─── mock Gateway ─────────────────────────────────────────────────────────
//
// Only the surface the loop touches: streamMessages() returning an async
// iterable of {event, data}. Each call pops the next scripted sequence.

class MockGateway {
  readonly scripts: SseRaw[];
  public calls = 0;
  public lastBody: Record<string, unknown> | null = null;

  constructor(scripts: SseRaw[]) {
    this.scripts = scripts;
  }

  async *streamMessages(
    body: Record<string, unknown>,
    _signal?: AbortSignal,
  ): AsyncIterable<{ event: string | null; data: string }> {
    this.calls += 1;
    this.lastBody = body;
    const script = this.scripts.shift() ?? [];
    for (const e of script) {
      yield { event: e.event, data: JSON.stringify(e.data) };
    }
  }
}

// Cast helper: the loop only needs streamMessages, but TS wants a Gateway.
function asGateway(g: MockGateway): Gateway {
  return g as unknown as Gateway;
}

// ─── empty ToolContext ────────────────────────────────────────────────────

function emptyContext(): ToolContext {
  return new ToolContext(new Map(), new Map(), {});
}

// ─── tests ────────────────────────────────────────────────────────────────

describe('runAgentLoop', () => {
  it('terminates on end_turn (no tool_use)', async () => {
    const gw = new MockGateway([
      textTurn('done.', 'end_turn'),
    ]);
    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: (e) => events.push(e),
      maxIterations: 5,
    });

    expect(result.reason).toBe('end_turn');
    expect(result.iterations).toBe(1);
    expect(result.aggregateSubmitted).toBe(false);
    expect(events.find((e) => e.type === 'done')).toEqual({ type: 'done', reason: 'end_turn' });
  });

  it('terminates on submit_aggregate returning {ok:true}', async () => {
    const gw = new MockGateway([
      // Turn 1: call submit_aggregate.
      toolUseTurn('tu_1', 'submit_aggregate', JSON.stringify({ growth_advice: ['x'] })),
    ]);
    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: (e) => events.push(e),
      maxIterations: 5,
    });

    expect(result.reason).toBe('aggregate_submitted');
    expect(result.iterations).toBe(1);
    expect(result.aggregateSubmitted).toBe(true);
    // The loop must NOT make a second stream call after aggregate succeeds.
    expect(gw.calls).toBe(1);
    // tool_result for submit_aggregate is emitted, then done.
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult).toMatchObject({ type: 'tool_result', id: 'tu_1', name: 'submit_aggregate' });
  });

  it('does NOT early-exit when submit_aggregate returns {ok:false}', async () => {
    // Force a duplicate submission: first succeeds, second fails. But the
    // loop exits after the first success, so we can only test that a failed
    // submit_aggregate (e.g. on an already-aggregated context) doesn't trip
    // the early-exit. We pre-seed the context with an aggregate.
    const ctx = emptyContext();
    ctx.aggregateNarrative = { growth_advice: [], cross_project_patterns: [] };

    const gw = new MockGateway([
      toolUseTurn('tu_1', 'submit_aggregate', '{}'), // returns {error:'...'}
      textTurn('done.', 'end_turn'),
    ]);
    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: ctx,
      emit: (e) => events.push(e),
      maxIterations: 5,
    });

    expect(result.reason).toBe('end_turn');
    expect(result.iterations).toBe(2);
    expect(result.aggregateSubmitted).toBe(false);
    expect(gw.calls).toBe(2); // kept going
  });

  it('hits max_iterations when model never ends or uses tools', async () => {
    // Each turn: text-only, stop_reason='tool_use' (suspicious but legal —
    // the loop only treats end_turn specially, otherwise nudges).
    const gw = new MockGateway([
      textTurn('thinking only', 'tool_use'),
      textTurn('still thinking', 'tool_use'),
      textTurn('again', 'tool_use'),
    ]);
    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: (e) => events.push(e),
      maxIterations: 3,
    });

    expect(result.reason).toBe('max_iterations');
    expect(result.iterations).toBe(3);
    // Every non-terminal turn emits a nudge_injected.
    const nudges = events.filter((e) => e.type === 'nudge_injected');
    expect(nudges.length).toBe(3);
  });

  it('emits nudge_injected when turn has neither tool_use nor end_turn', async () => {
    const gw = new MockGateway([
      textTurn('hmm', null as unknown as string), // no stop_reason
      textTurn('ok', 'end_turn'),
    ]);
    const events: AgentEvent[] = [];
    await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: (e) => events.push(e),
      maxIterations: 5,
    });
    expect(events.filter((e) => e.type === 'nudge_injected').length).toBe(1);
  });

  it('propagates stream errors as done({error})', async () => {
    const gw = new MockGateway([]); // empty script + erroring stream
    gw.streamMessages = async function* (): AsyncIterable<{ event: string | null; data: string }> {
      this.calls += 1;
      throw new Error('upstream down');
    };
    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: (e) => events.push(e),
      maxIterations: 5,
    });
    expect(result.reason).toEqual({ error: 'upstream down' });
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({ type: 'done', reason: { error: 'upstream down' } });
  });

  it('honors a pre-aborted signal', async () => {
    const gw = new MockGateway([textTurn('never reached', 'end_turn')]);
    const events: AgentEvent[] = [];
    const controller = new AbortController();
    controller.abort();
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: (e) => events.push(e),
      maxIterations: 5,
      signal: controller.signal,
    });
    expect(result.reason).toEqual({ error: 'aborted' });
    expect(gw.calls).toBe(0);
  });

  it('dispatches multiple tool_use blocks in one turn, then continues', async () => {
    const ctx = emptyContext();
    const gw = new MockGateway([
      // Turn 1: two tool_use blocks back-to-back (no input needed for these).
      [
        ...toolUseTurn('tu_a', 'list_sources', '{}'),
        // The accumulator indexes by `index`; we need a second tool_use in
        // the same message. Build inline to control the block index:
      ],
    ]);
    // Replace the first script with a multi-block message manually.
    gw.scripts[0] = [
      { event: 'message_start', data: { message: { id: 'm', usage: { input_tokens: 1 } } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'tool_use', id: 'tu_a', name: 'list_sources' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'content_block_start', data: { index: 1, content_block: { type: 'tool_use', id: 'tu_b', name: 'list_projects' } } },
      { event: 'content_block_stop', data: { index: 1 } },
      { event: 'message_delta', data: { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } } },
      { event: 'message_stop', data: {} },
    ];
    gw.scripts.push(textTurn('done.', 'end_turn'));

    const events: AgentEvent[] = [];
    const result = await runAgentLoop({
      gateway: asGateway(gw),
      context: ctx,
      emit: (e) => events.push(e),
      maxIterations: 5,
    });

    expect(result.reason).toBe('end_turn');
    expect(result.iterations).toBe(2);
    const toolResults = events.filter((e) => e.type === 'tool_result');
    expect(toolResults.map((t) => (t as { id: string }).id)).toEqual(['tu_a', 'tu_b']);
    expect(ctx.toolCallLog).toEqual(['list_sources', 'list_projects(source=null)']);
  });

  it('includes tools in the request body sent to the gateway', async () => {
    const gw = new MockGateway([textTurn('done.', 'end_turn')]);
    await runAgentLoop({
      gateway: asGateway(gw),
      context: emptyContext(),
      emit: () => undefined,
      maxIterations: 1,
    });
    expect(gw.lastBody).not.toBeNull();
    const body = gw.lastBody as Record<string, unknown>;
    expect(Array.isArray(body['tools'])).toBe(true);
    expect((body['tools'] as Array<{ name: string }>).length).toBeGreaterThan(0);
    expect((body['tools'] as Array<{ name: string }>)[0]!.name).toBe('list_sources');
    // RUBRIC text is the system prompt.
    const sys = body['system'] as Array<Record<string, unknown>>;
    expect(sys[0]!['type']).toBe('text');
    expect(typeof sys[0]!['text']).toBe('string');
  });
});
