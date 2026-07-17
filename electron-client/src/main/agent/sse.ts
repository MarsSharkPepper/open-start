/**
 * Anthropic SSE content-block accumulator.
 *
 * Consumes the SSE event sequence emitted by python-server's /v1/messages
 * (which passes through the SDK stream unchanged):
 *
 *   message_start         → message envelope {id, role, model, usage}
 *   content_block_start   → starts block at index N
 *                            type: text | thinking | tool_use | redacted_thinking
 *   content_block_delta   → appends to block at index N
 *                            delta.type: text_delta | thinking_delta | input_json_delta
 *   content_block_stop    → finalizes block at index N
 *   message_delta         → final stop_reason + usage
 *   message_stop          → stream terminates
 *
 * Tool-use input is streamed as `input_json_delta` fragments whose
 * `partial_json` is concatenated and parsed on content_block_stop (or at
 * stream end). Empty string → empty object (Anthropic emits no deltas when
 * the tool has no arguments).
 *
 * Emits high-level AgentEvent's the renderer can render directly, and at the
 * end hands back the assembled assistant content blocks in the shape
 * expected for the next request's `messages` array.
 */

// ─── AgentEvent (the IPC payload, mirrored in preload) ───────────────────
export type AgentEvent =
  | { type: 'turn_start'; iteration: number }
  | { type: 'stream_open'; messageId: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_use_start'; id: string; name: string }
  | { type: 'tool_use_input_delta'; id: string; partial: string }
  | { type: 'tool_result'; id: string; name: string; result: Record<string, unknown> }
  | { type: 'turn_end'; stop_reason: string | null }
  | { type: 'nudge_injected' }
  | { type: 'done'; reason: 'end_turn' | 'max_iterations' | 'aggregate_submitted' | { error: string } };

// ─── Anthropic content block shapes (the bits we touch) ──────────────────
interface TextBlock {
  type: 'text';
  text: string;
}
interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
}
interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}
export type AssistantBlock = TextBlock | ThinkingBlock | ToolUseBlock;

interface AssistantMessage {
  role: 'assistant';
  content: AssistantBlock[];
}

// ─── per-block accumulator state ─────────────────────────────────────────
interface BlockState {
  type: 'text' | 'thinking' | 'tool_use';
  // text/thinking: accumulated string
  // tool_use: name + id + accumulated partial JSON
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  inputJson?: string;
}

export interface AccumulatorResult {
  /** Assistant message to append to the conversation's `messages` array. */
  message: AssistantMessage;
  /** Final stop_reason from message_delta (null if absent). */
  stopReason: string | null;
  /** usage from message_start (input_tokens) + message_delta (output_tokens). */
  usage: { input_tokens: number; output_tokens: number };
}

/**
 * Accumulator. Construct one per SSE stream; feed `{event, data}` tuples;
 * collect emitted AgentEvent's via the callback; call `.result()` after the
 * stream ends to get the assembled assistant message.
 */
export class SseAccumulator {
  private blocks = new Map<number, BlockState>();
  private order: number[] = [];
  private message: AssistantMessage = { role: 'assistant', content: [] };
  private stopReason: string | null = null;
  private usage = { input_tokens: 0, output_tokens: 0 };
  private messageId = '';
  private streamOpenedEmitted = false;

  constructor(private readonly emit: (e: AgentEvent) => void) {}

  /**
   * Feed one SSE event. `data` is the raw `data:` payload string — typically
   * JSON, but may be Anthropic's literal sentinel `"[DONE]"` (handled by the
   * caller before reaching here, but defensively ignored if it slips through).
   */
  feed(event: string | null, data: string): void {
    if (data === '[DONE]') return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return; // malformed line — drop
    }
    if (!this.streamOpenedEmitted) {
      this.streamOpenedEmitted = true;
      // stream_open is fired on first non-DONE payload; messageId may not be
      // known yet (Anthropic's first event is message_start which carries it).
    }

    const t = event ?? (payload['type'] as string | undefined) ?? '';
    switch (t) {
      case 'message_start':
        this.handleMessageStart(payload);
        break;
      case 'content_block_start':
        this.handleBlockStart(payload);
        break;
      case 'content_block_delta':
        this.handleBlockDelta(payload);
        break;
      case 'content_block_stop':
        this.handleBlockStop(payload);
        break;
      case 'message_delta':
        this.handleMessageDelta(payload);
        break;
      case 'message_stop':
        // no-op; turn_end is emitted by the driver after .result()
        break;
      default:
        // ping / error / unknown — ignore (errors handled by the HTTP layer)
        break;
    }
  }

  private handleMessageStart(p: Record<string, unknown>): void {
    const msg = (p['message'] ?? {}) as Record<string, unknown>;
    this.messageId = (msg['id'] as string) ?? '';
    const usage = (msg['usage'] ?? {}) as Record<string, unknown>;
    this.usage.input_tokens = (usage['input_tokens'] as number) ?? 0;
    this.usage.output_tokens = (usage['output_tokens'] as number) ?? 0;
    this.emit({ type: 'stream_open', messageId: this.messageId });
  }

  private handleBlockStart(p: Record<string, unknown>): void {
    const index = p['index'] as number;
    const cb = (p['content_block'] ?? {}) as Record<string, unknown>;
    const type = cb['type'] as BlockState['type'];
    const state: BlockState = { type };
    if (type === 'text') {
      state.text = '';
      // Anthropic may include the first text snippet inline.
      if (typeof cb['text'] === 'string') state.text = cb['text'];
    } else if (type === 'thinking') {
      state.thinking = '';
      if (typeof cb['thinking'] === 'string') state.thinking = cb['thinking'];
    } else if (type === 'tool_use') {
      state.id = (cb['id'] as string) ?? '';
      state.name = (cb['name'] as string) ?? '';
      state.inputJson = '';
      this.emit({ type: 'tool_use_start', id: state.id, name: state.name });
    }
    this.blocks.set(index, state);
    this.order.push(index);
  }

  private handleBlockDelta(p: Record<string, unknown>): void {
    const index = p['index'] as number;
    const delta = (p['delta'] ?? {}) as Record<string, unknown>;
    const state = this.blocks.get(index);
    if (!state) return;
    const dt = delta['type'] as string;
    if (dt === 'text_delta' && state.type === 'text') {
      const txt = (delta['text'] as string) ?? '';
      state.text = (state.text ?? '') + txt;
      this.emit({ type: 'text_delta', text: txt });
    } else if (dt === 'thinking_delta' && state.type === 'thinking') {
      const txt = (delta['thinking'] as string) ?? '';
      state.thinking = (state.thinking ?? '') + txt;
      this.emit({ type: 'thinking_delta', text: txt });
    } else if (dt === 'input_json_delta' && state.type === 'tool_use') {
      const partial = (delta['partial_json'] as string) ?? '';
      state.inputJson = (state.inputJson ?? '') + partial;
      this.emit({ type: 'tool_use_input_delta', id: state.id ?? '', partial });
    }
  }

  private handleBlockStop(p: Record<string, unknown>): void {
    // Nothing additional to emit — block content already streamed via deltas.
    // The finalized block is added to `message.content` in .result().
    void p;
  }

  private handleMessageDelta(p: Record<string, unknown>): void {
    const delta = (p['delta'] ?? {}) as Record<string, unknown>;
    if (typeof delta['stop_reason'] === 'string') {
      this.stopReason = delta['stop_reason'];
    }
    const usage = (p['usage'] ?? {}) as Record<string, unknown>;
    if (typeof usage['output_tokens'] === 'number') {
      this.usage.output_tokens = usage['output_tokens'];
    }
  }

  /** Finalize and return the assembled assistant message + metadata. */
  result(): AccumulatorResult {
    for (const idx of this.order) {
      const state = this.blocks.get(idx);
      if (!state) continue;
      if (state.type === 'text') {
        this.message.content.push({ type: 'text', text: state.text ?? '' });
      } else if (state.type === 'thinking') {
        this.message.content.push({ type: 'thinking', thinking: state.thinking ?? '' });
      } else if (state.type === 'tool_use') {
        let input: Record<string, unknown> = {};
        const raw = state.inputJson ?? '';
        if (raw.length > 0) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              input = parsed as Record<string, unknown>;
            }
          } catch {
            // Malformed partial JSON — fall back to empty input; tools that
            // require arguments will surface the missing-key error themselves.
          }
        }
        this.message.content.push({
          type: 'tool_use',
          id: state.id ?? '',
          name: state.name ?? '',
          input,
        });
      }
    }
    return {
      message: this.message,
      stopReason: this.stopReason,
      usage: this.usage,
    };
  }
}
