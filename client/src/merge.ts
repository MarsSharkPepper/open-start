import type { HookMatcher, HooksMap } from "./templates.js";

export type AnyJson = { [key: string]: unknown };

/**
 * Detect whether a hook matcher entry was added by us.
 * We mark entries by embedding the ingest URL substring in the command.
 */
export function makeIsOurEntry(urlSubstrings: string[]): (m: HookMatcher) => boolean {
  return (m: HookMatcher) => {
    if (!m || !Array.isArray(m.hooks)) return false;
    return m.hooks.some((h) => {
      const cmd = (h && typeof h === "object" && "command" in h) ? String((h as { command: unknown }).command ?? "") : "";
      if (!cmd) return false;
      return urlSubstrings.some((s) => cmd.includes(s));
    });
  };
}

/**
 * Merge our hook entries into an existing config object.
 * - Preserves all top-level keys (permissions, etc. for cc settings.json).
 * - For each event we hook, removes our previous entries (idempotency) then appends new ones.
 * - Preserves user's own hook entries.
 */
export function mergeHooksIntoConfig(
  config: AnyJson | null,
  newHooks: HooksMap,
  isOurEntry: (m: HookMatcher) => boolean,
): AnyJson {
  const base: AnyJson = config ?? {};
  const existingHooks = (base.hooks as HooksMap | undefined) ?? {};
  const merged: HooksMap = { ...existingHooks };

  for (const [event, matchers] of Object.entries(newHooks)) {
    const existing = existingHooks[event] ?? [];
    const preserved = existing.filter((m) => !isOurEntry(m));
    merged[event] = [...preserved, ...matchers];
  }

  return { ...base, hooks: merged };
}

/**
 * Remove all our hook entries from a config object.
 * Returns the cleaned config (still preserves user's other settings/hooks).
 */
export function stripOurHooksFromConfig(
  config: AnyJson | null,
  events: string[],
  isOurEntry: (m: HookMatcher) => boolean,
): AnyJson {
  const base: AnyJson = config ?? {};
  const existingHooks = (base.hooks as HooksMap | undefined) ?? {};
  const merged: HooksMap = { ...existingHooks };

  for (const event of events) {
    const existing = existingHooks[event];
    if (!existing) continue;
    const preserved = existing.filter((m) => !isOurEntry(m));
    if (preserved.length === 0) {
      delete merged[event];
    } else {
      merged[event] = preserved;
    }
  }

  return { ...base, hooks: merged };
}
