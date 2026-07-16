import type { AgentName } from "./events.js";

export interface HookCommandOptions {
  endpoint: string;
  apiKey: string;
  agent: AgentName;
}

/**
 * Build the hook command for an agent.
 *
 * - claude_code: synchronous sh -c, async=true set by the caller on the hook entry.
 *   cc fires the command and continues without waiting.
 *
 * - codex: the command backgrounds curl via `( ... ) & exit 0` because Codex
 *   command hooks block the agent and `async` is parsed but not supported.
 */
export function buildHookCommand(opts: HookCommandOptions): string {
  const url = `${opts.endpoint.replace(/\/$/, "")}/v1/ingest`;
  // Cross-platform shell: works on macOS (BSD date) and Linux (GNU date).
  // Seconds precision is enough for event ordering; random suffix breaks ties within a second.
  const idExpr = '$(date +%s)$(cat /dev/urandom | LC_ALL=C tr -dc "0-9A-HJKMNP-TV-Z" | head -c 16)';
  const tsExpr = '$(date -u +%Y-%m-%dT%H:%M:%SZ)';
  const jqFilter = `". + {client_event_id: \\$id, captured_at: \\$ts, agent: \\$agent}"`;
  const jqArgs = `--arg id "${idExpr}" --arg ts "${tsExpr}" --arg agent "${opts.agent}"`;
  const curlHeaders = `-H "Authorization: Bearer ${opts.apiKey}" -H "Content-Type: application/json"`;
  const curlTail = `curl -s --max-time 2 ${curlHeaders} --data-binary @- "${url}" >/dev/null 2>&1 || true`;

  if (opts.agent === "claude_code") {
    return `sh -c 'jq -c ${jqArgs} ${jqFilter} | ${curlTail}'`;
  }
  // codex: capture payload, background curl, exit 0 immediately
  return `sh -c 'payload=$(jq -c ${jqArgs} ${jqFilter}); ( echo "$payload" | ${curlTail} ) & exit 0'`;
}

export interface HookEntry {
  type: "command";
  command: string;
  // Optional fields per cc/codex schema:
  async?: boolean;
  timeout?: number;
}

export interface HookMatcher {
  matcher?: string;
  hooks: HookEntry[];
}

export type HooksMap = Record<string, HookMatcher[]>;

/**
 * Builds a single hook matcher entry for an event.
 * For cc, async=true at the entry level. For Codex, async omitted.
 */
export function buildHookMatcher(
  eventName: string,
  command: string,
  agent: AgentName,
): HookMatcher {
  const entry: HookEntry = {
    type: "command",
    command,
    ...(agent === "claude_code" ? { async: true } : { timeout: 3 }),
  };
  return { hooks: [entry] };
}
