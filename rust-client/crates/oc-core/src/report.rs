//! Markdown rendering, rules-based narrative, skill-tier inference.
//!
//! Port of `report.py`. Project report (9 sections) + aggregate report
//! (4 sections). `infer_skill_tier` thresholds (资深/进阶/初学) are a contract
//! — the agent's advice varies by tier, so Rust must classify identically.
