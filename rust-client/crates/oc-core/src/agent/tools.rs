//! Agent tool definitions, `ToolContext`, and pure-logic dispatch.
//!
//! Port of `agent/tools.py`. 11 tools split into exploration / gated-peek /
//! submit groups. Privacy gating (`no_samples`, `full_context`,
//! `project_context`) changes tool availability — semantics must match Python
//! since the TUI exposes these as toggles.
