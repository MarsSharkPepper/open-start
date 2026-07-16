import { mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { CONFIG_PATH, OPEN_CONTEXT_DIR } from "./paths.js";

export interface AgentInstall {
  config_path: string;
  events: string[];
  installed_at: string;
}

export interface OpenContextConfig {
  endpoint: string;
  api_key: string;
  marker: string;
  installed: {
    claude_code?: AgentInstall;
    codex?: AgentInstall;
  };
}

export const DEFAULT_MARKER = "open-context.dev";

export function loadConfig(): OpenContextConfig | null {
  if (!existsSync(CONFIG_PATH)) return null;
  try {
    const raw = readFileSync(CONFIG_PATH, "utf8");
    return JSON.parse(raw) as OpenContextConfig;
  } catch {
    return null;
  }
}

export function saveConfig(config: OpenContextConfig): void {
  mkdirSync(OPEN_CONTEXT_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  // Ensure mode even if file existed.
  chmodSync(CONFIG_PATH, 0o600);
}

export function updateConfig(
  patch: Partial<OpenContextConfig> | ((c: OpenContextConfig) => OpenContextConfig)
): OpenContextConfig {
  const current = loadConfig();
  const base: OpenContextConfig = current ?? {
    endpoint: "",
    api_key: "",
    marker: DEFAULT_MARKER,
    installed: {},
  };
  const next = typeof patch === "function" ? patch(base) : { ...base, ...patch };
  saveConfig(next);
  return next;
}

export function clearInstalledAgents(config: OpenContextConfig): OpenContextConfig {
  config.installed = {};
  saveConfig(config);
  return config;
}
