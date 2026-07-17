//! Terminal UI built on ratatui + crossterm.
//!
//! Layout (when running):
//!
//! ```text
//! ┌─ open-context ─ quota: 12.3k / 500k ─ status: running turn 4 ───┐
//! ├──────────────┬──────────────────────────────────────────────────┤
//! │ SOURCES     │  [process stream]                                 │
//! │ ▸ cc  4/151 │  turn 1                                          │
//! │ ▸ codex 5/50│  ↳ list_sources → 2 sources                       │
//! │             │  turn 2                                          │
//! │             │  ↳ list_projects → 9 projects                    │
//! │             │  ...                                              │
//! ├──────────────┴──────────────────────────────────────────────────┤
//! │ q quit · ↑↓ scroll · Tab sidebar/process                        │
//! └──────────────────────────────────────────────────────────────────┘
//! ```
//!
//! The agent loop runs in a spawned task and feeds `AgentEvent`s via mpsc.
//! The TUI never blocks on the agent — three-way event select between
//! keyboard input, agent events, and a 30s quota refresh tick.

pub mod app;
pub mod process;
pub mod report;
pub mod sidebar;

pub use app::{run_tui, TuiResult};
