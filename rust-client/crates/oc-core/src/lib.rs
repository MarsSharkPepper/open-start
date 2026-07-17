//! Pure-logic Rust port of `analysis/coder_profile`.
//!
//! Transcripts → normalized [`Event`]s → computed stats → Markdown report, plus
//! the agent tool contract (definitions, RUBRIC, context). No network, no TUI —
//! validated byte-for-byte against `analysis/tests/fixtures` via golden tests.
//!
//! Port of `analysis/coder_profile/` (Python). The Python code is the spec; do
//! not "fix" quirks that match Python output (e.g. `retry_signals` always 0 at
//! project level, `size_bytes` always 0) — golden tests assert against them.

/// Temporary scaffold marker; removed once real modules are exercised by the
/// binary. Keeps the workspace dependency edge live during Phase 1.
pub const SCAFFOLD_VERSION: &str = "0.1.0-scaffold";

pub mod agent;
pub mod metrics;
pub mod project;
pub mod report;
pub mod sources;
