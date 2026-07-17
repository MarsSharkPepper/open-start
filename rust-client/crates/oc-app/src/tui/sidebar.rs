//! Left-pane source/project summary. Populated once at startup from the
//! discovery summary; the agent loop doesn't add sources at runtime.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Widget};

use crate::agent::sources::DiscoverySummary;

/// Static sidebar state — built once before the agent loop starts.
pub struct Sidebar {
    pub summary: DiscoverySummary,
    /// Per-source project rows: (source, project, sessions).
    pub rows: Vec<(String, String, usize)>,
}

impl Sidebar {
    pub fn new(summary: DiscoverySummary, rows: Vec<(String, String, usize)>) -> Self {
        Self { summary, rows }
    }
}

impl Widget for &Sidebar {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let block = Block::default()
            .borders(Borders::ALL)
            .title(Span::styled(
                " Sources ",
                Style::default().add_modifier(Modifier::BOLD),
            ));
        let inner = block.inner(area);
        block.render(area, buf);

        if area.height < 3 {
            return;
        }

        let mut y = inner.y;
        let x = inner.x;
        let width = inner.width as usize;

        // Header rows.
        let header_lines = [
            format!(
                "cc:    {} sessions / {} projects",
                self.summary.cc_sessions, self.summary.cc_projects
            ),
            format!(
                "codex: {} sessions / {} projects",
                self.summary.codex_sessions, self.summary.codex_projects
            ),
            format!("total: {} sessions", self.summary.total_sessions()),
        ];
        for h in header_lines {
            if y >= inner.bottom() {
                return;
            }
            let truncated = truncate(&h, width);
            buf.set_string(x, y, &truncated, Style::default().fg(Color::Cyan));
            y += 1;
        }
        y += 0;
        if y < inner.bottom() {
            buf.set_string(
                x,
                y,
                &truncate(&"─".repeat(width.min(20)), width),
                Style::default().fg(Color::DarkGray),
            );
            y += 1;
        }

        // Project rows.
        for (source, project, sessions) in &self.rows {
            if y >= inner.bottom() {
                break;
            }
            let line = format!(" {}  {:<14} {:>4}", short_source(source), project, sessions);
            let line = truncate(&line, width);
            buf.set_string(x, y, &line, Style::default());
            y += 1;
        }
    }
}

fn short_source(s: &str) -> &str {
    match s {
        "claude_code" => "cc",
        "codex" => "cdx",
        _ => s,
    }
}

fn truncate(s: &str, width: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= width {
        s.to_string()
    } else if width <= 1 {
        chars.into_iter().take(width).collect()
    } else {
        let head: String = chars.into_iter().take(width - 1).collect();
        format!("{head}…")
    }
}

// Re-export Line for unused-import suppression in some toolchains.
#[allow(unused_imports)]
use Line as _Line;
