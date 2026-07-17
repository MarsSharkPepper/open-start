/**
 * Agent loop driver — the SSE-aware analogue of Python's
 * `coder_profile/agent/runner.py::_run_agent_loop`.
 *
 * Differences from the Python original:
 *   - The Python runner uses synchronous `messages.create()`; we drive the
 *     python-server's `/v1/messages` SSE stream (the gateway exposes it as
 *     an async iterable of `{event, data}`).
 *   - We emit AgentEvent's on every block delta so the renderer can render
 *     thinking / text / tool_use cards progressively.
 *   - Cap is the same: 120 iterations.
 *
 * Termination conditions:
 *   1. Model emits `stop_reason == "end_turn"` → done('end_turn')
 *   2. submit_aggregate tool succeeded on this iteration →
 *      done('aggregate_submitted') — exits early without burning more turns
 *   3. 120 iterations exhausted → done('max_iterations')
 *   4. Stream or tool throws → done({error})
 *
 * Nudge injection (matches Python runner.py ~line 290): when a turn ends
 * with no tool_use AND no end_turn, push a user message
 *   "请继续。如果所有项目和聚合都已提交,直接停止即可。"
 * and continue. Emits `nudge_injected` so the renderer can show the prompt.
 */

import type { Gateway } from '../net/client';
import type { ToolContext } from './tools';
import { TOOL_DEFINITIONS } from './tools';
import { SseAccumulator, type AgentEvent, type AssistantBlock } from './sse';
import { RUBRIC, buildKickoff, NUDGE } from './prompt';

const MAX_ITERATIONS = 120;
const DEFAULT_MODEL = 'claude-opus-4-6';
/** Per-turn output budget. Matches Claude Code's documented default of 32k
 *  output tokens per request (anthropics/claude-code#18963). The server may
 *  cap this lower via `max_tokens_per_request`; AgentRunner.start() reads
 *  the quota endpoint and passes the lower value as `maxTokens`. Exported
 *  so the runner can take the min without duplicating the constant. */
export const DEFAULT_MAX_TOKENS = 32_000;

export interface AgentLoopOptions {
  gateway: Gateway;
  context: ToolContext;
  /** Renderer-side callback — typically `webContents.send('agent:event', e)`. */
  emit: (e: AgentEvent) => void;
  model?: string;
  noSamples?: boolean;
  fullContext?: boolean;
  /** Per-turn max output tokens. Defaults to DEFAULT_MAX_TOKENS. Caller
   *  should pass a lower value when the server's max_tokens_per_request
   *  forces it (otherwise the request is rejected with a 400). */
  maxTokens?: number;
  /** Hard cap; default 120. Lower for tests. */
  maxIterations?: number;
  /** Abort the loop externally. */
  signal?: AbortSignal;
}

// The "reason" variant on the done event. Kept loose to match sse.ts.
type DoneReason =
  | 'end_turn'
  | 'max_iterations'
  | 'aggregate_submitted'
  | { error: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | Array<Record<string, unknown>>;
}

interface ToolResultContent {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
}

/**
 * Run the agent loop. Resolves when the loop terminates (end_turn, max cap,
 * submit_aggregate, or error). The `emit` callback receives every AgentEvent
 * inline — callers don't need to await this future to see progress.
 */
export async function runAgentLoop(opts: AgentLoopOptions): Promise<{
  reason: DoneReason;
  iterations: number;
  narratives: number;
  aggregateSubmitted: boolean;
}> {
  const {
    gateway,
    context,
    emit,
    model = DEFAULT_MODEL,
    noSamples = false,
    fullContext = false,
    maxTokens = DEFAULT_MAX_TOKENS,
    maxIterations = MAX_ITERATIONS,
    signal,
  } = opts;

  const kickoff = buildKickoff({ noSamples, fullContext });
  const messages: AnthropicMessage[] = [{ role: 'user', content: kickoff }];
  let iterations = 0;
  let aggregateSubmitted = false;

  while (iterations < maxIterations) {
    if (signal?.aborted) {
      const r: DoneReason = { error: 'aborted' };
      emit({ type: 'done', reason: r });
      return { reason: r, iterations, narratives: context.narratives.size, aggregateSubmitted };
    }

    iterations += 1;
    emit({ type: 'turn_start', iteration: iterations });

    const acc = new SseAccumulator(emit);
    let stopReason: string | null = null;
    let assistantBlocks: AssistantBlock[] = [];
    let streamError: Error | null = null;

    try {
      const stream = gateway.streamMessages(
        {
          model,
          max_tokens: maxTokens,
          system: [{ type: 'text', text: RUBRIC }],
          tools: TOOL_DEFINITIONS.map((d) => ({
            name: d.name,
            description: d.description,
            input_schema: d.input_schema,
          })),
          messages: messages as unknown as Record<string, unknown>[],
          // Adaptive thinking keeps token cost down for routine turns.
          thinking: { type: 'adaptive' },
        },
        signal,
      );

      for await (const ev of stream) {
        acc.feed(ev.event, ev.data);
      }
      const result = acc.result();
      stopReason = result.stopReason;
      assistantBlocks = result.message.content;
    } catch (e) {
      streamError = e instanceof Error ? e : new Error(String(e));
    }

    if (streamError !== null) {
      const r: DoneReason = { error: streamError.message };
      emit({ type: 'done', reason: r });
      return { reason: r, iterations, narratives: context.narratives.size, aggregateSubmitted };
    }

    // Append the assistant turn to the conversation history.
    messages.push({
      role: 'assistant',
      content: assistantBlocks as unknown as Array<Record<string, unknown>>,
    });
    emit({ type: 'turn_end', stop_reason: stopReason });

    // Collect tool_use blocks in order.
    const toolUses = assistantBlocks.filter(
      (b): b is Extract<AssistantBlock, { type: 'tool_use' }> => b.type === 'tool_use',
    );

    if (toolUses.length > 0) {
      // Dispatch each tool, then assemble a single user message containing
      // all tool_result blocks (Anthropic accepts multiple tool_results per
      // user turn when they share a parent assistant turn).
      const toolResults: ToolResultContent[] = [];
      for (const tu of toolUses) {
        const result = await context.call(tu.name, tu.input);
        emit({ type: 'tool_result', id: tu.id, name: tu.name, result });
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: JSON.stringify(result, null, 2),
        });
        if (tu.name === 'submit_aggregate' && result['ok'] === true) {
          aggregateSubmitted = true;
        }
      }
      messages.push({
        role: 'user',
        content: toolResults as unknown as Array<Record<string, unknown>>,
      });
      if (aggregateSubmitted) {
        // The model has signaled completion. Don't burn another turn.
        emit({ type: 'done', reason: 'aggregate_submitted' });
        return { reason: 'aggregate_submitted', iterations, narratives: context.narratives.size, aggregateSubmitted };
      }
      continue;
    }

    // No tool_use this turn. If model said end_turn, we're done.
    if (stopReason === 'end_turn') {
      emit({ type: 'done', reason: 'end_turn' });
      return { reason: 'end_turn', iterations, narratives: context.narratives.size, aggregateSubmitted };
    }

    // Model neither used a tool nor said end_turn — inject nudge, continue.
    emit({ type: 'nudge_injected' });
    messages.push({ role: 'user', content: NUDGE });
  }

  // Cap exhausted.
  emit({ type: 'done', reason: 'max_iterations' });
  return {
    reason: 'max_iterations',
    iterations,
    narratives: context.narratives.size,
    aggregateSubmitted,
  };
}
