/**
 * Renderer-local type aliases for IPC payloads. Mirror of preload's OcApi
 * signatures — duplicated rather than imported to keep the renderer src tree
 * self-contained (the preload bundle ships to a different JS target).
 */

export type DoneReason =
  | 'end_turn'
  | 'max_iterations'
  | 'aggregate_submitted'
  | { error: string };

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
  | { type: 'done'; reason: DoneReason };

export interface QuotaToday {
  used: number;
  daily_token_limit: number;
  max_tokens_per_request: number;
  window: string;
}

export interface DiscoveredProject {
  name: string;
  sessions: number;
}

export interface DiscoveredSource {
  source: string;
  sessions: number;
  projects: DiscoveredProject[];
}

export type AuthState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'authenticated'; email: string };
