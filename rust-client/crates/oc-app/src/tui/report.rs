//! Post-run report view. Renders the `Narrative` (per-project) and
//! `AggregateNarrative` (global) that the agent submitted, formatted as
//! scrollable ratatui lines. Switches in from the process view when the
//! agent task finishes; user can flip back with Tab.
//!
//! We deliberately skip pulling in a markdown parser (pulldown-cmark +
//! syntect). The narratives are already structured data — formatting them
//! directly into Lines is simpler, faster, and avoids 2 heavy deps for
//! what would amount to a few headings + bullet lists.

use std::collections::VecDeque;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Widget};

use crate::agent::AgentOutcome;

const DEFAULT_MAX_LINES: usize = 5000;

pub struct ReportPane {
    lines: VecDeque<Line<'static>>,
    scroll: Option<usize>,
    #[allow(dead_code)]
    max_lines: usize,
}

impl ReportPane {
    /// Build the report view from the final outcome. Empty if the agent
    /// submitted nothing (e.g., errored mid-run before any submit_narrative).
    pub fn from_outcome(outcome: &AgentOutcome) -> Self {
        let mut lines: VecDeque<Line<'static>> = VecDeque::new();

        // Aggregate first — it's the global judgement the user cares about most.
        if let Some(agg) = &outcome.aggregate_narrative {
            push_heading(&mut lines, "Aggregate profile");
            section(&mut lines, "Cross-project patterns", &agg.cross_project_patterns);
            section(&mut lines, "Growth advice", &agg.growth_advice);
            lines.push_back(Line::styled(
                "",
                Style::default(),
            ));
        }

        // Per-project narratives. Sort by (source, project) for stable ordering.
        let mut entries: Vec<_> = outcome.narratives.iter().collect();
        entries.sort_by(|a, b| (&a.0.0, &a.0.1).cmp(&(&b.0.0, &b.0.1)));

        for ((source, project), n) in entries {
            push_heading(&mut lines, &format!("{}  ({})", project, short_source(source)));
            if !n.tier.is_empty() {
                lines.push_back(Line::from(vec![
                    Span::styled("Tier: ", Style::default().add_modifier(Modifier::BOLD)),
                    Span::raw(n.tier.clone()),
                ]));
                if !n.tier_evidence.is_empty() {
                    lines.push_back(Line::styled(
                        format!("  {}", n.tier_evidence),
                        Style::default().fg(Color::DarkGray),
                    ));
                }
            }
            section(&mut lines, "Persona", &n.persona);
            section(&mut lines, "Strengths", &n.strengths);
            section(&mut lines, "Weaknesses", &n.weaknesses);
            section(&mut lines, "Usage tips", &n.usage_tips);
            section(&mut lines, "Growth advice", &n.growth_advice);
            lines.push_back(Line::raw(""));
        }

        if lines.is_empty() {
            lines.push_back(Line::styled(
                "(agent finished without submitting any narratives)",
                Style::default().fg(Color::DarkGray),
            ));
        }

        Self {
            lines,
            scroll: None,
            max_lines: DEFAULT_MAX_LINES,
        }
    }

    pub fn scroll_up(&mut self, by: usize) {
        let total = self.lines.len();
        let cur = self.scroll.unwrap_or(total);
        self.scroll = Some(cur.saturating_sub(by));
    }
    pub fn scroll_down(&mut self, by: usize) {
        let total = self.lines.len();
        let cur = self.scroll.unwrap_or(total);
        let next = (cur + by).min(total);
        self.scroll = if next >= total { None } else { Some(next) };
    }
    pub fn scroll_to_bottom(&mut self) {
        self.scroll = None;
    }
}

fn push_heading(lines: &mut VecDeque<Line<'static>>, text: &str) {
    lines.push_back(Line::styled(
        format!(" {text} "),
        Style::default()
            .bg(Color::DarkGray)
            .fg(Color::White)
            .add_modifier(Modifier::BOLD),
    ));
}

fn section(lines: &mut VecDeque<Line<'static>>, title: &str, items: &[String]) {
    lines.push_back(Line::styled(
        format!(" {title}"),
        Style::default()
            .fg(Color::Cyan)
            .add_modifier(Modifier::BOLD),
    ));
    if items.is_empty() {
        lines.push_back(Line::styled(
            "   - (none)".to_string(),
            Style::default().fg(Color::DarkGray),
        ));
    } else {
        for it in items {
            lines.push_back(Line::from(vec![
                Span::styled("   • ", Style::default().fg(Color::Green)),
                Span::raw(it.clone()),
            ]));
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

impl Widget for &ReportPane {
    fn render(self, area: Rect, buf: &mut Buffer) {
        let block = Block::default()
            .borders(Borders::ALL)
            .title(Span::styled(
                " Report ",
                Style::default().add_modifier(Modifier::BOLD),
            ));
        let inner = block.inner(area);
        block.render(area, buf);

        if inner.height == 0 || inner.width < 4 {
            return;
        }

        let total = self.lines.len();
        let end = self.scroll.unwrap_or(total);
        let height = inner.height as usize;
        let start = end.saturating_sub(height);

        let visible: Vec<&Line<'_>> = self.lines.iter().skip(start).take(height).collect();

        for (i, line) in visible.iter().enumerate() {
            let y = inner.y + i as u16;
            if y >= inner.bottom() {
                break;
            }
            buf.set_line(inner.x, y, line, inner.width);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::{AgentOutcome, DoneReason};
    use oc_core::agent::tools::AggregateNarrative;
    use oc_core::report::Narrative;
    use std::collections::HashMap;

    fn sample_outcome() -> AgentOutcome {
        let mut narratives = HashMap::new();
        narratives.insert(
            ("claude_code".to_string(), "demo-app".to_string()),
            Narrative {
                tier: "中级".to_string(),
                tier_evidence: "verification_score=0.42".to_string(),
                persona: vec!["务实型".to_string()],
                strengths: vec!["错误率低".to_string()],
                weaknesses: vec![],
                usage_tips: vec![],
                growth_advice: vec![],
            },
        );
        AgentOutcome {
            narratives,
            aggregate_narrative: Some(AggregateNarrative {
                growth_advice: vec!["多写测试".to_string()],
                cross_project_patterns: vec!["倾向 Python".to_string()],
            }),
            tool_call_log: vec![],
            reason: DoneReason::EndTurn,
        }
    }

    #[test]
    fn renders_aggregate_and_project_sections() {
        let outcome = sample_outcome();
        let pane = ReportPane::from_outcome(&outcome);
        assert!(pane.lines.len() > 5);
        // All lines should round-trip through Display without panicking.
        let rendered: Vec<String> = pane
            .lines
            .iter()
            .map(|l| format!("{l:?}"))
            .collect();
        let joined = rendered.join("\n");
        assert!(joined.contains("Aggregate profile"));
        assert!(joined.contains("demo-app"));
        assert!(joined.contains("中级"));
        assert!(joined.contains("多写测试"));
    }

    #[test]
    fn empty_outcome_produces_placeholder() {
        let outcome = AgentOutcome {
            narratives: HashMap::new(),
            aggregate_narrative: None,
            tool_call_log: vec![],
            reason: DoneReason::Error("aborted".to_string()),
        };
        let pane = ReportPane::from_outcome(&outcome);
        assert_eq!(pane.lines.len(), 1);
        let rendered = format!("{:?}", pane.lines[0]);
        assert!(rendered.contains("without submitting"));
    }
}
