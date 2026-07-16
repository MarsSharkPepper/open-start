//! Session / project / global statistics + proficiency signals.
//!
//! Port of `metrics.py`. Reproduces `_MUTATION_TOOLS` / `_VERIFY_TOOLS` and the
//! 6-event verification window. Note the Python quirks carried verbatim:
//! project-level `retry_signals` is always 0, `size_bytes` always 0, and
//! `Counter::most_common` ties resolve in insertion order (Rust must sort
//! stably to match).
