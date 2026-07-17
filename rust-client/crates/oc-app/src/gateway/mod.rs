//! Gateway to the python-server: HTTP client + auth + quota + SSE messages.
//!
//! All network code lives under `oc_app::gateway`. The agent loop (Phase 3)
//! will drive `messages::stream_messages` and dispatch tool_use via oc-core;
//! the TUI will surface the resulting stream events.

pub mod auth;
pub mod messages;
pub mod quota;

use std::time::Duration;

/// Build the shared reqwest client. rustls avoids a system OpenSSL dep,
/// matching the "single binary, no system setup" goal.
pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .connect_timeout(Duration::from_secs(10))
        .user_agent(concat!(
            "open-context/",
            env!("CARGO_PKG_VERSION"),
        ))
        .build()
        .expect("reqwest client builder must not fail with sane defaults")
}
