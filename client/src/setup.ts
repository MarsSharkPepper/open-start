import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import {
  CLAUDE_SETTINGS_PATH,
  CODEX_HOOKS_PATH,
  CODEX_CONFIG_PATH,
  DEFAULT_ENDPOINT,
} from "./paths.js";
import {
  detectClaudeCode,
  detectCodex,
} from "./detect.js";
import {
  CLAUDE_CODE_EVENTS,
  CODEX_EVENTS,
  type AgentName,
} from "./events.js";
import { buildHookCommand, buildHookMatcher, type HooksMap } from "./templates.js";
import { makeIsOurEntry, mergeHooksIntoConfig, type AnyJson } from "./merge.js";
import { loadConfig, saveConfig, updateConfig, type AgentInstall, type OpenContextConfig } from "./config.js";

export interface SetupOptions {
  apiKey: string;
  endpoint?: string;
  agents?: AgentName[];
  force?: boolean;
}

export interface SetupResult {
  installed: AgentName[];
  skipped: { agent: AgentName; reason: string }[];
  config: OpenContextConfig;
}

function readJsonFile(path: string): AnyJson | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as AnyJson;
  } catch {
    return null;
  }
}

function writeJsonFile(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  // Preserve 0o600 when the file is in ~/.open-context, otherwise default perms.
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf8");
  if (path.includes(".open-context")) {
    chmodSync(path, 0o600);
  }
}

function buildHooksForAgent(
  agent: AgentName,
  endpoint: string,
  apiKey: string,
  marker: string,
): { hooks: HooksMap; events: readonly string[]; url: string } {
  const url = `${endpoint.replace(/\/$/, "")}/v1/ingest`;
  const events = agent === "claude_code" ? CLAUDE_CODE_EVENTS : CODEX_EVENTS;
  const command = buildHookCommand({ endpoint, apiKey, agent });
  const hooks: HooksMap = {};
  for (const event of events) {
    hooks[event] = [buildHookMatcher(event, command, agent)];
  }
  return { hooks, events, url };
}

export function setup(opts: SetupOptions): SetupResult {
  if (!opts.apiKey) throw new Error("api_key is required");
  const endpoint = (opts.endpoint || DEFAULT_ENDPOINT).replace(/\/$/, "");

  // Detect available agents if not specified.
  let agents = opts.agents;
  if (!agents || agents.length === 0) {
    const cc = detectClaudeCode();
    const codex = detectCodex();
    agents = [
      ...(cc.installed ? (["claude_code"] as AgentName[]) : []),
      ...(codex.installed ? (["codex"] as AgentName[]) : []),
    ];
  }

  const current = loadConfig();
  const marker = current?.marker ?? "open-context.dev";

  const installed: AgentName[] = [];
  const skipped: { agent: AgentName; reason: string }[] = [];
  const newInstalled: Record<string, AgentInstall> = current?.installed ?? {};

  for (const agent of agents) {
    if (agent === "claude_code") {
      const presence = detectClaudeCode();
      if (!presence.installed) {
        // Create the settings file if missing — cc reads it on next start.
        mkdirSync(dirname(CLAUDE_SETTINGS_PATH), { recursive: true });
      }
      if (!presence.has_curl) {
        skipped.push({ agent, reason: "curl not found on PATH" });
        continue;
      }
      const { hooks, events, url } = buildHooksForAgent(agent, endpoint, opts.apiKey, marker);
      const existing = readJsonFile(CLAUDE_SETTINGS_PATH) ?? {};
      const isOurEntry = makeIsOurEntry([url, marker]);
      const merged = mergeHooksIntoConfig(existing, hooks, isOurEntry);
      writeJsonFile(CLAUDE_SETTINGS_PATH, merged);

      newInstalled.claude_code = {
        config_path: CLAUDE_SETTINGS_PATH,
        events: [...events],
        installed_at: new Date().toISOString(),
      };
      installed.push(agent);
    } else if (agent === "codex") {
      const presence = detectCodex();
      const targetPath = existsSync(CODEX_HOOKS_PATH)
        ? CODEX_HOOKS_PATH
        : existsSync(CODEX_CONFIG_PATH)
          ? CODEX_CONFIG_PATH
          : CODEX_HOOKS_PATH;
      if (!presence.has_curl) {
        skipped.push({ agent, reason: "curl not found on PATH" });
        continue;
      }
      if (targetPath.endsWith(".toml")) {
        skipped.push({
          agent,
          reason: `Codex config at ${targetPath} is TOML; please use ~/.codex/hooks.json (Codex supports both, prefer hooks.json).`,
        });
        continue;
      }
      const { hooks, events, url } = buildHooksForAgent(agent, endpoint, opts.apiKey, marker);
      const existing = readJsonFile(targetPath) ?? {};
      const isOurEntry = makeIsOurEntry([url, marker]);
      const merged = mergeHooksIntoConfig(existing, hooks, isOurEntry);
      writeJsonFile(targetPath, merged);

      newInstalled.codex = {
        config_path: targetPath,
        events: [...events],
        installed_at: new Date().toISOString(),
      };
      installed.push(agent);
    }
  }

  const config = updateConfig({
    endpoint,
    api_key: opts.apiKey,
    marker,
    installed: newInstalled,
  });

  return { installed, skipped, config };
}

// re-export for callers
export { saveConfig };
