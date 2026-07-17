/**
 * Ported from analysis/coder_profile/metrics.py:
 *   - regex constants (lines 37-61)
 *   - _MUTATION_TOOLS / _VERIFY_TOOLS (lines 56-57)
 *   - _CMD_TO_LANG / _KNOWN_LANGS (lines 63-79)
 *   - _lang_of, _is_question, _is_high_level, _topic_of, _langs_from_tool (lines 191-243)
 *
 * Regex transliteration notes:
 *   - Python `re.findall` returns all non-overlapping matches; we use the
 *     global flag in JS. Match counts must be identical.
 *   - Python `\b` at the boundary of a non-ASCII char behaves per Unicode;
 *     JS `\b` is ASCII-only. The CJK literals in _Q_WORDS / _CMD_WORDS do
 *     not sit next to `\b` so this is not an issue here.
 *   - Magic constants (0.4, 15) preserved verbatim.
 */

// ─── regex constants (metrics.py:37-61) ──────────────────────────────────
const CJK = /[\u4e00-\u9fff]/g;
const LATIN = /[A-Za-z]/g;
const PATH_OR_FILE = /[\w./-]+\.\w{1,5}\b|\b(?:src|lib|app|test)\/\w/;
const BACKTICK_OR_SYM = /`[^`]+`|\b[a-z_][a-z0-9_]*\([^)]*\)/;
const Q_WORDS = /(?:怎么|如何|为什么|为啥|什么是|区别|吗|？|\?)|\b(?:how|why|what|when|where|which|difference between)\b/i;
const CMD_WORDS = /(?:帮我|实现|添加|修改|修复|重构|写一个|写个|做个|新建|删除|配置)|\b(?:implement|add|create|fix|refactor|write|build|make|update|delete|set up)\b/i;
const TEST_CMD = /\b(?:test|pytest|jest|vitest|mvn\s|gradle|cargo\s|npm\s+(?:test|run)|pnpm\s+(?:test|run)|yarn\s+test|go\s+test|ruby\s|-m\s+unittest|check|lint|build)\b/i;
const LANG_CMD = /\b(python3|python|node|npm|pnpm|yarn|mvn|gradle|cargo|rustc|gcc|g\+\+|javac|ruby|php|dotnet|make|cmake|go)\b/;

// Exported for verification.ts and the project aggregator.
export const MUTATION_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Update']);
export const VERIFY_TOOLS = new Set(['Read', 'Grep', 'Glob']);
// Slash commands that are built-in Claude Code CLI subcommands, not user-defined
// skills. Used to filter /clear, /compact, etc. out of skill_usage aggregation.
// Matched case-insensitively against the command name with leading "/" stripped.
export const BUILTIN_CLI_COMMANDS: ReadonlySet<string> = new Set([
  'agents', 'bug', 'clear', 'compact', 'config', 'cost', 'doctor',
  'exit', 'fast', 'help', 'hooks', 'init', 'login', 'logout', 'mcp',
  'memory', 'model', 'output-style', 'permissions', 'quit', 'release-notes',
  'resume', 'status', 'upgrade', 'vim',
]);
export { TEST_CMD };

// metrics.py:63-70
const CMD_TO_LANG: Record<string, string> = {
  python3: 'python', python: 'python', node: 'javascript',
  npm: 'javascript', pnpm: 'javascript', yarn: 'javascript',
  mvn: 'java', gradle: 'java', javac: 'java',
  cargo: 'rust', rustc: 'rust', gcc: 'c', 'g++': 'cpp',
  go: 'go', ruby: 'ruby', php: 'php', dotnet: 'csharp',
  make: 'make', cmake: 'cmake',
};

// metrics.py:72-79
const KNOWN_LANGS: Record<string, string> = {
  '.py': 'python', '.js': 'javascript', '.jsx': 'javascript', '.ts': 'typescript',
  '.tsx': 'typescript', '.java': 'java', '.kt': 'kotlin', '.go': 'go',
  '.rs': 'rust', '.rb': 'ruby', '.php': 'php', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp', '.scala': 'scala',
  '.swift': 'swift', '.m': 'objc', '.sh': 'shell', '.sql': 'sql',
  '.html': 'html', '.css': 'css', '.vue': 'vue', '.svelte': 'svelte',
};

function countMatches(re: RegExp, text: string): number {
  // Reset lastIndex because the regex is global and reused.
  re.lastIndex = 0;
  const m = text.match(re);
  return m ? m.length : 0;
}

// ─── _lang_of (metrics.py:191-198) ───────────────────────────────────────
//
// zh > mixed > en. Mixed when CJK present and > 40% of Latin count.
// Magic constant: 0.4.
export function langOf(text: string | null | undefined): 'zh' | 'en' | 'mixed' {
  if (!text) return 'en';
  const cjk = countMatches(CJK, text);
  const lat = countMatches(LATIN, text);
  if (cjk && lat) {
    if (cjk > lat) return 'zh';
    if (cjk > lat * 0.4) return 'mixed';
    return 'en';
  }
  return cjk ? 'zh' : 'en';
}

// ─── _is_question (metrics.py:201) ───────────────────────────────────────
export function isQuestion(text: string | null | undefined): boolean {
  if (!text) return false;
  return Q_WORDS.test(text);
}

// ─── _is_high_level (metrics.py:205-210) ─────────────────────────────────
//
// True when prompt is "high-level" — i.e. NOT peppered with paths or code.
// Magic constant: 15-char minimum.
export function isHighLevel(text: string | null | undefined): boolean {
  const t = text ?? '';
  if (t.length < 15) return false;
  const hasSpecific = PATH_OR_FILE.test(t) || BACKTICK_OR_SYM.test(t);
  return !hasSpecific;
}

// ─── _is_command — uses _CMD_WORDS (metrics.py:46-50, used in prompt summary) ──
export function isCommand(text: string | null | undefined): boolean {
  if (!text) return false;
  return CMD_WORDS.test(text);
}

// ─── _topic_of (metrics.py:213-225) ──────────────────────────────────────
//
// Coarse keyword for error clustering. Three-stage match: regex with
// (error|exception|...) suffix, then literal substring list, then first
// 4+ char alphanumeric token, then "other".
export function topicOf(text: string | null | undefined): string {
  const t = (text ?? '').toLowerCase();
  const m1 = /([a-z_][a-z0-9_]{2,20}(?:error|exception|not found|undefined|failed))/.exec(t);
  if (m1 && m1[1]) return m1[1];
  const keywords = [
    'error', 'exception', 'failed', 'not found', 'undefined',
    'timeout', 'denied', 'refused', 'syntaxerror', 'importerror',
  ];
  for (const kw of keywords) {
    if (t.includes(kw)) return kw;
  }
  const m2 = /[a-z_][a-z0-9_]{3,}/.exec(t);
  return m2 && m2[0] ? m2[0] : 'other';
}

// ─── _langs_from_tool (metrics.py:228-243) ───────────────────────────────
export function langsFromTool(name: string, input: Record<string, unknown>): Set<string> {
  const langs = new Set<string>();
  if (VERIFY_TOOLS.has(name) || MUTATION_TOOLS.has(name) || name === 'Glob') {
    for (const key of ['file_path', 'path', 'pattern', 'glob', 'notebook_path']) {
      const v = input[key];
      if (typeof v === 'string') {
        const extRe = /\.([a-z0-9]{1,5})\b/gi;
        let m: RegExpExecArray | null;
        while ((m = extRe.exec(v)) !== null) {
          if (m[1]) {
            const lang = KNOWN_LANGS['.' + m[1].toLowerCase()];
            if (lang) langs.add(lang);
          }
        }
      }
    }
  }
  if (name === 'Bash') {
    const cmd = (typeof input['command'] === 'string' && input['command']) || '';
    LANG_CMD.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LANG_CMD.exec(cmd)) !== null) {
      if (m[1]) langs.add(CMD_TO_LANG[m[1]] ?? m[1]);
    }
  }
  return langs;
}
