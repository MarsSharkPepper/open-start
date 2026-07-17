//! `GET /v1/quota/today`.
//!
//! Mirror of `python-server/app/quota/routes.py`:
//! `{used, daily_token_limit, max_tokens_per_request, window}` where `window`
//! is a calendar date (ISO `YYYY-MM-DD`) — not a reset timestamp.

use anyhow::{anyhow, Context, Result};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use super::auth::decode_error;
use super::http_client;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[allow(dead_code)] // public surface consumed by main CLI + Phase 3 TUI
pub struct QuotaToday {
    pub used: i64,
    pub daily_token_limit: i64,
    pub max_tokens_per_request: i64,
    pub window: NaiveDate,
}

pub async fn fetch_quota(endpoint: &str, access: &str) -> Result<QuotaToday> {
    let http = http_client();
    let url = format!("{endpoint}/v1/quota/today");
    let resp = http
        .get(&url)
        .bearer_auth(access)
        .send()
        .await
        .context("quota GET")?;
    let status = resp.status();
    if status != reqwest::StatusCode::OK {
        let text = resp.text().await.unwrap_or_default();
        return Err(decode_error(status, &text));
    }
    let q: QuotaToday = resp
        .json()
        .await
        .context("parsing QuotaToday (server/client schema drift?)")?;
    if q.daily_token_limit <= 0 {
        return Err(anyhow!(
            "server returned nonsensical daily_token_limit={}",
            q.daily_token_limit
        ));
    }
    Ok(q)
}

impl std::fmt::Display for QuotaToday {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} / {} tokens ({}); cap {}",
            self.used, self.daily_token_limit, self.window, self.max_tokens_per_request
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_server_response_shape() {
        let raw = r#"{
            "used": 1234,
            "daily_token_limit": 500000,
            "max_tokens_per_request": 16000,
            "window": "2026-07-15"
        }"#;
        let q: QuotaToday = serde_json::from_str(raw).unwrap();
        assert_eq!(q.used, 1234);
        assert_eq!(q.window, NaiveDate::from_ymd_opt(2026, 7, 15).unwrap());
    }
}
