import { existsSync } from "node:fs";
import { loadConfig } from "./config.js";
import { detectClaudeCode, detectCodex } from "./detect.js";

export interface StatusReport {
  configured: boolean;
  endpoint: string | null;
  apiKeySet: boolean;
  installedAgents: {
    claude_code?: { config_path: string; events: string[]; installed_at: string; config_exists: boolean };
    codex?: { config_path: string; events: string[]; installed_at: string; config_exists: boolean };
  };
  detected: {
    claude_code_present: boolean;
    codex_present: boolean;
    curl_available: boolean;
  };
}

export function status(): StatusReport {
  const config = loadConfig();
  const cc = detectClaudeCode();
  const codex = detectCodex();

  const installed: StatusReport["installedAgents"] = {};
  if (config?.installed?.claude_code) {
    installed.claude_code = {
      ...config.installed.claude_code,
      config_exists: existsSync(config.installed.claude_code.config_path),
    };
  }
  if (config?.installed?.codex) {
    installed.codex = {
      ...config.installed.codex,
      config_exists: existsSync(config.installed.codex.config_path),
    };
  }

  return {
    configured: config !== null,
    endpoint: config?.endpoint ?? null,
    apiKeySet: !!config?.api_key,
    installedAgents: installed,
    detected: {
      claude_code_present: cc.installed,
      codex_present: codex.installed,
      curl_available: cc.has_curl || codex.has_curl,
    },
  };
}

export function formatStatus(report: StatusReport): string {
  const lines: string[] = [];
  if (!report.configured) {
    lines.push("open-context is not configured.");
    lines.push("Run `open-context setup --api-key sk-oc-...` to install.");
    return lines.join("\n");
  }

  lines.push(`endpoint: ${report.endpoint}`);
  lines.push(`api_key:  ${report.apiKeySet ? "<set>" : "<missing>"}`);
  lines.push("");
  lines.push("installed agents:");
  const ic = report.installedAgents.claude_code;
  const ix = report.installedAgents.codex;
  if (!ic && !ix) {
    lines.push("  (none)");
  }
  if (ic) {
    lines.push(`  - claude_code @ ${ic.config_path} [${ic.config_exists ? "ok" : "missing!"}]`);
    lines.push(`      events: ${ic.events.join(", ")}`);
    lines.push(`      installed: ${ic.installed_at}`);
  }
  if (ix) {
    lines.push(`  - codex @ ${ix.config_path} [${ix.config_exists ? "ok" : "missing!"}]`);
    lines.push(`      events: ${ix.events.join(", ")}`);
    lines.push(`      installed: ${ix.installed_at}`);
  }
  lines.push("");
  lines.push("detected on this machine:");
  lines.push(`  claude_code: ${report.detected.claude_code_present ? "present" : "not found"}`);
  lines.push(`  codex:       ${report.detected.codex_present ? "present" : "not found"}`);
  lines.push(`  curl:        ${report.detected.curl_available ? "available" : "missing"}`);
  return lines.join("\n");
}
