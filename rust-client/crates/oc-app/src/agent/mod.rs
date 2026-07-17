//! Agent loop driver + event types.
//!
//! Port of `analysis/coder_profile/agent/runner.py:200-294`. Drives the
//! `/v1/messages` SSE stream, dispatches tool_use blocks via oc-core's
//! `ToolContext`, feeds tool_results back into the next turn, and exits on
//! `stop_reason == "end_turn"`, a 120-turn cap, or unrecoverable error.
//!
//! All incremental activity is surfaced via [`AgentEvent`] over an mpsc
//! channel so the TUI can render the process live.

pub mod driver;
pub mod events;
pub mod sources;

#[allow(unused_imports)]
pub use driver::{AgentDriver, AgentOutcome, MAX_AGENT_ITERATIONS};
#[allow(unused_imports)]
pub use events::{AgentEvent, DoneReason};
