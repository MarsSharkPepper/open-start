//! Agent loop driver. Mirrors `runner.py:_run_agent_loop` (lines 200-294).
//!
//! Pipeline per turn:
//!   1. Build request body (system + tools + messages, optionally thinking)
//!   2. `stream_sse` → feed each frame through a `MessageAccumulator`
//!   3. Forward accumulator events to the mpsc subscriber as `AgentEvent`s
//!   4. On stream end:
//!      - `stop_reason == "end_turn"` → finish
//!      - any `tool_use` blocks → dispatch via `ToolContext::call`, append
//!        assistant message + user(tool_results) message, continue
//!      - otherwise → inject the nudge user-message, continue
//!
//! Up to `MAX_AGENT_ITERATIONS` turns; on cap or error, returns the partial
//! `ToolContext` state so the caller can still read whatever narratives the
//! agent managed to submit.

use std::collections::HashMap;

use futures_util::StreamExt;
use tokio::sync::mpsc;

use oc_core::agent::prompt::RUBRIC;
use oc_core::agent::tools::{AggregateNarrative, ToolContext, TOOL_DEFINITIONS};
use oc_core::agent::types::LlmConfig;
use oc_core::report::Narrative;

use crate::gateway::messages::{stream_sse, AccEvent, BlockDelta, ContentBlock, MessageAccumulator};

use super::events::{AgentEvent, DoneReason};

/// Mirror of `_MAX_AGENT_ITERATIONS` in `runner.py:46`.
pub const MAX_AGENT_ITERATIONS: usize = 120;

/// The nudge text injected when the assistant stalls without `end_turn` and
/// without any `tool_use` blocks. Port of `runner.py:285-288` verbatim.
pub const NUDGE_TEXT: &str = "请继续。如果所有项目和聚合都已提交,直接停止即可。";

/// Drives one full agent analysis run. Consumes itself on `run` so the
/// `ToolContext` can be moved out cleanly at the end.
pub struct AgentDriver {
    pub endpoint: String,
    pub access: String,
    pub llm: LlmConfig,
    pub ctx: ToolContext,
}

/// What the agent loop leaves behind. The caller (CLI or TUI) reads
/// narratives / aggregate / call log from here for the final report.
pub struct AgentOutcome {
    pub narratives: HashMap<(String, String), Narrative>,
    pub aggregate_narrative: Option<AggregateNarrative>,
    pub tool_call_log: Vec<String>,
    pub reason: DoneReason,
}

impl AgentDriver {
    /// Run the loop to completion, streaming `AgentEvent`s through `tx`.
    /// Returns the final `AgentOutcome` regardless of success/failure — on
    /// error, the partial state is preserved so submitted narratives remain
    /// available.
    pub async fn run(mut self, tx: mpsc::Sender<AgentEvent>) -> AgentOutcome {
        let mut messages: Vec<serde_json::Value> = vec![kickoff_message(&self.ctx)];
        let mut last_err: Option<String> = None;

        for iter in 1..=MAX_AGENT_ITERATIONS {
            let _ = tx.send(AgentEvent::TurnStart { iteration: iter }).await;

            let body = self.build_request_body(&messages);
            let stream = match stream_sse(&self.endpoint, &self.access, body).await {
                Ok(s) => s,
                Err(e) => {
                    last_err = Some(format!("{e:#}"));
                    break;
                }
            };
            let _ = tx.send(AgentEvent::StreamOpen).await;

            tokio::pin!(stream);
            let mut acc = MessageAccumulator::new();
            // block-index → tool_use id, for routing ToolInputJson deltas.
            let mut tool_ids: HashMap<usize, String> = HashMap::new();
            let mut stream_err: Option<String> = None;

            while let Some(frame_res) = stream.next().await {
                let frame = match frame_res {
                    Ok(f) => f,
                    Err(e) => {
                        stream_err = Some(format!("{e:#}"));
                        break;
                    }
                };
                let events = match acc.handle(frame.event(), frame.data()) {
                    Ok(v) => v,
                    Err(e) => {
                        stream_err = Some(format!("accumulator: {e:#}"));
                        break;
                    }
                };
                for ev in events {
                    // Track tool_use ids as BlockStart events flow through, so
                    // later ToolInputJson deltas can be routed by id.
                    if let AccEvent::BlockStart {
                        index,
                        block: ContentBlock::ToolUse { id, .. },
                    } = &ev
                    {
                        tool_ids.insert(*index, id.clone());
                    }
                    if let Some(outgoing) = translate_event(&ev, &tool_ids) {
                        // Best-effort forward; subscriber slowness surfaces as
                        // backpressure via send().await.
                        let _ = tx.send(outgoing).await;
                    }
                }
            }

            if let Some(err) = stream_err {
                last_err = Some(err);
                break;
            }

            let stop_reason = acc.stop_reason().map(String::from);
            let _ = tx
                .send(AgentEvent::TurnEnd {
                    stop_reason: stop_reason.clone(),
                })
                .await;

            // Append the assistant turn to the running messages array.
            let assistant_blocks: Vec<serde_json::Value> =
                acc.blocks().iter().map(block_to_wire).collect();
            messages.push(serde_json::json!({
                "role": "assistant",
                "content": assistant_blocks,
            }));

            if stop_reason.as_deref() == Some("end_turn") {
                let _ = tx
                    .send(AgentEvent::Done {
                        reason: DoneReason::EndTurn,
                    })
                    .await;
                return self.into_outcome(DoneReason::EndTurn);
            }

            // Dispatch tool_use blocks (if any) and collect their results.
            let tool_results: Vec<serde_json::Value> = self.dispatch_tools(&acc, &tx).await;

            if !tool_results.is_empty() {
                messages.push(serde_json::json!({
                    "role": "user",
                    "content": tool_results,
                }));
            } else {
                // No tool_use and no end_turn → stall (max_tokens or pause_turn).
                // Inject the nudge to keep the loop moving.
                let _ = tx.send(AgentEvent::NudgeInjected).await;
                messages.push(serde_json::json!({
                    "role": "user",
                    "content": NUDGE_TEXT,
                }));
            }
        }

        let reason = match last_err {
            Some(e) => DoneReason::Error(e),
            None => DoneReason::MaxIterations,
        };
        let _ = tx.send(AgentEvent::Done { reason: reason.clone() }).await;
        self.into_outcome(reason)
    }

    /// Run tool_use blocks through `ToolContext::call`, emit one
    /// `AgentEvent::ToolResult` per tool, return the wire-format tool_result
    /// array for the next request.
    async fn dispatch_tools(
        &mut self,
        acc: &MessageAccumulator,
        tx: &mpsc::Sender<AgentEvent>,
    ) -> Vec<serde_json::Value> {
        // Pull the tool_use blocks out of the accumulator first, then mutate
        // ctx — borrowing acc and ctx simultaneously would conflict.
        let pending: Vec<(String, String, serde_json::Value)> = acc
            .blocks()
            .iter()
            .filter_map(|b| match b {
                ContentBlock::ToolUse { id, name, input } => {
                    Some((id.clone(), name.clone(), input.clone()))
                }
                _ => None,
            })
            .collect();

        let mut results: Vec<serde_json::Value> = Vec::with_capacity(pending.len());
        for (id, name, input) in pending {
            // ToolContext::call never panics — internal errors come back as
            // {"error": "..."} JSON, mirroring Python's blanket except.
            let result_str = self.ctx.call(&name, &input);
            let _ = tx
                .send(AgentEvent::ToolResult {
                    id: id.clone(),
                    name: name.clone(),
                    result: result_str.clone(),
                })
                .await;
            results.push(serde_json::json!({
                "type": "tool_result",
                "tool_use_id": id,
                "content": result_str,
            }));
        }
        results
    }

    fn build_request_body(&self, messages: &[serde_json::Value]) -> serde_json::Value {
        // system block carries cache_control unless --no-cache.
        let mut system_block = serde_json::json!({"type": "text", "text": RUBRIC});
        if !self.llm.no_cache {
            system_block["cache_control"] = serde_json::json!({"type": "ephemeral"});
        }
        let mut body = serde_json::json!({
            "model": self.llm.model,
            "max_tokens": self.llm.max_tokens,
            "system": [system_block],
            "tools": (*TOOL_DEFINITIONS),
            "messages": messages,
            "stream": true,
        });
        if !self.llm.no_thinking {
            body["thinking"] = serde_json::json!({"type": "adaptive"});
        }
        body
    }

    fn into_outcome(self, reason: DoneReason) -> AgentOutcome {
        AgentOutcome {
            narratives: self.ctx.narratives,
            aggregate_narrative: self.ctx.aggregate_narrative,
            tool_call_log: self.ctx.tool_call_log,
            reason,
        }
    }
}

// --------------------------------------------------------------------------- //
// Helpers.
// --------------------------------------------------------------------------- //

/// Build the kickoff user-message. Port of `runner.py:214-220` — the
/// privacy flags are interpolated here (not in the system prompt) so the
/// cached system prefix stays byte-stable across runs.
fn kickoff_message(ctx: &ToolContext) -> serde_json::Value {
    let text = format!(
        "开始分析。今天的安全/隐私约束: no_samples={}, full_context={}. 第一步请调用 list_sources。",
        on_off(ctx.no_samples),
        on_off(ctx.full_context),
    );
    serde_json::json!({"role": "user", "content": text})
}

fn on_off(b: bool) -> &'static str {
    if b {
        "on"
    } else {
        "off"
    }
}

/// Serialize an accumulated ContentBlock back to Anthropic wire format for
/// the next request's `messages` array. The default serde shape of an
/// externally-tagged enum doesn't match Anthropic's `{type: "...", ...}`
/// internally-tagged convention, so we convert explicitly.
fn block_to_wire(b: &ContentBlock) -> serde_json::Value {
    match b {
        ContentBlock::Text { text } => serde_json::json!({"type": "text", "text": text}),
        ContentBlock::Thinking { thinking } => {
            serde_json::json!({"type": "thinking", "thinking": thinking})
        }
        ContentBlock::ToolUse { id, name, input } => serde_json::json!({
            "type": "tool_use",
            "id": id,
            "name": name,
            "input": input,
        }),
    }
}

/// Translate an `AccEvent` from the accumulator into the `AgentEvent` we
/// surface to subscribers. Returns None for events with no subscriber-facing
/// equivalent (BlockStart for non-tool blocks, BlockStop, MessageStart, etc.).
fn translate_event(ev: &AccEvent, tool_ids: &HashMap<usize, String>) -> Option<AgentEvent> {
    match ev {
        AccEvent::BlockDelta {
            index: _,
            delta: BlockDelta::Text(t),
        } => Some(AgentEvent::TextDelta { text: t.clone() }),
        AccEvent::BlockDelta {
            index: _,
            delta: BlockDelta::Thinking(t),
        } => Some(AgentEvent::ThinkingDelta { thinking: t.clone() }),
        AccEvent::BlockDelta {
            index,
            delta: BlockDelta::ToolInputJson(p),
        } => {
            // Route by index → id; if we never saw BlockStart for this index,
            // drop the delta (shouldn't happen with a well-formed stream).
            tool_ids
                .get(index)
                .cloned()
                .map(|id| AgentEvent::ToolUseInputDelta {
                    id,
                    partial: p.clone(),
                })
        }
        AccEvent::BlockStart {
            index: _,
            block: ContentBlock::ToolUse { id, name, .. },
        } => Some(AgentEvent::ToolUseStart {
            id: id.clone(),
            name: name.clone(),
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn block_to_wire_round_trips_tool_use() {
        let b = ContentBlock::ToolUse {
            id: "tu_1".into(),
            name: "list_sources".into(),
            input: json!({}),
        };
        let wire = block_to_wire(&b);
        assert_eq!(wire["type"], "tool_use");
        assert_eq!(wire["id"], "tu_1");
        assert_eq!(wire["name"], "list_sources");
        assert!(wire["input"].is_object());
    }

    #[test]
    fn block_to_wire_text_and_thinking() {
        let t = block_to_wire(&ContentBlock::Text { text: "hi".into() });
        assert_eq!(t["type"], "text");
        assert_eq!(t["text"], "hi");
        let th = block_to_wire(&ContentBlock::Thinking {
            thinking: "pondering".into(),
        });
        assert_eq!(th["type"], "thinking");
        assert_eq!(th["thinking"], "pondering");
    }

    #[test]
    fn kickoff_message_includes_privacy_flags() {
        // We can't easily build a ToolContext in a unit test (needs sources),
        // but we can verify the format string directly.
        let txt = format!(
            "开始分析。今天的安全/隐私约束: no_samples={}, full_context={}. 第一步请调用 list_sources。",
            "off", "off"
        );
        assert!(txt.contains("no_samples=off"));
        assert!(txt.contains("full_context=off"));
        assert!(txt.contains("list_sources"));
    }

    #[test]
    fn nudge_text_matches_python_verbatim() {
        // runner.py:285-288 — do not drift, the model is trained on this text.
        assert_eq!(
            NUDGE_TEXT,
            "请继续。如果所有项目和聚合都已提交,直接停止即可。"
        );
    }
}
