//! Right-pane process stream. Renders the formatted `AgentEvent` log as a
//! scrollable list of plain-text rows (no rich tool_use cards yet — Phase 4
//! polish). Auto-scrolls to bottom while the agent is running; once done,
//! the user can scroll up freely.

use std::collections::VecDeque;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Scrollbar, ScrollbarOrientation, ScrollbarState, StatefulWidget, Widget};

use crate::agent::AgentEvent;

/// Process-pane state. Maintains a log of formatted lines, plus the current
/// vertical scroll position (in line units).
pub struct ProcessPane {
    /// Formatted, wrapped log lines. Capped to MAX_LINES to bound memory.
    lines: VecDeque<Line<'static>>,
    /// Raw character buffer for the in-progress text/thinking block — when
    /// text deltas arrive, we extend the last open text line rather than
    /// push new ones.
    cur_text: String,
    cur_thinking: String,
    /// True if the current text/thinking buffers are open (most recent event
    /// was a delta of that kind).
    text_open: bool,
    thinking_open: bool,
    /// Current scroll position. None means "stick to bottom".
    scroll: Option<usize>,
    pub max_lines: usize,
}

const DEFAULT_MAX_LINES: usize = 5000;

impl Default for ProcessPane {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_LINES)
    }
}

impl ProcessPane {
    pub fn new(max_lines: usize) -> Self {
        Self {
            lines: VecDeque::with_capacity(256),
            cur_text: String::new(),
            cur_thinking: String::new(),
            text_open: false,
            thinking_open: false,
            scroll: None,
            max_lines,
        }
    }

    pub fn push_event(&mut self, ev: &AgentEvent) {
        // Closures flush in-progress text/thinking buffers when a different
        // event kind arrives.
        match ev {
            AgentEvent::TurnStart { iteration } => {
                self.flush_text();
                self.flush_thinking();
                self.push_line(Line::styled(
                    format!("── turn {iteration} ──"),
                    Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
                ));
            }
            AgentEvent::StreamOpen => {}
            AgentEvent::TextDelta { text } => {
                self.cur_text.push_str(text);
                self.text_open = true;
            }
            AgentEvent::ThinkingDelta { thinking } => {
                self.cur_thinking.push_str(thinking);
                self.thinking_open = true;
            }
            AgentEvent::ToolUseStart { id, name } => {
                self.flush_text();
                self.flush_thinking();
                self.push_line(Line::from(vec![
                    Span::styled("→ ", Style::default().fg(Color::Cyan)),
                    Span::styled(
                        name.clone(),
                        Style::default().add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        format!("  ({})", short_id(id)),
                        Style::default().fg(Color::DarkGray),
                    ),
                ]));
            }
            AgentEvent::ToolUseInputDelta { partial, .. } => {
                // Dim inline; long tool inputs are usually noise during typing.
                self.push_line(Line::styled(
                    partial.clone(),
                    Style::default().fg(Color::DarkGray),
                ));
            }
            AgentEvent::ToolResult { name, result, .. } => {
                let summary = summarize_result(result);
                self.push_line(Line::from(vec![
                    Span::styled("  ↳ ", Style::default().fg(Color::Green)),
                    Span::styled(
                        format!("{name}: "),
                        Style::default().fg(Color::Green),
                    ),
                    Span::styled(summary, Style::default().fg(Color::Gray)),
                ]));
            }
            AgentEvent::TurnEnd { stop_reason } => {
                self.flush_text();
                self.flush_thinking();
                if let Some(r) = stop_reason {
                    self.push_line(Line::styled(
                        format!("[stop_reason={}]", r),
                        Style::default().fg(Color::DarkGray),
                    ));
                }
            }
            AgentEvent::NudgeInjected => {
                self.push_line(Line::styled(
                    "[nudge injected — assistant stalled]",
                    Style::default().fg(Color::Magenta),
                ));
            }
            AgentEvent::Done { reason } => {
                self.push_line(Line::styled(
                    format!("[done: {reason:?}]"),
                    Style::default()
                        .fg(Color::Cyan)
                        .add_modifier(Modifier::BOLD),
                ));
            }
        }
    }

    fn flush_text(&mut self) {
        if self.text_open {
            let txt = std::mem::take(&mut self.cur_text);
            for line in txt.split('\n') {
                self.push_line(Line::from(line.to_string()));
            }
            self.text_open = false;
        }
    }
    fn flush_thinking(&mut self) {
        if self.thinking_open {
            let txt = std::mem::take(&mut self.cur_thinking);
            for line in txt.split('\n') {
                self.push_line(Line::styled(
                    line.to_string(),
                    Style::default().fg(Color::DarkGray),
                ));
            }
            self.thinking_open = false;
        }
    }

    fn push_line(&mut self, line: Line<'static>) {
        if self.lines.len() >= self.max_lines {
            self.lines.pop_front();
        }
        self.lines.push_back(line);
    }

    pub fn scroll_up(&mut self, by: usize) {
        let total = self.lines.len();
        let bottom = self.scroll_bottom();
        let _ = bottom; // silence until used
        let cur = self.scroll.unwrap_or(total);
        self.scroll = Some(cur.saturating_sub(by));
    }
    pub fn scroll_down(&mut self, by: usize) {
        let total = self.lines.len();
        let cur = self.scroll.unwrap_or(total);
        let next = (cur + by).min(total);
        // If we've caught up to the bottom, resume auto-scroll.
        self.scroll = if next >= total { None } else { Some(next) };
    }
    pub fn scroll_to_bottom(&mut self) {
        self.scroll = None;
    }

    fn scroll_bottom(&self) -> usize {
        self.lines.len()
    }
}

fn short_id(id: &str) -> &str {
    // Tool ids from Anthropic look like "toolu_01ABC...". Show last 8 chars
    // for a glanceable fingerprint.
    let len = id.len();
    if len <= 8 {
        id
    } else {
        &id[len - 8..]
    }
}

fn summarize_result(result: &str) -> String {
    // One-line preview of the JSON string. Tool results can be kilobytes;
    // we truncate at the first newline or 140 chars, whichever comes first.
    let take = result.lines().next().unwrap_or("");
    let take = take.chars().take(140).collect::<String>();
    if result.chars().count() > 140 || result.contains('\n') {
        format!("{}…", take)
    } else {
        take
    }
}

impl Widget for &ProcessPane {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let block = Block::default()
            .borders(Borders::ALL)
            .title(Span::styled(
                " Process ",
                Style::default().add_modifier(Modifier::BOLD),
            ));
        let inner = block.inner(area);
        block.render(area, buf);

        if inner.height == 0 || inner.width < 4 {
            return;
        }

        // Determine the slice of lines to display.
        let total = self.lines.len();
        let end = self.scroll.unwrap_or(total);
        let height = inner.height as usize;
        let start = end.saturating_sub(height);

        let visible: Vec<&Line<'_>> = self
            .lines
            .iter()
            .skip(start)
            .take(height)
            .collect();

        for (i, line) in visible.iter().enumerate() {
            let y = inner.y + i as u16;
            if y >= inner.bottom() {
                break;
            }
            buf.set_line(inner.x, y, line, inner.width);
        }

        // Scrollbar (vertical, right edge of the pane).
        let mut sb_state = ScrollbarState::new(total)
            .viewport_content_length(height)
            .position(start);
        Scrollbar::new(ScrollbarOrientation::VerticalRight)
            .render(inner, buf, &mut sb_state);
    }
}
