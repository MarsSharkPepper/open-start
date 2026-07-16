//! open-context desktop client (Rust + Ratatui).
//!
//! Phase 1 builds `oc-core`; this binary gains the gateway, agent loop, and
//! TUI in later phases. For now it only proves the workspace edge is live.

fn main() -> anyhow::Result<()> {
    println!(
        "open-context rust client {} — scaffold",
        oc_core::SCAFFOLD_VERSION
    );
    Ok(())
}
