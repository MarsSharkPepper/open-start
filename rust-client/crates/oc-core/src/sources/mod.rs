//! Transcript source adapters.
//!
//! Each adapter normalizes a coding-agent's raw transcript into the canonical
//! [`Event`][base::Event] stream. The metrics + agent layers operate only on
//! that model, so adding a source is "write one adapter".
//!
//! Port of `analysis/coder_profile/sources/`.

pub mod base;
pub mod claude_code;
pub mod codex;
