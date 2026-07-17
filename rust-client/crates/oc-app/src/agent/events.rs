//! Events emitted by the agent loop to its subscriber (CLI printer or TUI).
//!
//! These are intentionally one-way notifications — the loop does not block on
//! acknowledgement. If the subscriber is slow, mpsc backpressure will slow
//! the loop naturally via `send().await`.
//!
//! All variants are public API consumed by the upcoming TUI; dead-code
//! warnings are silenced until Phase 3b wires them up.
#![allow(dead_code)]

/// A single loop-side update. Cloned cheaply (small strings).
#[derive(Clone, Debug)]
pub enum AgentEvent {
    /// A new turn iteration begins. `iteration` is 1-indexed for display.
    TurnStart { iteration: usize },
    /// SSE connection for the current turn is open; deltas will follow.
    StreamOpen,
    /// Incremental text from a `text_delta` (typing effect).
    TextDelta { text: String },
    /// Incremental text from a `thinking_delta` (typically folded in UI).
    ThinkingDelta { thinking: String },
    /// A `tool_use` block started. `id` + `name` are known up front; input
    /// arrives via subsequent `ToolUseInputDelta`s.
    ToolUseStart { id: String, name: String },
    /// Partial JSON chunk for a tool_use input. Concatenated client-side;
    /// the full input is only available after the tool executes.
    ToolUseInputDelta { id: String, partial: String },
    /// A tool finished executing. `result` is the JSON string returned by
    /// `ToolContext::call` — the TUI may render it collapsibly.
    ToolResult {
        id: String,
        name: String,
        result: String,
    },
    /// One assistant turn completed; the model returned this stop_reason
    /// (None if the stream cut off without `message_delta`).
    TurnEnd { stop_reason: Option<String> },
    /// The nudge user-message was injected because the assistant stopped
    /// without `end_turn` and without any `tool_use` blocks.
    NudgeInjected,
    /// Whole agent run finished. Always emitted exactly once, last.
    Done { reason: DoneReason },
}

#[derive(Clone, Debug)]
pub enum DoneReason {
    /// Assistant returned `stop_reason == "end_turn"` — normal completion.
    EndTurn,
    /// Hit the iteration cap (`MAX_AGENT_ITERATIONS`). Partial state kept.
    MaxIterations,
    /// Unrecoverable error mid-loop (network, accumulator, etc.).
    Error(String),
}

impl DoneReason {
    pub fn is_success(&self) -> bool {
        matches!(self, DoneReason::EndTurn)
    }
}
