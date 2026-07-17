//! LLM backend configuration. Port of `LLMConfig` in `runner.py:57-98`.
//!
//! Defaults resolve from the environment so the runner works without CLI flags
//! when the caller has already exported ANTHROPIC_* vars. The binary layer
//! (oc-app) overrides via CLI flags / config file.

use serde::{Deserialize, Serialize};

/// Default model for direct Anthropic API. Override via config or CLI.
pub const DEFAULT_MODEL: &str = "claude-opus-4-6";

/// All knobs for the LLM backend the agent talks to.
///
/// Port of `LLMConfig` — `api_key` is preferred over `auth_token` when both
/// are set, matching `resolved_auth` in Python.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LlmConfig {
    pub model: String,
    /// `None` → caller picks up `ANTHROPIC_BASE_URL` from env.
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub auth_token: Option<String>,
    /// Drop `thinking: {type: adaptive}` (self-hosted backends that reject it).
    pub no_thinking: bool,
    /// Drop `cache_control` (self-hosted backends that don't support it).
    pub no_cache: bool,
    pub max_tokens: usize,
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            model: DEFAULT_MODEL.to_string(),
            base_url: None,
            api_key: None,
            auth_token: None,
            no_thinking: false,
            no_cache: false,
            max_tokens: 16000,
        }
    }
}

impl LlmConfig {
    /// First non-empty auth credential (api_key preferred, then auth_token).
    /// Port of `resolved_auth` in `runner.py:85-87`.
    pub fn resolved_auth(&self) -> Option<&str> {
        self.api_key
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| self.auth_token.as_deref().filter(|s| !s.is_empty()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_uses_reference_model_and_16k_tokens() {
        let c = LlmConfig::default();
        assert_eq!(c.model, "claude-opus-4-6");
        assert_eq!(c.max_tokens, 16000);
        assert!(!c.no_thinking);
        assert!(!c.no_cache);
    }

    #[test]
    fn resolved_auth_prefers_api_key() {
        let c = LlmConfig {
            api_key: Some("sk-1".into()),
            auth_token: Some("tok".into()),
            ..Default::default()
        };
        assert_eq!(c.resolved_auth(), Some("sk-1"));
    }

    #[test]
    fn resolved_auth_falls_back_to_auth_token() {
        let c = LlmConfig {
            api_key: None,
            auth_token: Some("tok".into()),
            ..Default::default()
        };
        assert_eq!(c.resolved_auth(), Some("tok"));
    }
}
