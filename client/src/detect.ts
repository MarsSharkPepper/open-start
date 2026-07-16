import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { CLAUDE_SETTINGS_PATH, CODEX_HOOKS_PATH, CODEX_CONFIG_PATH } from "./paths.js";

export interface AgentPresence {
  installed: boolean;
  config_path: string | null;
  has_curl: boolean;
}

function hasCurl(): boolean {
  try {
    execSync("command -v curl", { stdio: "ignore", shell: process.platform === "win32" ? "powershell.exe" : "/bin/sh" });
    return true;
  } catch {
    return false;
  }
}

export function detectClaudeCode(): AgentPresence {
  return {
    installed: existsSync(CLAUDE_SETTINGS_PATH),
    config_path: existsSync(CLAUDE_SETTINGS_PATH) ? CLAUDE_SETTINGS_PATH : null,
    has_curl: hasCurl(),
  };
}

export function detectCodex(): AgentPresence {
  // Codex hook discovery: hooks.json preferred, config.toml as fallback.
  const hooksExists = existsSync(CODEX_HOOKS_PATH);
  const configExists = existsSync(CODEX_CONFIG_PATH);
  return {
    installed: hooksExists || configExists,
    config_path: hooksExists ? CODEX_HOOKS_PATH : configExists ? CODEX_CONFIG_PATH : null,
    has_curl: hasCurl(),
  };
}

export interface AnyJson {
  [key: string]: unknown;
}

export function readJsonOrNull(path: string | null): AnyJson | null {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as AnyJson;
  } catch {
    return null;
  }
}
