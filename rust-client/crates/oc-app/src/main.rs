//! open-context desktop client (Rust + Ratatui).
//!
//! Phase 2: gateway + auth wired up behind a small CLI dispatcher, so each
//! piece can be exercised before the TUI lands. TUI + agent loop arrive in
//! Phase 3.

mod agent;
mod config;
mod gateway;
mod tui;

use std::env;
use std::process::ExitCode;

use anyhow::{anyhow, Result};

use crate::config::AppConfig;
use crate::gateway::auth::AuthClient;

fn main() -> ExitCode {
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("fatal: failed to start runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    match rt.block_on(run()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e:#}");
            ExitCode::from(1)
        }
    }
}

async fn run() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        usage();
        return Err(anyhow!("no subcommand"));
    }
    let cfg = AppConfig::load_or_default()?;
    let auth = AuthClient::new(cfg.endpoint.clone());
    match args[0].as_str() {
        "register" => cmd_register(&auth, &args[1..]).await,
        "login" => cmd_login(&auth, &args[1..]).await,
        "whoami" => cmd_whoami().await,
        "logout" => cmd_logout(&args[1..]).await,
        "quota" => cmd_quota(&cfg).await,
        "ping" => cmd_ping(&cfg).await,
        "analyze" => cmd_analyze(&cfg, &args[1..]).await,
        "tui" => cmd_tui(&cfg, &args[1..]).await,
        "endpoint" => cmd_endpoint(&cfg, &args[1..]),
        "--help" | "-h" | "help" => {
            usage();
            Ok(())
        }
        other => {
            usage();
            Err(anyhow!("unknown subcommand: {other}"))
        }
    }
}

fn usage() {
    let lines = [
        "open-context — desktop client",
        "",
        "Usage:",
        "  open-context endpoint [URL]              show or set the python-server URL",
        "  open-context register -e EMAIL -p PASS   create account, store JWT",
        "  open-context login    -e EMAIL -p PASS   log in, store JWT",
        "  open-context logout   [-e EMAIL]         drop stored JWT",
        "  open-context whoami                      show current login (decoded JWT)",
        "  open-context quota                       GET /v1/quota/today",
        "  open-context ping [PROMPT]               stream one /v1/messages turn",
        "  open-context analyze [--no-samples]      run the full agent analysis loop",
        "                            [--full-context] [--no-project-context]",
        "  open-context tui [--no-samples]          full-screen TUI: live process + sidebar",
        "",
        &format!("Default endpoint: {}", AppConfig::default_endpoint()),
    ];
    eprintln!("{}", lines.join("\n"));
}

// --- arg helpers ----------------------------------------------------------- //

fn flag_value<'a>(args: &'a [String], short: &str, long: &str) -> Option<&'a str> {
    let mut iter = args.iter();
    while let Some(a) = iter.next() {
        if a == short || a == long {
            return iter.next().map(|s| s.as_str());
        }
        if let Some(rest) = a.strip_prefix(&format!("{long}=")) {
            return Some(rest);
        }
    }
    None
}

fn positional<'a>(args: &'a [String], index: usize) -> Option<&'a str> {
    args.iter()
        .filter(|a| !a.starts_with('-'))
        .nth(index)
        .map(|s| s.as_str())
}

// --- commands -------------------------------------------------------------- //

async fn cmd_register(auth: &AuthClient, args: &[String]) -> Result<()> {
    let email = flag_value(args, "-e", "--email")
        .ok_or_else(|| anyhow!("--email required"))?;
    let password = flag_value(args, "-p", "--password")
        .ok_or_else(|| anyhow!("--password required"))?;
    if password.len() < 8 {
        return Err(anyhow!("password must be at least 8 characters"));
    }
    let tokens = auth.register(email, password).await?;
    crate::gateway::auth::store_tokens(email, &tokens)?;
    remember_email(email)?;
    println!("registered — stored JWT for {email}");
    Ok(())
}

async fn cmd_login(auth: &AuthClient, args: &[String]) -> Result<()> {
    let email = flag_value(args, "-e", "--email")
        .ok_or_else(|| anyhow!("--email required"))?;
    let password = flag_value(args, "-p", "--password")
        .ok_or_else(|| anyhow!("--password required"))?;
    let tokens = auth.login(email, password).await?;
    crate::gateway::auth::store_tokens(email, &tokens)?;
    remember_email(email)?;
    println!("logged in — stored JWT for {email}");
    Ok(())
}

async fn cmd_whoami() -> Result<()> {
    let cfg = AppConfig::load_or_default()?;
    let email = pick_stored_email()?;
    let tokens = crate::gateway::auth::load_tokens(&email)?
        .ok_or_else(|| anyhow!("no stored tokens for {email}; `open-context login` first"))?;
    match crate::gateway::auth::access_claims(&tokens.access) {
        Some(claims) => {
            println!("endpoint: {}", cfg.endpoint);
            println!("email:    {email}");
            println!("user_id:  {} (sub)", claims.sub);
            println!("type:     {}", claims.type_);
            println!(
                "access:  expires in {}s",
                crate::gateway::auth::access_remaining_seconds(&tokens.access).unwrap_or(0)
            );
            Ok(())
        }
        None => Err(anyhow!("stored access token is malformed — log in again")),
    }
}

async fn cmd_logout(args: &[String]) -> Result<()> {
    let email = match flag_value(args, "-e", "--email") {
        Some(e) => e.to_string(),
        None => pick_stored_email()?,
    };
    crate::gateway::auth::clear_tokens(&email)?;
    println!("cleared stored JWT for {email}");
    Ok(())
}

async fn cmd_quota(cfg: &AppConfig) -> Result<()> {
    let email = pick_stored_email()?;
    let access = ensure_fresh_access(cfg, &email).await?;
    let q = crate::gateway::quota::fetch_quota(&cfg.endpoint, &access).await?;
    println!(
        "{used} / {daily} tokens today (window {window}); per-request cap {cap}",
        used = q.used,
        daily = q.daily_token_limit,
        window = q.window,
        cap = q.max_tokens_per_request,
    );
    Ok(())
}

async fn cmd_ping(cfg: &AppConfig) -> Result<()> {
    let argv: Vec<String> = env::args().skip(1).collect();
    let prompt = positional(&argv, 0).unwrap_or("Reply with exactly: pong");
    let email = pick_stored_email()?;
    let access = ensure_fresh_access(cfg, &email).await?;
    let body = serde_json::json!({
        "model": "claude-opus-4-6",
        "max_tokens": 256,
        "stream": true,
        "messages": [{"role": "user", "content": prompt}],
    });
    let stream =
        crate::gateway::messages::stream_sse(&cfg.endpoint, &access, body).await?;
    use futures_util::StreamExt;
    tokio::pin!(stream);
    let mut acc = crate::gateway::messages::MessageAccumulator::new();
    while let Some(frame) = stream.next().await {
        let frame = frame?;
        for ev in acc.handle(frame.event(), frame.data())? {
            match ev {
                crate::gateway::messages::AccEvent::BlockDelta {
                    delta: crate::gateway::messages::BlockDelta::Text(text),
                    ..
                } => print!("{text}"),
                _ => {}
            }
        }
    }
    println!();
    Ok(())
}

async fn cmd_analyze(cfg: &AppConfig, args: &[String]) -> Result<()> {
    let flags = parse_source_flags(args)?;
    let email = pick_stored_email()?;
    let access = ensure_fresh_access(cfg, &email).await?;

    // Pull server quota first so max_tokens stays under the per-request cap.
    // The agent loop runs many turns; bumping against the cap mid-loop is a
    // hard abort we want to avoid.
    let quota = crate::gateway::quota::fetch_quota(&cfg.endpoint, &access).await?;
    eprintln!(
        "quota: {used} / {daily} tokens (window {window}); cap {cap}",
        used = quota.used,
        daily = quota.daily_token_limit,
        window = quota.window,
        cap = quota.max_tokens_per_request,
    );

    // Build ToolContext from local transcripts.
    let summary = crate::agent::sources::peek();
    if summary.total_sessions() == 0 {
        return Err(anyhow!(
            "no transcripts found; run Claude Code or Codex CLI at least once first"
        ));
    }
    eprintln!(
        "discovered: cc={} sessions / {} projects, codex={} sessions / {} projects",
        summary.cc_sessions,
        summary.cc_projects,
        summary.codex_sessions,
        summary.codex_projects,
    );
    let ctx = crate::agent::sources::build_tool_context(flags)?;

    let mut llm = oc_core::agent::types::LlmConfig::default();
    if llm.max_tokens > quota.max_tokens_per_request as usize {
        llm.max_tokens = quota.max_tokens_per_request as usize;
    }

    // Spawn agent loop in a background task; consume events here.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<crate::agent::AgentEvent>(128);
    let driver = crate::agent::AgentDriver {
        endpoint: cfg.endpoint.clone(),
        access,
        llm,
        ctx,
    };
    let handle = tokio::task::spawn(async move { driver.run(tx).await });

    while let Some(ev) = rx.recv().await {
        print_agent_event(&ev);
    }
    let outcome = handle.await.map_err(|e| anyhow!("agent task panicked: {e}"))?;

    eprintln!();
    eprintln!("=== outcome ===");
    eprintln!("  reason:        {:?}", outcome.reason);
    eprintln!("  narratives:    {}", outcome.narratives.len());
    eprintln!(
        "  aggregate:     {}",
        if outcome.aggregate_narrative.is_some() {
            "submitted"
        } else {
            "missing"
        }
    );
    eprintln!("  tool calls:    {}", outcome.tool_call_log.len());
    if !matches!(outcome.reason, crate::agent::DoneReason::EndTurn) {
        return Err(anyhow!("agent did not finish cleanly ({:?})", outcome.reason));
    }
    Ok(())
}

fn parse_source_flags(args: &[String]) -> Result<crate::agent::sources::SourceFlags> {
    let mut flags = crate::agent::sources::SourceFlags::default();
    for a in args {
        match a.as_str() {
            "--no-samples" => flags.no_samples = true,
            "--full-context" => flags.full_context = true,
            "--no-project-context" => flags.project_context = false,
            other if !other.is_empty() && !other.starts_with('-') => {
                // Ignore positionals (forward-compat for future args).
            }
            other => {
                return Err(anyhow!("unknown analyze flag: {other}"));
            }
        }
    }
    Ok(flags)
}

fn print_agent_event(ev: &crate::agent::AgentEvent) {
    use crate::agent::AgentEvent::*;
    match ev {
        TurnStart { iteration } => {
            eprintln!("\n--- turn {iteration} ---");
        }
        StreamOpen => {}
        TextDelta { text } => {
            eprint!("{text}");
        }
        ThinkingDelta { thinking } => {
            // Dimmed in TUI; for CLI just prefix.
            eprint!("\x1b[2m{thinking}\x1b[0m");
        }
        ToolUseStart { id, name } => {
            eprintln!("\n[{name}] ({id})");
        }
        ToolUseInputDelta { partial, .. } => {
            eprint!("{partial}");
        }
        ToolResult { name, result, .. } => {
            eprintln!("\n  → {name}: {result}");
        }
        TurnEnd { stop_reason } => {
            if let Some(r) = stop_reason {
                eprintln!("\n[stop_reason={r}]");
            }
        }
        NudgeInjected => {
            eprintln!("\n[nudge injected]");
        }
        Done { reason } => {
            eprintln!("\n[done: {reason:?}]");
        }
    }
}

async fn cmd_tui(cfg: &AppConfig, args: &[String]) -> Result<()> {
    let flags = parse_source_flags(args)?;
    match crate::tui::run_tui(cfg, flags).await? {
        crate::tui::TuiResult::Completed(outcome) => {
            eprintln!();
            eprintln!("=== outcome ===");
            eprintln!("  reason:     {:?}", outcome.reason);
            eprintln!("  narratives: {}", outcome.narratives.len());
            eprintln!(
                "  aggregate:  {}",
                if outcome.aggregate_narrative.is_some() {
                    "submitted"
                } else {
                    "missing"
                }
            );
            eprintln!("  tool calls: {}", outcome.tool_call_log.len());
            if !matches!(outcome.reason, crate::agent::DoneReason::EndTurn) {
                return Err(anyhow!("agent did not finish cleanly ({:?})", outcome.reason));
            }
            Ok(())
        }
        crate::tui::TuiResult::Failed(outcome) => {
            Err(anyhow!("agent failed ({:?})", outcome.reason))
        }
        crate::tui::TuiResult::QuitEarly(partial) => {
            eprintln!("quit before agent finished");
            if let Some(o) = partial {
                eprintln!(
                    "  partial:    {} narratives / {} tool calls",
                    o.narratives.len(),
                    o.tool_call_log.len()
                );
            }
            Ok(())
        }
    }
}

fn cmd_endpoint(cfg: &AppConfig, args: &[String]) -> Result<()> {
    match positional(args, 0) {
        Some(url) => {
            let mut next = cfg.clone();
            next.endpoint = url.to_string();
            next.save()?;
            println!("endpoint set to {url}");
            Ok(())
        }
        None => {
            println!("{}", cfg.endpoint);
            Ok(())
        }
    }
}

// --- shared helpers -------------------------------------------------------- //

/// Persist `email` as the active login in config. Idempotent: rewrites the
/// file each time so a re-login with a different account cleanly supersedes.
fn remember_email(email: &str) -> Result<()> {
    let mut cfg = AppConfig::load_or_default()?;
    cfg.last_email = Some(email.to_string());
    cfg.save()?;
    Ok(())
}

/// Read the single stored email from config, or error if multiple/none.
///
/// Phase 2 supports a single active login; multi-account is a TUI concern.
fn pick_stored_email() -> Result<String> {
    let cfg = AppConfig::load_or_default()?;
    cfg.last_email
        .clone()
        .ok_or_else(|| anyhow!("no active account; `open-context login -e EMAIL ...` first"))
}

/// Return a non-expired access token, refreshing (and re-storing) if needed.
async fn ensure_fresh_access(cfg: &AppConfig, email: &str) -> Result<String> {
    crate::gateway::auth::ensure_fresh_access_via(&cfg.endpoint, email).await
}
