export type AgentName = "claude_code" | "codex";

export const CLAUDE_CODE_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SubagentStop",
  "SessionEnd",
] as const;

export const CODEX_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "SubagentStart",
  "SubagentStop",
  "Stop",
] as const;

export type ClaudeCodeEvent = (typeof CLAUDE_CODE_EVENTS)[number];
export type CodexEvent = (typeof CODEX_EVENTS)[number];

export function isClaudeCodeEvent(name: string): boolean {
  return (CLAUDE_CODE_EVENTS as readonly string[]).includes(name);
}

export function isCodexEvent(name: string): boolean {
  return (CODEX_EVENTS as readonly string[]).includes(name);
}
