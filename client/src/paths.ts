import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

export const home = homedir();

export const OPEN_CONTEXT_DIR = join(home, ".open-context");
export const CONFIG_PATH = join(OPEN_CONTEXT_DIR, "config.json");

export const CLAUDE_SETTINGS_PATH = join(home, ".claude", "settings.json");
export const CODEX_HOOKS_PATH = join(home, ".codex", "hooks.json");
export const CODEX_CONFIG_PATH = join(home, ".codex", "config.toml");

export const DEFAULT_ENDPOINT = "https://api.open-context.dev";

export function fileExists(path: string): boolean {
  return existsSync(path);
}
