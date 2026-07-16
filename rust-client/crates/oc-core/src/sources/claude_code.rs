//! Claude Code adapter: `~/.claude/projects/*/<session-id>.jsonl`.
//!
//! Port of `sources/claude_code.py`. Watch the polymorphic `message.content`
//! (string vs array of blocks), `<command-name>` + `/word` command extraction,
//! and the `tool_use_id` → tool-name forward reference map.
