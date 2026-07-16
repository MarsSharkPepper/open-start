//! Canonical `Event` / `SessionRef` models, `TranscriptSource` trait, and shared
//! parsing helpers (`parse_ts`, `normalize_project`, `iter_jsonl`).
//!
//! Port of `sources/base.py`. The `parse_ts` epoch heuristic (`abs(v) > 1e12`
//! ⇒ milliseconds, else seconds) and the trailing-`Z` handling must match
//! Python exactly — golden tests depend on it.
