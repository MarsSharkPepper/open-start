//! TUI entrypoint: terminal setup, event loop, three-way select between
//! keyboard input / agent events / periodic quota refresh.

use std::io::{self, Stdout};
use std::time::Duration;

use anyhow::{anyhow, Result};
use crossterm::event::{Event, KeyEvent, KeyEventKind};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use crossterm::{cursor, event};
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph};
use ratatui::Terminal;
use tokio::sync::mpsc;
use tokio::time::{interval_at, Instant};

use oc_core::agent::types::LlmConfig;

use crate::agent::sources::{build_tool_context, peek, DiscoverySummary, SourceFlags};
use crate::agent::{AgentDriver, AgentEvent, AgentOutcome, DoneReason};
use crate::config::AppConfig;
use crate::gateway::auth::ensure_fresh_access_via;
use crate::gateway::quota::fetch_quota;

use super::process::ProcessPane;
use super::report::ReportPane;
use super::sidebar::Sidebar;

/// Which pane currently owns the right-hand render area.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum View {
    /// Live agent stream (default while running).
    Process,
    /// Post-run report — agent-submitted narratives.
    Report,
}

/// What the user did to leave the TUI.
pub enum TuiResult {
    /// Agent finished cleanly and user dismissed the view.
    Completed(AgentOutcome),
    /// User quit before agent finished (partial outcome kept).
    QuitEarly(Option<AgentOutcome>),
    /// Agent failed; outcome carries the error reason.
    Failed(AgentOutcome),
}

const QUOTA_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const INPUT_POLL: Duration = Duration::from_millis(80);

/// Run the full TUI session. Owns the terminal + agent task; returns the
/// final outcome + whether the user dismissed cleanly.
pub async fn run_tui(cfg: &AppConfig, flags: SourceFlags) -> Result<TuiResult> {
    let summary = peek();
    if summary.total_sessions() == 0 {
        return Err(anyhow!(
            "no transcripts found; run Claude Code or Codex CLI at least once first"
        ));
    }
    let rows = collect_sidebar_rows();
    let sidebar = Sidebar::new(summary.clone(), rows);

    // Resolve login + initial access.
    let email = cfg
        .last_email
        .clone()
        .ok_or_else(|| anyhow!("no active account; `open-context login` first"))?;
    let access = ensure_fresh_access_via(&cfg.endpoint, &email).await?;
    let quota = fetch_quota(&cfg.endpoint, &access).await?;

    let mut llm = LlmConfig::default();
    if llm.max_tokens > quota.max_tokens_per_request as usize {
        llm.max_tokens = quota.max_tokens_per_request as usize;
    }
    let ctx = build_tool_context(flags)?;

    // Spawn agent task.
    let (tx, mut rx) = mpsc::channel::<AgentEvent>(128);
    let endpoint = cfg.endpoint.clone();
    // Clone access so the periodic quota refresh in the select loop still has
    // a credential after the original has been moved into the driver.
    let access_for_refresh = access.clone();
    let driver = AgentDriver {
        endpoint: endpoint.clone(),
        access,
        llm,
        ctx,
    };
    let mut agent_handle = Some(tokio::task::spawn(async move { driver.run(tx).await }));

    // Terminal setup.
    let backend = setup_terminal()?;

    let mut terminal = Terminal::new(backend)?;
    terminal.clear()?;

    let mut pane = ProcessPane::default();
    let mut report_pane: Option<ReportPane> = None;
    let mut view = View::Process;
    let mut done_reason: Option<DoneReason> = None;
    let mut agent_finished = false;
    let mut current_iter: usize = 0;
    let mut last_quota = quota;
    let mut user_quit = false;
    let mut pending_outcome: Option<AgentOutcome> = None;
    let mut quota_tick = interval_at(Instant::now() + QUOTA_REFRESH_INTERVAL, QUOTA_REFRESH_INTERVAL);

    let run_result: Result<TuiResult> = async {
        loop {
            // Draw.
            terminal.draw(|f| {
                let area = f.area();
                let chunks = Layout::default()
                    .direction(Direction::Vertical)
                    .constraints([
                        Constraint::Length(3), // header
                        Constraint::Min(10),   // main split
                        Constraint::Length(1), // footer
                    ])
                    .split(area);

                // Header.
                let header_title = format!(
                    " open-context — quota: {} / {} tokens ({}) — turn {} — {}{} ",
                    last_quota.used,
                    last_quota.daily_token_limit,
                    last_quota.window,
                    if current_iter == 0 {
                        "—".to_string()
                    } else {
                        current_iter.to_string()
                    },
                    status_label(done_reason.as_ref()),
                    if report_pane.is_some() {
                        format!(" — view: {}", if view == View::Report { "report" } else { "process" })
                    } else {
                        String::new()
                    },
                );
                let header = Block::default()
                    .borders(Borders::ALL)
                    .title(Span::styled(
                        header_title,
                        Style::default().add_modifier(Modifier::BOLD),
                    ));
                f.render_widget(header, chunks[0]);

                // Main split: sidebar | active view.
                let inner = Layout::default()
                    .direction(Direction::Horizontal)
                    .constraints([Constraint::Length(28), Constraint::Min(40)])
                    .split(chunks[1]);
                f.render_widget(&sidebar, inner[0]);
                match view {
                    View::Process => f.render_widget(&pane, inner[1]),
                    View::Report => {
                        if let Some(rp) = &report_pane {
                            f.render_widget(rp, inner[1]);
                        } else {
                            f.render_widget(&pane, inner[1]);
                        }
                    }
                }

                // Footer.
                let mut spans = vec![
                    Span::styled(" q ", Style::default().bg(Color::DarkGray)),
                    Span::raw(" quit   "),
                    Span::styled(" ↑/↓ ", Style::default().bg(Color::DarkGray)),
                    Span::raw(" scroll   "),
                    Span::styled(" End ", Style::default().bg(Color::DarkGray)),
                    Span::raw(" jump to bottom   "),
                ];
                if report_pane.is_some() {
                    spans.push(Span::styled(" Tab ", Style::default().bg(Color::DarkGray)));
                    spans.push(Span::raw(" toggle process/report"));
                }
                let footer = Paragraph::new(Line::from(spans));
                f.render_widget(footer, chunks[2]);
            })?;

            // Three-way select. Once the agent task has finished (channel
            // closed) we drop the `rx.recv()` branch via a conditional branch
            // so the loop doesn't busy-spin on a permanently-closed channel.
            tokio::select! {
                biased; // poll input first for snappy keyboard response.

                key = poll_key_event() => {
                    if let Some(key) = key? {
                        let action = handle_key(key, &mut pane, report_pane.as_mut(), &mut view);
                        if let Some(KeyAction::Quit) = action {
                            user_quit = true;
                            break;
                        }
                    }
                }

                ev = rx.recv(), if !agent_finished => {
                    match ev {
                        Some(AgentEvent::TurnStart { iteration }) => {
                            current_iter = iteration;
                            pane.push_event(&AgentEvent::TurnStart { iteration });
                        }
                        Some(ev) => {
                            if let AgentEvent::Done { reason } = &ev {
                                done_reason = Some(reason.clone());
                            }
                            pane.push_event(&ev);
                        }
                        None => {
                            // Channel closed: agent task finished. Join and
                            // build the report from the outcome, then keep
                            // the loop alive so the user can browse.
                            let handle = agent_handle.take().expect("agent_handle taken twice");
                            let outcome = handle.await.map_err(|e| anyhow!("agent task: {e}"))?;
                            report_pane = Some(ReportPane::from_outcome(&outcome));
                            // Auto-flip to report view on clean completion.
                            if matches!(outcome.reason, DoneReason::EndTurn) {
                                view = View::Report;
                            }
                            agent_finished = true;
                            // Stash the outcome for the post-loop classifier.
                            pending_outcome = Some(outcome);
                        }
                    }
                }

                _ = quota_tick.tick() => {
                    if let Ok(q) = fetch_quota(&cfg.endpoint, &access_for_refresh).await {
                        last_quota = q;
                    }
                }
            }
        }

        // If the user quit while the agent was still running, join the task
        // to grab the partial outcome. If the agent already finished, the
        // outcome is already in `pending_outcome`.
        let final_outcome = match pending_outcome.take() {
            Some(o) => o,
            None => {
                let handle = agent_handle.take().expect("agent_handle missing on quit path");
                handle.await.map_err(|e| anyhow!("agent task: {e}"))?
            }
        };

        Ok(if user_quit {
            TuiResult::QuitEarly(Some(final_outcome))
        } else {
            classify_outcome(final_outcome)
        })
    }
    .await;

    restore_terminal()?;
    run_result
}

fn classify_outcome(o: AgentOutcome) -> TuiResult {
    match o.reason {
        DoneReason::EndTurn => TuiResult::Completed(o),
        DoneReason::MaxIterations => TuiResult::Failed(o),
        DoneReason::Error(_) => TuiResult::Failed(o),
    }
}

fn status_label(reason: Option<&DoneReason>) -> &'static str {
    match reason {
        None => "running",
        Some(DoneReason::EndTurn) => "done",
        Some(DoneReason::MaxIterations) => "capped (max iters)",
        Some(DoneReason::Error(_)) => "error",
    }
}

enum KeyAction {
    Quit,
}

fn handle_key(
    key: KeyEvent,
    pane: &mut ProcessPane,
    report: Option<&mut ReportPane>,
    view: &mut View,
) -> Option<KeyAction> {
    if key.kind != KeyEventKind::Press {
        return None;
    }
    use crossterm::event::KeyCode;

    // Tab toggles between process and report — only meaningful once the
    // report exists.
    if key.code == KeyCode::Tab && report.is_some() {
        *view = match *view {
            View::Process => View::Report,
            View::Report => View::Process,
        };
        return None;
    }

    // Route scroll keys to whichever pane is currently visible. Falls back
    // to the process pane if the user is somehow on the report view before
    // the report has been built.
    let active: &mut dyn Scrollable = match *view {
        View::Process => pane,
        View::Report => match report {
            Some(r) => r,
            None => pane,
        },
    };

    match key.code {
        KeyCode::Char('q') | KeyCode::Char('Q') => Some(KeyAction::Quit),
        KeyCode::Char('c') if key.modifiers.contains(crossterm::event::KeyModifiers::CONTROL) => {
            Some(KeyAction::Quit)
        }
        KeyCode::Up => {
            active.scroll_up(1);
            None
        }
        KeyCode::Down => {
            active.scroll_down(1);
            None
        }
        KeyCode::PageUp => {
            active.scroll_up(10);
            None
        }
        KeyCode::PageDown => {
            active.scroll_down(10);
            None
        }
        KeyCode::End => {
            active.scroll_to_bottom();
            None
        }
        _ => None,
    }
}

/// Abstraction over the two scrollable panes so handle_key can target either.
trait Scrollable {
    fn scroll_up(&mut self, by: usize);
    fn scroll_down(&mut self, by: usize);
    fn scroll_to_bottom(&mut self);
}

impl Scrollable for ProcessPane {
    fn scroll_up(&mut self, by: usize) {
        ProcessPane::scroll_up(self, by);
    }
    fn scroll_down(&mut self, by: usize) {
        ProcessPane::scroll_down(self, by);
    }
    fn scroll_to_bottom(&mut self) {
        ProcessPane::scroll_to_bottom(self);
    }
}

impl Scrollable for ReportPane {
    fn scroll_up(&mut self, by: usize) {
        ReportPane::scroll_up(self, by);
    }
    fn scroll_down(&mut self, by: usize) {
        ReportPane::scroll_down(self, by);
    }
    fn scroll_to_bottom(&mut self) {
        ReportPane::scroll_to_bottom(self);
    }
}

async fn poll_key_event() -> io::Result<Option<KeyEvent>> {
    if event::poll(INPUT_POLL)? {
        if let Event::Key(k) = event::read()? {
            return Ok(Some(k));
        }
    }
    Ok(None)
}

fn setup_terminal() -> io::Result<CrosstermBackend<Stdout>> {
    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(stdout, EnterAlternateScreen, cursor::Hide)?;
    Ok(CrosstermBackend::new(stdout))
}

fn restore_terminal() -> io::Result<()> {
    let mut stdout = io::stdout();
    execute!(stdout, LeaveAlternateScreen, cursor::Show)?;
    disable_raw_mode()?;
    Ok(())
}

fn collect_sidebar_rows() -> Vec<(String, String, usize)> {
    // Pull a flat (source, project, session_count) list for the sidebar.
    // We re-discover rather than reuse the discovery summary because the
    // summary aggregates per-source; the sidebar wants per-project rows.
    use std::collections::HashMap;
    use oc_core::sources::base::TranscriptSource;
    let cc = oc_core::sources::claude_code::ClaudeCodeSource::default();
    let codex = oc_core::sources::codex::CodexSource::default();
    let cc_refs = cc.discover(cc.default_root(), None);
    let codex_refs = codex.discover(codex.default_root(), None);

    let mut rows: Vec<(String, String, usize)> = Vec::new();
    for (source, refs) in [("claude_code", cc_refs), ("codex", codex_refs)] {
        let mut by_proj: HashMap<String, usize> = HashMap::new();
        for r in &refs {
            *by_proj.entry(r.project.clone()).or_insert(0) += 1;
        }
        let mut sorted: Vec<(String, usize)> = by_proj.into_iter().collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        for (project, n) in sorted {
            rows.push((source.to_string(), project, n));
        }
    }
    rows
}

// Used by sidebar header.
#[allow(unused_imports)]
use DiscoverySummary as _DiscoverySummary;
