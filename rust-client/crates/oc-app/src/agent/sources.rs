//! Build a `ToolContext` from local CC + Codex transcripts.
//!
//! Discovery uses each adapter's `default_root()`:
//! - CC:     `~/.claude/projects/`
//! - Codex:  `~/.codex/sessions/`
//!
//! Sources with zero sessions are pruned from the registry so the agent
//! doesn't waste turns asking `list_sources` and getting back an empty row.

use std::collections::HashMap;

use anyhow::{anyhow, Result};

use oc_core::agent::tools::ToolContext;
use oc_core::sources::base::{SessionRef, TranscriptSource};
use oc_core::sources::claude_code::ClaudeCodeSource;
use oc_core::sources::codex::CodexSource;

/// Privacy/context flags exposed to the user (CLI or TUI). All default to
/// "developer mode": samples on, full context off, project context on.
#[derive(Clone, Copy, Debug)]
pub struct SourceFlags {
    /// Disable peek_errors / peek_prompts (privacy first).
    pub no_samples: bool,
    /// Wider caps on samples + tool-result context (verbose mode).
    pub full_context: bool,
    /// Enable peek_project_meta / peek_git_activity / peek_file.
    pub project_context: bool,
}

impl Default for SourceFlags {
    fn default() -> Self {
        Self {
            no_samples: false,
            full_context: false,
            project_context: true,
        }
    }
}

/// Discover all local sources and build a ready-to-use ToolContext. Errors
/// if no transcripts are found — the agent can't do anything useful without
/// at least one source.
pub fn build_tool_context(flags: SourceFlags) -> Result<ToolContext> {
    let cc = ClaudeCodeSource::default();
    let codex = CodexSource::default();

    let cc_refs = cc.discover(cc.default_root(), None);
    let codex_refs = codex.discover(codex.default_root(), None);

    let mut refs_by_source: HashMap<String, Vec<SessionRef>> = HashMap::new();
    let mut sources: HashMap<String, Box<dyn TranscriptSource>> = HashMap::new();

    if !cc_refs.is_empty() {
        refs_by_source.insert("claude_code".to_string(), cc_refs);
        sources.insert("claude_code".to_string(), Box::new(cc));
    }
    if !codex_refs.is_empty() {
        refs_by_source.insert("codex".to_string(), codex_refs);
        sources.insert("codex".to_string(), Box::new(codex));
    }

    if refs_by_source.is_empty() {
        return Err(anyhow!(
            "no transcripts found under ~/.claude/projects or ~/.codex/sessions — \
             run Claude Code or Codex CLI at least once before analyzing"
        ));
    }

    Ok(ToolContext::new(
        refs_by_source,
        sources,
        flags.no_samples,
        flags.full_context,
        flags.project_context,
    ))
}

/// Summary of what was discovered, for surfacing to the user before the loop
/// kicks off (e.g. in the TUI sidebar or a CLI prelude).
#[derive(Clone, Debug, Default)]
pub struct DiscoverySummary {
    pub cc_sessions: usize,
    pub cc_projects: usize,
    pub codex_sessions: usize,
    pub codex_projects: usize,
}

impl DiscoverySummary {
    pub fn total_sessions(&self) -> usize {
        self.cc_sessions + self.codex_sessions
    }
    #[allow(dead_code)]
    pub fn total_projects(&self) -> usize {
        self.cc_projects + self.codex_projects
    }
}

/// Peek at what would be discovered without building a full ToolContext.
/// Useful for the TUI's "press Enter to start" prelude.
pub fn peek() -> DiscoverySummary {
    let cc = ClaudeCodeSource::default();
    let codex = CodexSource::default();
    let cc_refs = cc.discover(cc.default_root(), None);
    let codex_refs = codex.discover(codex.default_root(), None);
    let cc_projects: usize = cc_refs
        .iter()
        .map(|r| r.project.as_str())
        .collect::<std::collections::HashSet<_>>()
        .len();
    let codex_projects: usize = codex_refs
        .iter()
        .map(|r| r.project.as_str())
        .collect::<std::collections::HashSet<_>>()
        .len();
    DiscoverySummary {
        cc_sessions: cc_refs.len(),
        cc_projects,
        codex_sessions: codex_refs.len(),
        codex_projects,
    }
}
