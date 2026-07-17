/**
 * Ported from analysis/coder_profile/project.py:
 *   - find_project_root (lines 50-77)
 *   - list_top_level (lines 80-102)
 *   - read_readme (lines 105-119)
 *   - read_instruction_file (lines 122-138)
 *   - read_manifest + _parse_manifest_fields + _first_match (lines 141-198)
 *   - read_file_snippet (lines 290-321)
 *   - build_project_meta (lines 324-343)
 *
 * Pure filesystem probes — no agent dependency, no exceptions on missing data.
 * All agent-visible output is capped to keep the model's context budget bounded.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve as pathResolve } from 'node:path';

// ─── markers (project.py:30-36) ──────────────────────────────────────────
const GIT_DIR = '.git';
const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules'] as const;
const MANIFEST_FILES = [
  'package.json', 'pyproject.toml', 'setup.py', 'requirements.txt',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'go.mod', 'Cargo.toml',
  'Gemfile', 'composer.json', 'CMakeLists.txt', 'Makefile',
] as const;
const README_FILES = ['README.md', 'README.rst', 'README.txt', 'README'] as const;

// ─── truncation caps (project.py:42-47) ──────────────────────────────────
const README_CAP = 1200;
const CLAUDE_MD_CAP = 3000;
const MANIFEST_RAW_CAP = 1500;
const DIR_LIST_CAP = 40;
const FILE_SNIPPET_CAP = 2000;

// ─── find_project_root (project.py:50-77) ────────────────────────────────
//
// Walks up from cwd, returns the first directory with .git OR an instruction
// file OR a manifest file. Falls back to the resolved start dir if nothing
// matches. Stops at filesystem root.
export async function findProjectRoot(cwd: string | null): Promise<string | null> {
  if (cwd === null) return null;
  let start: string;
  try {
    start = pathResolve(cwd);
    if (!(await safeIsDir(start))) return null;
  } catch {
    return null;
  }

  const parents: string[] = [start];
  let cur = dirname(start);
  while (cur !== dirname(cur)) {
    parents.push(cur);
    cur = dirname(cur);
  }

  for (const p of parents) {
    try {
      if (existsSync(join(p, GIT_DIR))) return p;
      for (const marker of [...INSTRUCTION_FILES, ...MANIFEST_FILES]) {
        if (await safeIsFile(join(p, marker))) return p;
      }
    } catch {
      continue;
    }
  }
  return start;
}

async function safeIsDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}
async function safeIsFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

// ─── list_top_level (project.py:80-102) ──────────────────────────────────
//
// Sort: dirs first then files, alphabetical within each. Skip names starting
// with ".git". Cap at 40 entries.
export async function listTopLevel(root: string): Promise<{
  dirs: string[];
  files: string[];
  truncated: boolean;
}> {
  const out: { dirs: string[]; files: string[]; truncated: boolean } = {
    dirs: [], files: [], truncated: false,
  };
  let entries: string[];
  try {
    const e = await readdir(root, { withFileTypes: true });
    entries = e.map((x) => x.name);
  } catch {
    return out;
  }

  // Match Python: sort by (is_file, name.lower()). Directories first.
  const infos = await Promise.all(entries.map(async (name) => {
    let isFile = false;
    try {
      const s = await stat(join(root, name));
      isFile = s.isFile();
    } catch { /* ignore */ }
    return { name, isFile };
  }));
  infos.sort((a, b) => {
    if (a.isFile !== b.isFile) return a.isFile ? 1 : -1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  for (const { name, isFile } of infos) {
    if (name.startsWith('.git')) continue;
    if (out.dirs.length + out.files.length >= DIR_LIST_CAP) {
      out.truncated = true;
      break;
    }
    if (isFile) out.files.push(name);
    else out.dirs.push(name);
  }
  return out;
}

// ─── read_readme (project.py:105-119) ────────────────────────────────────
export async function readReadme(root: string): Promise<{
  path: string;
  size: number;
  preview: string;
  truncated: boolean;
} | null> {
  for (const name of README_FILES) {
    const p = join(root, name);
    if (!(await safeIsFile(p))) continue;
    try {
      const text = await readFileUtf8Replace(p);
      return {
        path: name,
        size: text.length,
        preview: text.slice(0, README_CAP),
        truncated: text.length > README_CAP,
      };
    } catch {
      continue;
    }
  }
  return null;
}

// ─── read_instruction_file (project.py:122-138) ──────────────────────────
export async function readInstructionFile(root: string): Promise<{
  path: string;
  size: number;
  preview: string;
  truncated: boolean;
} | null> {
  for (const name of INSTRUCTION_FILES) {
    const p = join(root, name);
    if (!(await safeIsFile(p))) continue;
    try {
      const text = await readFileUtf8Replace(p);
      const cap = (name === 'CLAUDE.md' || name === 'AGENTS.md') ? CLAUDE_MD_CAP : README_CAP;
      return {
        path: name,
        size: text.length,
        preview: text.slice(0, cap),
        truncated: text.length > cap,
      };
    } catch {
      continue;
    }
  }
  return null;
}

// ─── read_manifest (project.py:141-162) ──────────────────────────────────
export async function readManifest(root: string): Promise<{
  path: string;
  fields: Record<string, unknown>;
  raw_preview: string;
  truncated: boolean;
} | null> {
  for (const name of MANIFEST_FILES) {
    const p = join(root, name);
    if (!(await safeIsFile(p))) continue;
    try {
      const raw = await readFileUtf8Replace(p);
      return {
        path: name,
        fields: parseManifestFields(name, raw),
        raw_preview: raw.slice(0, MANIFEST_RAW_CAP),
        truncated: raw.length > MANIFEST_RAW_CAP,
      };
    } catch {
      continue;
    }
  }
  return null;
}

// ─── _parse_manifest_fields (project.py:165-198) ─────────────────────────
//
// Best-effort. JSON for package.json/composer.json; regex fallback for TOML
// (tomllib not available in Node — we always use the regex path, matching
// Python's fallback behavior). Dep keys capped at 25.
function parseManifestFields(name: string, raw: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  try {
    if (name === 'package.json' || name === 'composer.json') {
      const data = JSON.parse(raw) as Record<string, unknown>;
      fields['name'] = data['name'] ?? null;
      fields['description'] = data['description'] ?? null;
      const deps = data['dependencies'];
      fields['deps_keys'] =
        deps && typeof deps === 'object' && !Array.isArray(deps)
          ? Object.keys(deps as Record<string, unknown>).slice(0, 25)
          : [];
    } else if (name === 'pyproject.toml') {
      // No TOML parser in stdlib; use the regex fallback (matches Python's
      // except-path behavior when tomllib is missing).
      fields['name'] = firstMatch(/^name\s*=\s*"([^"]+)"/m, raw);
      fields['description'] = firstMatch(/^description\s*=\s*"([^"]+)"/m, raw);
    } else if (name === 'go.mod') {
      fields['module'] = firstMatch(/^module\s+(\S+)/m, raw);
    } else if (name === 'Cargo.toml') {
      fields['name'] = firstMatch(/^name\s*=\s*"([^"]+)"/m, raw);
    } else if (name === 'pom.xml') {
      fields['artifact_id'] = firstMatch(/<artifactId>([^<]+)<\/artifactId>/, raw);
      fields['name'] = firstMatch(/<name>([^<]+)<\/name>/, raw);
      fields['description'] = firstMatch(/<description>([^<]+)<\/description>/, raw);
    }
  } catch {
    /* swallow — match Python's except-Exception */
  }
  // Strip falsy values (Python: `{k: v for k, v in fields.items() if v}`).
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

function firstMatch(pattern: RegExp, text: string): string | null {
  const m = pattern.exec(text);
  return m && m[1] !== undefined ? m[1] : null;
}

// ─── read_file_snippet (project.py:290-321) ──────────────────────────────
//
// Path-jail: target must resolve to a path inside root. Binary detection via
// NUL byte in first 2048 bytes.
export async function readFileSnippet(
  root: string,
  relPath: string,
  maxChars: number = FILE_SNIPPET_CAP,
): Promise<Record<string, unknown>> {
  const target = pathResolve(join(root, relPath));
  const rootResolved = pathResolve(root);
  const rel = relative(rootResolved, target);
  // relative() returns a path starting with ".." on escape, OR an absolute
  // path on some platforms. Reject either.
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { error: 'path escapes project root' };
  }
  if (!(await safeIsFile(target))) {
    return { error: 'not a file', path: relPath };
  }

  let size: number;
  let chunk: Buffer;
  try {
    size = (await stat(target)).size;
    const fh = await import('node:fs/promises').then((m) => m.open(target, 'r'));
    try {
      const buf = Buffer.alloc(maxChars + 1);
      const { bytesRead } = await fh.read(buf, 0, maxChars + 1, 0);
      chunk = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch (e) {
    const err = e as Error;
    return { error: `${err.name}: ${err.message}` };
  }

  if (chunk.subarray(0, Math.min(2048, chunk.length)).includes(0)) {
    return { path: relPath, size, binary: true };
  }

  const text = chunk.toString('utf8');
  return {
    path: relPath,
    size,
    preview: text.slice(0, maxChars),
    truncated: text.length > maxChars,
  };
}

// ─── build_project_meta (project.py:324-343) ─────────────────────────────
export async function buildProjectMeta(root: string | null): Promise<Record<string, unknown>> {
  if (root === null) return { available: false, reason: 'no project root resolved' };
  if (!existsSync(root)) {
    return { available: false, reason: 'root no longer exists', root };
  }
  const resolved = pathResolve(root);
  return {
    available: true,
    root: resolved,
    is_git_repo: existsSync(join(resolved, GIT_DIR)),
    top_level: await listTopLevel(resolved),
    manifest: await readManifest(resolved),
    readme: await readReadme(resolved),
    instructions: await readInstructionFile(resolved),
  };
}

async function readFileUtf8Replace(p: string): Promise<string> {
  const buf = await readFile(p);
  // Match Python's `errors="replace"` (U+FFFD on bad byte).
  return buf.toString('utf8');
}
