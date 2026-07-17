//! Auth: register / login / refresh + JWT inspection + keychain storage.
//!
//! Contract mirror of `python-server/app/auth/routes.py`:
//! - `POST /v1/auth/{register,login,refresh}` all return `{access, refresh}`
//! - Access JWT carries claims `sub`(user_id), `type`("access"|"refresh"),
//!   `iat`, `exp`, `jti`; HS256-signed (server validates, we don't).
//! - Refresh rotates: server returns a fresh refresh alongside each new access.
//!
//! We decode the access JWT locally *without* signature verification — only
//! to read `exp` so we can preemptively refresh. The server remains the only
//! authority on validity; a forged local exp just causes a 401 on the next
//! request, which the caller maps back to "log in again".

use anyhow::{anyhow, Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};

use super::http_client;

/// The keychain "service" name. Combined with the email as the "username"
/// to form the keychain entry lookup key.
const KEYCHAIN_SERVICE: &str = "open-context";

/// Pair returned by all three auth endpoints.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TokenPair {
    pub access: String,
    pub refresh: String,
}

/// The JWT claims we care about locally. Other claims (`iat`, `jti`) are
/// ignored — we only need `sub` for `whoami` and `exp` for refresh gating.
#[derive(Clone, Debug, Deserialize)]
pub struct LocalClaims {
    pub sub: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub exp: i64,
}

/// HTTP client scoped to a python-server endpoint.
pub struct AuthClient {
    endpoint: String,
    http: reqwest::Client,
}

impl AuthClient {
    pub fn new(endpoint: String) -> Self {
        Self {
            endpoint,
            http: http_client(),
        }
    }

    /// `POST /v1/auth/register` — 201 on success, 409 on email taken.
    pub async fn register(&self, email: &str, password: &str) -> Result<TokenPair> {
        let body = serde_json::json!({ "email": email, "password": password });
        self.post_pair("/v1/auth/register", body, reqwest::StatusCode::CREATED)
            .await
    }

    /// `POST /v1/auth/login` — 200 on success, 401 on bad credentials.
    pub async fn login(&self, email: &str, password: &str) -> Result<TokenPair> {
        let body = serde_json::json!({ "email": email, "password": password });
        self.post_pair("/v1/auth/login", body, reqwest::StatusCode::OK)
            .await
    }

    /// `POST /v1/auth/refresh` — rotates both tokens. 401 if refresh invalid.
    pub async fn refresh(&self, refresh: &str) -> Result<TokenPair> {
        let body = serde_json::json!({ "refresh": refresh });
        self.post_pair("/v1/auth/refresh", body, reqwest::StatusCode::OK)
            .await
    }

    async fn post_pair(
        &self,
        path: &str,
        body: serde_json::Value,
        expected: reqwest::StatusCode,
    ) -> Result<TokenPair> {
        let url = format!("{}{path}", self.endpoint);
        let resp = self.http.post(&url).json(&body).send().await.context("auth POST")?;
        let status = resp.status();
        if status != expected {
            // Best-effort error body unwrap: server returns {"detail":{"type":..,"message":..}}
            // but other shapes (plain string, missing detail) are tolerated.
            let text = resp.text().await.unwrap_or_default();
            return Err(decode_error(status, &text));
        }
        let pair = resp.json::<TokenPair>().await.context("parsing TokenPair")?;
        Ok(pair)
    }
}

/// Decode the server's FastAPI error envelope into a readable anyhow error.
/// Tolerates `{detail: {type, message}}`, `{detail: "string"}`, and raw text.
pub(crate) fn decode_error(status: reqwest::StatusCode, body: &str) -> anyhow::Error {
    let detail: Option<(String, String)> = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| {
            let d = v.get("detail")?;
            if let Some(obj) = d.as_object() {
                let t = obj.get("type").and_then(|x| x.as_str()).unwrap_or("?");
                let m = obj.get("message").and_then(|x| x.as_str()).unwrap_or("");
                Some((t.to_string(), m.to_string()))
            } else if let Some(s) = d.as_str() {
                Some(("detail".to_string(), s.to_string()))
            } else {
                None
            }
        });
    match detail {
        Some((t, m)) if !m.is_empty() => anyhow!("{status}: [{t}] {m}"),
        Some((t, _)) => anyhow!("{status}: [{t}]"),
        None => anyhow!("{status}: {body}"),
    }
}

// --------------------------------------------------------------------------- //
// JWT inspection (no signature verification).
// --------------------------------------------------------------------------- //

/// Decode the claims segment of an access JWT. Returns None on malformed.
pub fn access_claims(token: &str) -> Option<LocalClaims> {
    let mut parts = token.split('.');
    let _header = parts.next()?;
    let claims_b64 = parts.next()?;
    // JWT uses URL-safe base64 *without* padding.
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(claims_b64)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(claims_b64))
        .ok()?;
    serde_json::from_slice::<LocalClaims>(&bytes).ok()
}

/// Seconds until the access JWT expires. None if malformed.
pub fn access_remaining_seconds(token: &str) -> Option<i64> {
    let claims = access_claims(token)?;
    let now = chrono::Utc::now().timestamp();
    Some(claims.exp - now)
}

/// True if the access JWT is missing, malformed, or past its exp.
#[allow(dead_code)]
pub fn is_access_expired(token: &str) -> bool {
    match access_remaining_seconds(token) {
        Some(rem) => rem <= 0,
        None => true,
    }
}

/// True if the access JWT will expire within `skew_seconds`. This is the
/// refresh trigger: refresh preemptively so a slow request doesn't hit a 401
/// mid-flight. Also returns true for malformed tokens.
pub fn needs_refresh(token: &str, skew_seconds: i64) -> bool {
    match access_remaining_seconds(token) {
        Some(rem) => rem < skew_seconds,
        None => true,
    }
}

// --------------------------------------------------------------------------- //
// Keychain storage.
// --------------------------------------------------------------------------- //

/// Store both tokens for `email` in the OS keychain. The access+refresh pair
/// is JSON-serialized together so a future rotation lands atomically.
pub fn store_tokens(email: &str, tokens: &TokenPair) -> Result<()> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, email)?;
    let raw = serde_json::to_string(tokens).context("serializing tokens")?;
    entry
        .set_password(&raw)
        .map_err(|e| anyhow!("keyring set_password failed: {e}"))
}

/// Load stored tokens for `email`. None if no entry exists.
pub fn load_tokens(email: &str) -> Result<Option<TokenPair>> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, email)?;
    match entry.get_password() {
        Ok(raw) => {
            let pair: TokenPair = serde_json::from_str(&raw)
                .context("parsing stored tokens (corrupted keychain entry)")?;
            Ok(Some(pair))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(anyhow!("keyring get_password failed: {e}")),
    }
}

/// Drop stored tokens for `email`. No-op if there is no entry.
pub fn clear_tokens(email: &str) -> Result<()> {
    let entry = keyring::Entry::new(KEYCHAIN_SERVICE, email)?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(anyhow!("keyring delete failed: {e}")),
    }
}

/// Return a non-expired access token for `email`, refreshing first if needed.
///
/// Shared by the CLI dispatcher and the TUI entrypoint. On a successful
/// refresh, the rotated pair is persisted back to the keychain before the
/// new access is handed back, so a mid-flight crash never leaves the stored
/// refresh out of sync with the server's rotation table.
pub async fn ensure_fresh_access_via(endpoint: &str, email: &str) -> Result<String> {
    let tokens = load_tokens(email)?
        .ok_or_else(|| anyhow!("no stored tokens for {email}; `open-context login` first"))?;
    if needs_refresh(&tokens.access, 60) {
        let auth = AuthClient::new(endpoint.to_string());
        match auth.refresh(&tokens.refresh).await {
            Ok(new_tokens) => {
                store_tokens(email, &new_tokens)?;
                Ok(new_tokens.access)
            }
            Err(e) => Err(anyhow!("refresh failed ({e:#}); please `open-context login` again")),
        }
    } else {
        Ok(tokens.access)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;

    /// Build a fake JWT with only the claims we decode locally.
    fn fake_jwt(exp: i64) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let claims = URL_SAFE_NO_PAD.encode(json!({"sub":"42","type":"access","exp":exp}).to_string());
        format!("{header}.{claims}.sig")
    }

    #[test]
    fn access_claims_decodes_sub_type_exp() {
        let t = fake_jwt(1_700_000_000);
        let c = access_claims(&t).expect("claims decode");
        assert_eq!(c.sub, "42");
        assert_eq!(c.type_, "access");
        assert_eq!(c.exp, 1_700_000_000);
    }

    #[test]
    fn is_access_expired_true_for_past_exp() {
        let past = fake_jwt(chrono::Utc::now().timestamp() - 60);
        assert!(is_access_expired(&past));
    }

    #[test]
    fn needs_refresh_triggers_within_skew_window() {
        let now = chrono::Utc::now().timestamp();
        let soon = fake_jwt(now + 30);
        assert!(needs_refresh(&soon, 60)); // 30s left < 60s skew → refresh
        let later = fake_jwt(now + 120);
        assert!(!needs_refresh(&later, 60));
    }

    #[test]
    fn malformed_token_treated_as_expired() {
        assert!(is_access_expired("not.a.jwt"));
        assert!(access_claims("garbage").is_none());
    }

    #[test]
    fn decode_error_unwraps_detail_object() {
        let body = r#"{"detail":{"type":"invalid_credentials","message":"bad pw"}}"#;
        let e = decode_error(reqwest::StatusCode::UNAUTHORIZED, body);
        let msg = format!("{e:#}");
        assert!(msg.contains("invalid_credentials"));
        assert!(msg.contains("bad pw"));
        assert!(msg.contains("401"));
    }

    #[test]
    fn decode_error_tolerates_plain_string_detail() {
        let body = r#"{"detail":"something broke"}"#;
        let e = decode_error(reqwest::StatusCode::INTERNAL_SERVER_ERROR, body);
        let msg = format!("{e:#}");
        assert!(msg.contains("something broke"));
    }
}
