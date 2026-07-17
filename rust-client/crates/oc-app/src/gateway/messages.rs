//! Streaming `POST /v1/messages` (Anthropic SSE gateway) + accumulator.
//!
//! The python-server re-emits Anthropic-native SSE frames verbatim:
//!   `event: <name>\ndata: <json>\n\n`
//! Terminated by a bare `data: [DONE]\n\n` (no event line).
//!
//! The accumulator converts the stream into:
//! 1. Incremental `AccEvent`s (text deltas, block starts/stops) — fed live to
//!    the TUI/agent loop.
//! 2. A final `Vec<ContentBlock>` — the assembled message, with tool_use
//!    `input` JSON parsed from concatenated `input_json_delta` chunks.
//!
//! `stop_reason` only arrives in `message_delta`, so callers must wait for
//! `AccEvent::MessageStop` (or stream end) before reading it.

use std::collections::HashMap;

use anyhow::{anyhow, Context, Result};
use bytes::{Buf, BytesMut};
use futures_util::Stream;
use serde::{Deserialize, Serialize};

use super::auth::decode_error;

// --------------------------------------------------------------------------- //
// Types — the assembled form of a streamed response.
// --------------------------------------------------------------------------- //

/// A fully-assembled Anthropic content block.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[allow(dead_code)] // consumed by Phase 3 agent loop / TUI rendering
pub enum ContentBlock {
    Text { text: String },
    Thinking { thinking: String },
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
}

/// Incremental event surfaced to the TUI/agent loop as the stream progresses.
#[derive(Clone, Debug)]
#[allow(dead_code)] // consumed by Phase 3 agent loop / TUI rendering
pub enum AccEvent {
    /// First event; carries message id/model + input usage.
    MessageStart {
        id: String,
        model: String,
        usage: serde_json::Value,
    },
    /// A new content block started. ToolUse starts with empty input until
    /// BlockStop finalizes it.
    BlockStart { index: usize, block: ContentBlock },
    /// A delta for an open block. `text`/`thinking` are append-strings; the
    /// TUI prints them as they arrive (typing effect).
    BlockDelta {
        index: usize,
        delta: BlockDelta,
    },
    /// A block is complete. Tool_use blocks now have their `input` parsed.
    BlockStop { index: usize },
    /// Mid-message metadata; carries `stop_reason` when present.
    MessageDelta {
        stop_reason: Option<String>,
        usage: Option<serde_json::Value>,
    },
    /// Stream terminator. Always emitted exactly once before the stream ends.
    MessageStop,
}

#[derive(Clone, Debug)]
#[allow(dead_code)] // consumed by Phase 3 agent loop / TUI rendering
pub enum BlockDelta {
    Text(String),
    Thinking(String),
    /// Partial JSON for a tool_use input. Concatenate; parse at BlockStop.
    ToolInputJson(String),
}

// --------------------------------------------------------------------------- //
// MessageAccumulator — pure logic, no I/O.
// --------------------------------------------------------------------------- //

/// Stateful accumulator. Feed it SSE events; it emits `AccEvent`s for the
/// caller and tracks enough state to assemble the final block list.
///
/// `input_json_delta` chunks arrive as string fragments that must be
/// concatenated and parsed at `content_block_stop` — Anthropic does not
/// guarantee each chunk is valid JSON on its own.
#[derive(Default)]
pub struct MessageAccumulator {
    /// Open + closed blocks, indexed by Anthropic's `index` field.
    blocks: HashMap<usize, ContentBlock>,
    /// Per-tool-use partial JSON string, drained at content_block_stop.
    pending_tool_input: HashMap<usize, String>,
    stop_reason: Option<String>,
    /// Final usage block from `message_delta` (output_tokens etc.).
    final_usage: Option<serde_json::Value>,
    /// IDs we've already emitted BlockStart for, so we don't double-emit.
    started: std::collections::HashSet<usize>,
}

impl MessageAccumulator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one SSE frame. Returns the events to surface (usually 0 or 1).
    ///
    /// Errors only on frames whose shape we can't make sense of — the caller
    /// decides whether to abort the stream or skip.
    pub fn handle(
        &mut self,
        event: &str,
        data: &serde_json::Value,
    ) -> Result<Vec<AccEvent>> {
        match event {
            "message_start" => self.on_message_start(data),
            "content_block_start" => self.on_block_start(data),
            "content_block_delta" => self.on_block_delta(data),
            "content_block_stop" => self.on_block_stop(data),
            "message_delta" => self.on_message_delta(data),
            "message_stop" => Ok(vec![AccEvent::MessageStop]),
            "ping" | "error" => Ok(Vec::new()),
            _ => Ok(Vec::new()), // Unknown — forward silently.
        }
    }

    #[allow(dead_code)]
    pub fn stop_reason(&self) -> Option<&str> {
        self.stop_reason.as_deref()
    }
    #[allow(dead_code)]
    pub fn final_usage(&self) -> Option<&serde_json::Value> {
        self.final_usage.as_ref()
    }
    /// Finalize and return all blocks in index order.
    #[allow(dead_code)]
    pub fn blocks(&self) -> Vec<ContentBlock> {
        let mut indexed: Vec<(usize, &ContentBlock)> = self.blocks.iter().map(|(i, b)| (*i, b)).collect();
        indexed.sort_by_key(|(i, _)| *i);
        indexed.into_iter().map(|(_, b)| b.clone()).collect()
    }

    fn on_message_start(&self, data: &serde_json::Value) -> Result<Vec<AccEvent>> {
        let msg = data.get("message").unwrap_or(data);
        let id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let model = msg.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let usage = msg.get("usage").cloned().unwrap_or(serde_json::Value::Null);
        Ok(vec![AccEvent::MessageStart { id, model, usage }])
    }

    fn on_block_start(&mut self, data: &serde_json::Value) -> Result<Vec<AccEvent>> {
        let index = data
            .get("index")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| anyhow!("content_block_start missing index"))?
            as usize;
        if self.started.contains(&index) {
            return Ok(Vec::new());
        }
        self.started.insert(index);
        // Anthropic wraps the block under `content_block`:
        //   {"type":"content_block_start","index":0,
        //    "content_block":{"type":"text","text":""}}
        let inner = data
            .get("content_block")
            .ok_or_else(|| anyhow!("content_block_start missing content_block"))?;
        let block = match inner.get("type").and_then(|v| v.as_str()) {
            Some("text") => ContentBlock::Text {
                text: inner
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            },
            Some("thinking") => ContentBlock::Thinking {
                thinking: inner
                    .get("thinking")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            },
            Some("tool_use") => ContentBlock::ToolUse {
                id: inner.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                name: inner.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                input: inner
                    .get("input")
                    .cloned()
                    .unwrap_or(serde_json::Value::Object(Default::default())),
            },
            Some(other) => {
                return Err(anyhow!("unknown content_block type: {other}"));
            }
            None => return Err(anyhow!("content_block missing type")),
        };
        self.blocks.insert(index, block.clone());
        Ok(vec![AccEvent::BlockStart { index, block }])
    }

    fn on_block_delta(&mut self, data: &serde_json::Value) -> Result<Vec<AccEvent>> {
        let index = data
            .get("index")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| anyhow!("content_block_delta missing index"))?
            as usize;
        let delta = data.get("delta").ok_or_else(|| anyhow!("content_block_delta missing delta"))?;
        let delta_type = delta
            .get("type")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("delta missing type"))?;
        let acc = match delta_type {
            "text_delta" => {
                let text = delta.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if let Some(ContentBlock::Text { text: t }) = self.blocks.get_mut(&index) {
                    t.push_str(&text);
                }
                BlockDelta::Text(text)
            }
            "thinking_delta" => {
                let thinking = delta.get("thinking").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if let Some(ContentBlock::Thinking { thinking: t }) = self.blocks.get_mut(&index) {
                    t.push_str(&thinking);
                }
                BlockDelta::Thinking(thinking)
            }
            "input_json_delta" => {
                let partial = delta
                    .get("partial_json")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                self.pending_tool_input
                    .entry(index)
                    .or_default()
                    .push_str(&partial);
                BlockDelta::ToolInputJson(partial)
            }
            other => {
                return Err(anyhow!("unknown delta type: {other}"));
            }
        };
        Ok(vec![AccEvent::BlockDelta { index, delta: acc }])
    }

    fn on_block_stop(&mut self, data: &serde_json::Value) -> Result<Vec<AccEvent>> {
        let index = data
            .get("index")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| anyhow!("content_block_stop missing index"))?
            as usize;
        // Finalize tool_use input: parse accumulated partial_json.
        if let Some(partial) = self.pending_tool_input.remove(&index) {
            if let Some(ContentBlock::ToolUse { input, .. }) = self.blocks.get_mut(&index) {
                *input = if partial.is_empty() {
                    serde_json::Value::Object(Default::default())
                } else {
                    serde_json::from_str(&partial).unwrap_or(serde_json::Value::Null)
                };
            }
        }
        Ok(vec![AccEvent::BlockStop { index }])
    }

    fn on_message_delta(&mut self, data: &serde_json::Value) -> Result<Vec<AccEvent>> {
        let stop_reason = data
            .get("delta")
            .and_then(|d| d.get("stop_reason"))
            .and_then(|v| v.as_str())
            .map(String::from);
        if stop_reason.is_some() {
            self.stop_reason = stop_reason.clone();
        }
        let usage = data.get("usage").cloned();
        if usage.is_some() {
            self.final_usage = usage.clone();
        }
        Ok(vec![AccEvent::MessageDelta { stop_reason, usage }])
    }
}

// --------------------------------------------------------------------------- //
// SSE wire-format parsing + stream construction.
// --------------------------------------------------------------------------- //

/// A single SSE frame off the wire, pre-JSON-parse. Internal to the parser.
struct RawFrame {
    event: String,
    data: String,
}

/// Parse one SSE frame from the front of `buf` if a full `\n\n`-delimited
/// chunk is available. Returns `Ok(Some(frame, consumed_bytes))` on success,
/// `Ok(None)` if more data is needed, `Err` on protocol corruption.
fn parse_frame(buf: &[u8]) -> Result<Option<(RawFrame, usize)>> {
    // Find the frame boundary. SSE allows \n\n or \r\n\r\n; the python-server
    // emits \n\n.
    let boundary = match find_subslice(buf, b"\n\n") {
        Some(idx) => idx,
        None => return Ok(None),
    };
    let chunk = &buf[..boundary];
    let mut event = String::new();
    let mut data = String::new();
    for line in chunk.split(|&b| b == b'\n') {
        let line = std::str::from_utf8(line).unwrap_or("");
        if let Some(rest) = line.strip_prefix("event:") {
            event = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("data:") {
            // Multi-line data: concatenate with newlines per SSE spec. The
            // python-server emits single-line data, but tolerate multi-line.
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim());
        }
        // Lines starting with ':' are comments — ignored.
    }
    // +2 for the `\n\n` boundary.
    Ok(Some((RawFrame { event, data }, boundary + 2)))
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|w| w == needle)
}

/// A parsed SSE frame off the wire: event name + JSON-decoded data payload.
/// The `[DONE]` terminator is filtered out by `stream_sse` and never appears
/// here as a frame.
pub struct SseFrame {
    pub event: String,
    pub data: serde_json::Value,
}

#[allow(dead_code)]
impl SseFrame {
    pub fn event(&self) -> &str {
        &self.event
    }
    pub fn data(&self) -> &serde_json::Value {
        &self.data
    }
}

/// Stream `POST /v1/messages` (stream:true) against the gateway. Yields raw
/// `SseFrame`s as they arrive — the caller drives its own `MessageAccumulator`
/// to convert them into `AccEvent`s + the final `Vec<ContentBlock>`.
///
/// The stream terminates on the `[DONE]` sentinel or upstream EOF. Network
/// errors mid-stream are surfaced as `Err` items, not panics. Separating raw
/// frames from accumulation lets the agent loop inspect block state mid-stream
/// (for tool dispatch) without losing the live event feed to the TUI.
pub async fn stream_sse(
    endpoint: &str,
    access: &str,
    body: serde_json::Value,
) -> Result<impl Stream<Item = Result<SseFrame>>> {
    let http = super::http_client();
    let url = format!("{endpoint}/v1/messages");
    // Force stream:true — the contract is SSE. If the caller forgets, set it.
    let mut body = body;
    if body.get("stream").and_then(|v| v.as_bool()) != Some(true) {
        body["stream"] = serde_json::Value::Bool(true);
    }
    let resp = http
        .post(&url)
        .bearer_auth(access)
        .json(&body)
        .send()
        .await
        .context("/v1/messages POST")?;
    let status = resp.status();
    if status != reqwest::StatusCode::OK {
        let text = resp.text().await.unwrap_or_default();
        return Err(decode_error(status, &text));
    }
    let byte_stream = resp.bytes_stream();
    Ok(async_stream::try_stream! {
        let mut buf = BytesMut::with_capacity(8 * 1024);
        let mut stream = byte_stream;
        use futures_util::StreamExt;
        loop {
            match stream.next().await {
                Some(Ok(chunk)) => {
                    buf.extend_from_slice(&chunk);
                    loop {
                        let (raw_opt, consumed) = match parse_frame(&buf) {
                            Ok(Some((raw, n))) => (Some(raw), n),
                            Ok(None) => break,
                            Err(e) => {
                                Err(e)?;
                                break;
                            }
                        };
                        buf.advance(consumed);
                        let Some(raw) = raw_opt else { break };
                        // Terminator: bare data: [DONE].
                        if raw.data == "[DONE]" {
                            return;
                        }
                        let data: serde_json::Value = if raw.data.is_empty() {
                            serde_json::Value::Null
                        } else {
                            serde_json::from_str(&raw.data)
                                .with_context(|| format!("parsing SSE data for {}: {}", raw.event, raw.data))?
                        };
                        yield SseFrame { event: raw.event, data };
                    }
                }
                Some(Err(e)) => Err(e)?,
                None => return,
            }
        }
    })
}

// --------------------------------------------------------------------------- //
// Tests.
// --------------------------------------------------------------------------- //

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accumulator_assembles_text_block_from_start_plus_delta() {
        let mut acc = MessageAccumulator::new();
        let _ = acc.handle(
            "content_block_start",
            &json!({"index": 0, "content_block": {"type": "text", "text": ""}}),
        ).unwrap();
        let _ = acc.handle(
            "content_block_delta",
            &json!({"index": 0, "delta": {"type": "text_delta", "text": "hello "}}),
        ).unwrap();
        let _ = acc.handle(
            "content_block_delta",
            &json!({"index": 0, "delta": {"type": "text_delta", "text": "world"}}),
        ).unwrap();
        let _ = acc.handle("content_block_stop", &json!({"index": 0})).unwrap();
        let blocks = acc.blocks();
        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            ContentBlock::Text { text } => assert_eq!(text, "hello world"),
            other => panic!("expected Text, got {other:?}"),
        }
    }

    #[test]
    fn accumulator_parses_tool_use_input_from_partial_json_deltas() {
        let mut acc = MessageAccumulator::new();
        let _ = acc.handle(
            "content_block_start",
            &json!({"index": 1, "content_block": {"type": "tool_use", "id": "tu_1", "name": "list_sources", "input": {}}}),
        ).unwrap();
        // Two partial chunks that together form a valid object.
        let _ = acc.handle(
            "content_block_delta",
            &json!({"index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"source\":"}}),
        ).unwrap();
        let _ = acc.handle(
            "content_block_delta",
            &json!({"index": 1, "delta": {"type": "input_json_delta", "partial_json": " \"claude_code\"}"}}),
        ).unwrap();
        let _ = acc.handle("content_block_stop", &json!({"index": 1})).unwrap();
        let blocks = acc.blocks();
        match &blocks[0] {
            ContentBlock::ToolUse { name, input, .. } => {
                assert_eq!(name, "list_sources");
                assert_eq!(input["source"], "claude_code");
            }
            other => panic!("expected ToolUse, got {other:?}"),
        }
    }

    #[test]
    fn accumulator_records_stop_reason_from_message_delta() {
        let mut acc = MessageAccumulator::new();
        let _ = acc.handle(
            "message_delta",
            &json!({"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 42}}),
        ).unwrap();
        assert_eq!(acc.stop_reason(), Some("end_turn"));
        assert_eq!(acc.final_usage().unwrap()["output_tokens"], 42);
    }

    #[test]
    fn parse_frame_finds_boundary_and_extracts_event_and_data() {
        let raw = b"event: content_block_delta\ndata: {\"index\":0}\n\n";
        let (frame, consumed) = parse_frame(raw).unwrap().unwrap();
        assert_eq!(frame.event, "content_block_delta");
        assert_eq!(frame.data, "{\"index\":0}");
        assert_eq!(consumed, raw.len());
    }

    #[test]
    fn parse_frame_returns_none_when_boundary_missing() {
        let raw = b"event: foo\ndata: bar";
        assert!(parse_frame(raw).unwrap().is_none());
    }

    #[test]
    fn parse_frame_handles_terminator_sentinel() {
        let raw = b"data: [DONE]\n\n";
        let (frame, _) = parse_frame(raw).unwrap().unwrap();
        assert_eq!(frame.event, "");
        assert_eq!(frame.data, "[DONE]");
    }

    #[test]
    fn parse_frame_tolerates_comment_lines() {
        let raw = b": keepalive\nevent: ping\ndata: {}\n\n";
        let (frame, _) = parse_frame(raw).unwrap().unwrap();
        assert_eq!(frame.event, "ping");
    }
}
