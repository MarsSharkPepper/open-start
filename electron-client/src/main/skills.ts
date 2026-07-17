/**
 * Ported from analysis/coder_profile/skills.py.
 *
 * Scans ~/.claude/plugins/ to enumerate installed Claude Code skills/plugins,
 * used by the peek_installed_skills agent tool to compute the "installed but
 * never used" diff against transcript-derived skill_usage.
 *
 * Privacy contract (do not violate):
 *   - Only reads frontmatter (name + description) of SKILL.md and commands/*.md.
 *   - Never reads skill body content.
 *   - All IO errors are swallowed and surfaced in `unscannable`; never throws.
 *
 * Differs from Python: async because fast-glob is async (Node FS).
 * Behavior is otherwise byte-exact with the Python spec.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import glob from 'fast-glob';

// Module-level so tests can monkeypatch; resolved at import time.
export const PLUGINS_HOME = join(homedir(), '.claude', 'plugins');

// Built-in skills shipped with Claude Code itself; not discoverable on disk.
// Will drift as upstream adds new ones.
export const BUILTIN_SKILLS: ReadonlySet<string> = new Set([
  'claude-api',
  'update-config',
  'frontend-design',
  'loop',
  'simplify',
  'keybindings-help',
]);

// Minimal frontmatter parser — we only need name + description. No YAML dep.
const NAME_RE = /^name:\s*(.+?)\s*$/m;
const DESC_RE = /^description:\s*(.+?)\s*$/m;
const DESC_CAP = 200;

export interface InstalledSkill {
  name: string;
  description: string | null;
  kind: 'skill' | 'command';
  source: 'plugin' | 'builtin';
  plugin: string | null;
  marketplace: string | null;
  path?: string;
  note?: string;
}

export interface ScanResult {
  installed: InstalledSkill[];
  unscannable: string[] | null;
}

interface ParsedFrontmatter {
  name: string | null;
  description: string | null;
}

function parseFrontmatter(text: string): ParsedFrontmatter {
  if (!text.startsWith('---')) return { name: null, description: null };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { name: null, description: null };
  const block = text.slice(3, end);
  const nameM = NAME_RE.exec(block);
  const descM = DESC_RE.exec(block);
  const name = nameM && nameM[1] ? nameM[1].trim().replace(/^["']|["']$/g, '') : null;
  let desc = descM && descM[1] ? descM[1].trim().replace(/^["']|["']$/g, '') : null;
  if (desc && desc.length > DESC_CAP) desc = desc.slice(0, DESC_CAP) + '…';
  return { name, description: desc };
}

async function scanOnePlugin(installPath: string): Promise<InstalledSkill[]> {
  const found: InstalledSkill[] = [];

  // Skills: skills/<name>/SKILL.md
  const skillsDir = join(installPath, 'skills');
  let skillMdFiles: string[] = [];
  try {
    skillMdFiles = await glob('*/SKILL.md', { cwd: skillsDir });
  } catch {
    skillMdFiles = [];
  }
  for (const rel of [...skillMdFiles].sort()) {
    const mdPath = join(skillsDir, rel);
    let text: string;
    try {
      text = await readFile(mdPath, 'utf-8');
    } catch {
      continue;
    }
    const { name, description } = parseFrontmatter(text);
    const parts = rel.split('/');
    const dirName = parts[0] ?? 'unknown';
    found.push({
      name: name ?? dirName,
      description,
      kind: 'skill',
      source: 'plugin',
      plugin: null,
      marketplace: null,
      path: join('skills', rel),
    });
  }

  // Commands: commands/<name>.md
  const cmdsDir = join(installPath, 'commands');
  let cmdFiles: string[] = [];
  try {
    cmdFiles = await glob('*.md', { cwd: cmdsDir });
  } catch {
    cmdFiles = [];
  }
  for (const rel of [...cmdFiles].sort()) {
    const mdPath = join(cmdsDir, rel);
    let text: string;
    try {
      text = await readFile(mdPath, 'utf-8');
    } catch {
      continue;
    }
    const { name, description } = parseFrontmatter(text);
    const stem = rel.replace(/\.md$/, '');
    found.push({
      name: name ?? stem,
      description,
      kind: 'command',
      source: 'plugin',
      plugin: null,
      marketplace: null,
      path: join('commands', rel),
    });
  }

  return found;
}

// `pluginsHome` override is the TS equivalent of Python's
// `monkeypatch.setattr(skills, "PLUGINS_HOME", ...)` — ESM `const` exports
// cannot be mutated from outside, so tests pass the fixture path explicitly.
// Production callers omit it and get the real ~/.claude/plugins.
export async function scanInstalledSkills(opts?: { pluginsHome?: string }): Promise<ScanResult> {
  const pluginsHome = opts?.pluginsHome ?? PLUGINS_HOME;
  const installed: InstalledSkill[] = [];
  const unscannable: string[] = [];

  // Built-in skills first — ship with Claude Code itself, not on disk.
  const builtins = Array.from(BUILTIN_SKILLS).sort();
  for (const name of builtins) {
    installed.push({
      name,
      description: null,
      kind: 'skill',
      source: 'builtin',
      plugin: null,
      marketplace: null,
      note: 'Claude Code 内置 skill,安装状态无法验证',
    });
  }

  const manifestPath = join(pluginsHome, 'installed_plugins.json');
  let manifestStat;
  try {
    manifestStat = await stat(manifestPath);
  } catch {
    return { installed, unscannable: null };
  }
  if (!manifestStat.isFile()) {
    return { installed, unscannable: null };
  }

  let data: unknown;
  try {
    const raw = await readFile(manifestPath, 'utf-8');
    data = JSON.parse(raw);
  } catch (e) {
    const err = e as Error;
    return {
      installed,
      unscannable: [`installed_plugins.json parse failed: ${err.name}: ${err.message}`],
    };
  }

  if (typeof data !== 'object' || data === null) {
    return {
      installed,
      unscannable: [`installed_plugins.json schema unexpected: top-level=${typeof data}`],
    };
  }
  const dataObj = data as Record<string, unknown>;
  const plugins = dataObj['plugins'];
  if (typeof plugins !== 'object' || plugins === null) {
    const topKeys = Object.keys(dataObj);
    return {
      installed,
      unscannable: [
        `installed_plugins.json schema unexpected: top-level=${JSON.stringify(topKeys)}`,
      ],
    };
  }

  const pluginsObj = plugins as Record<string, unknown>;
  for (const [key, entries] of Object.entries(pluginsObj)) {
    let pluginName: string = key;
    let marketplace: string | null = null;
    const atIdx = key.indexOf('@');
    if (atIdx > 0) {
      pluginName = key.slice(0, atIdx);
      marketplace = key.slice(atIdx + 1);
    }

    let entriesList: unknown[];
    if (Array.isArray(entries)) {
      entriesList = entries;
    } else if (entries !== null && typeof entries === 'object') {
      entriesList = [entries];
    } else {
      continue;
    }

    for (const entryRaw of entriesList) {
      if (entryRaw === null || typeof entryRaw !== 'object') continue;
      const entry = entryRaw as Record<string, unknown>;
      const installPathRaw = entry['installPath'] ?? entry['install_path'];
      if (typeof installPathRaw !== 'string' || installPathRaw.length === 0) continue;

      // Expand ~ and tolerate relative paths by resolving against pluginsHome.
      let installPath = installPathRaw.startsWith('~/')
        ? join(homedir(), installPathRaw.slice(2))
        : installPathRaw;
      if (!installPath.startsWith('/')) {
        installPath = join(pluginsHome, installPath);
      }

      let isDir: boolean;
      try {
        const s = await stat(installPath);
        isDir = s.isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) {
        unscannable.push(`${key}: installPath not a dir: ${installPath}`);
        continue;
      }

      const pluginSkills = await scanOnePlugin(installPath);
      for (const found of pluginSkills) {
        found.plugin = pluginName;
        found.marketplace = marketplace;
        installed.push(found);
      }
    }
  }

  // Dedup by (name, kind).
  const seen = new Set<string>();
  const deduped: InstalledSkill[] = [];
  for (const s of installed) {
    const dedupKey = `${s.name}|${s.kind}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    deduped.push(s);
  }

  return { installed: deduped, unscannable: unscannable.length > 0 ? unscannable : null };
}
