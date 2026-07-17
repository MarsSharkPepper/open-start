//! On-disk configuration: endpoint URL, marker, last-login email.
//!
//! JWTs are NOT stored here — they live in the OS keychain (see
//! `gateway::auth`). This file holds only non-sensitive, user-inspectable
//! settings so `cat ~/.config/open-context/config.toml` is always safe.
//!
//! File path: `${XDG_CONFIG_HOME:-~/.config}/open-context/config.toml`
//! File mode: 0600 anyway, defensive against future sensitive additions.

use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

const CONFIG_DIR_NAME: &str = "open-context";
const CONFIG_FILE_NAME: &str = "config.toml";

/// Non-sensitive client config. Mirrors the Python client's `~/.open-context/config.json`
/// in spirit but uses TOML and lives under XDG.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppConfig {
    /// Base URL of the python-server gateway, no trailing slash.
    pub endpoint: String,
    /// Stable identity used by the installer client to find our hooks.
    /// Carried over so the same identity is usable from the desktop client.
    #[serde(default = "default_marker")]
    pub marker: String,
    /// Last successfully-logged-in account. Single-account Phase 2 convenience.
    #[serde(default)]
    pub last_email: Option<String>,
}

fn default_marker() -> String {
    "open-context.dev".to_string()
}

impl AppConfig {
    pub fn default_endpoint() -> &'static str {
        "http://localhost:8000"
    }

    pub fn load_or_default() -> Result<Self> {
        let path = match config_path() {
            Some(p) => p,
            None => return Ok(Self::default_config()),
        };
        if !path.exists() {
            return Ok(Self::default_config());
        }
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("reading config at {}", path.display()))?;
        let cfg: AppConfig = toml::from_str(&raw)
            .with_context(|| format!("parsing config at {}", path.display()))?;
        Ok(cfg)
    }

    pub fn save(&self) -> Result<()> {
        let dir = config_dir()
            .ok_or_else(|| anyhow::anyhow!("cannot determine config dir (no HOME)"))?;
        fs::create_dir_all(&dir)
            .with_context(|| format!("creating config dir {}", dir.display()))?;
        let path = dir.join(CONFIG_FILE_NAME);
        let raw = toml::to_string_pretty(self)
            .with_context(|| "serializing config")?;
        fs::write(&path, raw)
            .with_context(|| format!("writing config to {}", path.display()))?;
        // Defensive 0600 — file currently holds no secrets but future fields might.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perm = fs::metadata(&path)?.permissions();
            perm.set_mode(0o600);
            fs::set_permissions(&path, perm).ok();
        }
        Ok(())
    }

    fn default_config() -> Self {
        Self {
            endpoint: Self::default_endpoint().to_string(),
            marker: default_marker(),
            last_email: None,
        }
    }
}

fn config_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join(CONFIG_DIR_NAME))
}

pub fn config_path() -> Option<PathBuf> {
    config_dir().map(|d| d.join(CONFIG_FILE_NAME))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_points_at_local_8000() {
        let c = AppConfig::default_config();
        assert_eq!(c.endpoint, "http://localhost:8000");
        assert_eq!(c.marker, "open-context.dev");
        assert!(c.last_email.is_none());
    }

    #[test]
    fn round_trips_through_toml() {
        let c = AppConfig {
            endpoint: "https://gpu.example.com".into(),
            marker: "open-context.dev".into(),
            last_email: Some("a@b.c".into()),
        };
        let s = toml::to_string(&c).unwrap();
        let back: AppConfig = toml::from_str(&s).unwrap();
        assert_eq!(back.endpoint, c.endpoint);
        assert_eq!(back.last_email.as_deref(), Some("a@b.c"));
    }
}
