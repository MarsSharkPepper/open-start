/**
 * Agent store. Subscribes to `window.oc.onAgentEvent` and folds the SSE event
 * stream into a list of cards the ProcessFeed can render.
 *
 * Card model (one card per "block" the assistant produces):
 *   - thinking: stream of thinking_delta
 *   - text:     stream of text_delta
 *   - tool_use: starts on tool_use_start, accumulates input_json_delta,
 *               resolves with the matching tool_result
 *
 * The store also tracks run status (idle / running / done) and aggregates the
 * final report from submit_narrative + submit_aggregate tool_result payloads.
 */

import { create } from 'zustand';
import type { AgentEvent, DoneReason } from '../types';

export type RunStatus = 'idle' | 'running' | 'done' | 'error';

export interface ToolUseCard {
  kind: 'tool_use';
  id: string;
  name: string;
  inputPartial: string;
  input?: Record<string, unknown>;
  result?: Record<string, unknown>;
}

export interface ThinkingCard {
  kind: 'thinking';
  text: string;
}

export interface TextCard {
  kind: 'text';
  text: string;
}

export interface MetaCard {
  kind: 'meta';
  variant: 'turn_start' | 'nudge_injected' | 'turn_end';
  iteration?: number;
  stopReason?: string | null;
}

export interface ErrorCard {
  kind: 'error';
  message: string;
}

export type Card = ToolUseCard | ThinkingCard | TextCard | MetaCard | ErrorCard;

interface SubmittedNarrative {
  source: string;
  project: string;
  tier: string;
  tier_evidence: string;
  persona: string[];
  strengths: string[];
  weaknesses: string[];
  usage_tips: string[];
  growth_advice: string[];
}

interface Aggregate {
  growth_advice: string[];
  cross_project_patterns: string[];
}

interface AgentStore {
  status: RunStatus;
  cards: Card[];
  iteration: number;
  doneReason: DoneReason | null;
  narratives: SubmittedNarrative[];
  aggregate: Aggregate | null;
  error: string | null;

  subscribe(): () => void;
  reset(): void;
  /** Dismiss the current error message (keeps status:'error' so the run's
   *  failed state remains visible in the status indicator). Starting a new
   *  run via `start()` calls `reset()` which also clears the error. */
  dismissError(): void;
  start(opts?: {
    model?: string;
    noSamples?: boolean;
    fullContext?: boolean;
    source?: string;
    projects?: Array<{ source: string; project: string }>;
  }): Promise<void>;
  cancel(): Promise<void>;
  /** Test-only: feed an event directly without going through IPC. */
  __feed(ev: AgentEvent): void;
}

function ingest(ev: AgentEvent, state: AgentStore): Partial<AgentStore> {
  switch (ev.type) {
    case 'turn_start':
      return {
        iteration: ev.iteration,
        cards: [...state.cards, { kind: 'meta', variant: 'turn_start', iteration: ev.iteration }],
      };
    case 'nudge_injected':
      return { cards: [...state.cards, { kind: 'meta', variant: 'nudge_injected' }] };
    case 'turn_end':
      return { cards: [...state.cards, { kind: 'meta', variant: 'turn_end', stopReason: ev.stop_reason }] };
    case 'thinking_delta': {
      const last = state.cards[state.cards.length - 1];
      if (last && last.kind === 'thinking') {
        const cards = state.cards.slice();
        cards[cards.length - 1] = { ...last, text: last.text + ev.text };
        return { cards };
      }
      return { cards: [...state.cards, { kind: 'thinking', text: ev.text }] };
    }
    case 'text_delta': {
      const last = state.cards[state.cards.length - 1];
      if (last && last.kind === 'text') {
        const cards = state.cards.slice();
        cards[cards.length - 1] = { ...last, text: last.text + ev.text };
        return { cards };
      }
      return { cards: [...state.cards, { kind: 'text', text: ev.text }] };
    }
    case 'tool_use_start':
      return {
        cards: [...state.cards, {
          kind: 'tool_use',
          id: ev.id,
          name: ev.name,
          inputPartial: '',
        }],
      };
    case 'tool_use_input_delta': {
      const idx = state.cards.findIndex((c) => c.kind === 'tool_use' && c.id === ev.id);
      if (idx < 0) return {};
      const cards = state.cards.slice();
      const card = cards[idx] as ToolUseCard;
      cards[idx] = { ...card, inputPartial: card.inputPartial + ev.partial };
      return { cards };
    }
    case 'tool_result': {
      const idx = state.cards.findIndex((c) => c.kind === 'tool_use' && c.id === ev.id);
      const cards = state.cards.slice();
      if (idx >= 0) {
        const card = cards[idx] as ToolUseCard;
        cards[idx] = { ...card, result: ev.result };
        if (card.inputPartial.length > 0) {
          try {
            const parsed = JSON.parse(card.inputPartial);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              cards[idx] = { ...(cards[idx] as ToolUseCard), input: parsed as Record<string, unknown> };
            }
          } catch {
            // Malformed partial — leave input undefined.
          }
        }
      }
      const patch: Partial<AgentStore> = { cards };
      // Also fold submit_* payloads into the report model so ReportView can
      // render them without re-parsing.
      if (ev.name === 'submit_narrative' && ev.result['ok'] === true) {
        const all = [...state.narratives];
        // The submit call's input args were stashed on the card before result.
        const tuCard = idx >= 0 ? (cards[idx] as ToolUseCard) : undefined;
        const input = tuCard?.input ?? {};
        all.push({
          source: String(input['source'] ?? ''),
          project: String(input['project'] ?? ''),
          tier: String(input['tier'] ?? ''),
          tier_evidence: String(input['tier_evidence'] ?? ''),
          persona: asStrList(input['persona']),
          strengths: asStrList(input['strengths']),
          weaknesses: asStrList(input['weaknesses']),
          usage_tips: asStrList(input['usage_tips']),
          growth_advice: asStrList(input['growth_advice']),
        });
        patch.narratives = all;
      } else if (ev.name === 'submit_aggregate' && ev.result['ok'] === true) {
        const tuCard = idx >= 0 ? (cards[idx] as ToolUseCard) : undefined;
        const input = tuCard?.input ?? {};
        patch.aggregate = {
          growth_advice: asStrList(input['growth_advice']),
          cross_project_patterns: asStrList(input['cross_project_patterns']),
        };
      }
      return patch;
    }
    case 'done':
      if (typeof ev.reason === 'object' && 'error' in ev.reason) {
        return { status: 'error', error: ev.reason.error, doneReason: ev.reason };
      }
      return { status: 'done', doneReason: ev.reason };
    case 'stream_open':
    default:
      return {};
  }
}

function asStrList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export const useAgent = create<AgentStore>((set) => ({
  status: 'idle',
  cards: [],
  iteration: 0,
  doneReason: null,
  narratives: [],
  aggregate: null,
  error: null,

  subscribe() {
    return window.oc.onAgentEvent((ev) => {
      set((s) => ingest(ev, s));
    });
  },

  reset() {
    set({
      status: 'idle',
      cards: [],
      iteration: 0,
      doneReason: null,
      narratives: [],
      aggregate: null,
      error: null,
    });
  },

  dismissError() {
    set({ error: null });
  },

  async start(opts) {
    set({ status: 'running', error: null });
    const r = await window.oc.startAgent(opts ?? {});
    if (!r.ok) {
      set({ status: 'error', error: r.error });
    }
    // 'done' event arrives via the subscription and finalizes status.
  },

  async cancel() {
    await window.oc.cancelAgent();
  },

  __feed(ev) {
    set((s) => ingest(ev, s));
  },
}));
