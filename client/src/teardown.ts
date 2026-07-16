import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig, updateConfig, type OpenContextConfig } from "./config.js";
import { stripOurHooksFromConfig, makeIsOurEntry, type AnyJson } from "./merge.js";

export interface TeardownResult {
  removed: string[];
  notInstalled: boolean;
  config: OpenContextConfig | null;
}

function readJsonFile(path: string): AnyJson | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as AnyJson;
  } catch {
    return null;
  }
}

export function teardown(): TeardownResult {
  const config = loadConfig();
  if (!config) return { removed: [], notInstalled: true, config: null };

  const removed: string[] = [];
  const urlSubstrings = [`${config.endpoint.replace(/\/$/, "")}/v1/ingest`, config.marker];
  const isOurEntry = makeIsOurEntry(urlSubstrings);

  for (const [agent, install] of Object.entries(config.installed)) {
    if (!install) continue;
    const path = install.config_path;
    if (!existsSync(path)) {
      removed.push(`${agent} (config already gone: ${path})`);
      continue;
    }
    const existing = readJsonFile(path);
    if (existing === null) {
      removed.push(`${agent} (config unreadable: ${path})`);
      continue;
    }
    const stripped = stripOurHooksFromConfig(existing, install.events, isOurEntry);
    writeFileSync(path, JSON.stringify(stripped, null, 2) + "\n", "utf8");
    removed.push(`${agent} (${path})`);
  }

  const cleared = updateConfig((c) => {
    c.installed = {};
    return c;
  });

  return { removed, notInstalled: false, config: cleared };
}
