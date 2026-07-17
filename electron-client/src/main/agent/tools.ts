/**
 * Ported from analysis/coder_profile/agent/tools.py:
 *   - TOOL_DEFINITIONS (lines 47-230) — JSON schema sent to the model
 *   - ToolContext (lines 238-262) — lazy-loading state holder
 *   - 11 tool methods (lines 323-519) + dispatch (lines 523-575)
 *   - Helper accessors _refs / _events_for / _session_stats_for /
 *     _project_stats_for / _global / _resolve_project_root (lines 264-319, 449-466)
 *
 * PRIVACY CONTRACT (do not violate):
 *   - load_project_stats returns ONLY counts/ratios via projectStatsToDict
 *   - peek_errors / peek_prompts return TRUNCATED samples (140/240/200 caps)
 *     and refuse entirely when no_samples gating is on
 *   - submit_* reject duplicate submissions
 *
 * Dispatch wraps every tool in try/catch and returns `{error: "Type: msg"}`
 * on any exception — agent loop must never crash on a tool failure.
 */

import type { ParsedEvent, SessionRef, TranscriptSource } from '../sources/base';
import { computeSessionStats, type SessionStats } from '../metrics/session';
import { computeProjectStats, type ProjectStats } from '../metrics/project';
import { computeGlobalStats, type GlobalStats } from '../metrics/global';
import {
  projectStatsToDict,
} from '../metrics/global';
import { Counter } from '../metrics/counter';
import { decodeClusterKey } from '../metrics/session';
import { findProjectRoot, buildProjectMeta, readFileSnippet } from '../project/root';
import { gitLogSummary } from '../project/git';
import { scanInstalledSkills, type ScanResult } from '../skills';
import { scanSkillCatalog, type SkillCatalogResult } from '../skill_catalog';
import { existsSync } from 'node:fs';

// ─── TOOL_DEFINITIONS (tools.py:47-230) ──────────────────────────────────
//
// Verbatim JSON-shape mirror of the Python constant. The model sees this in
// the messages.create() `tools` parameter. Order matters — the rubric calls
// out "按典型使用顺序".
export const TOOL_DEFINITIONS = [
  {
    name: 'list_sources',
    description: '列出检测到的数据源 (claude_code / codex 等) 及各自的会话数。先调用它了解全局。',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_projects',
    description: '列出项目清单(可选按数据源过滤),含每个项目的会话数与时间范围。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: '可选:只列出来自该源的项目' },
      },
      required: [],
    },
  },
  {
    name: 'load_project_stats',
    description:
      '返回某个 (源, 项目) 的完整统计 JSON:工具分布、错误率、熟练度信号' +
      '(验证得分、提问/指令比、错误聚类、技术栈、prompt 抽象层级等)。' +
      '对每个项目都必须先调一次它再下判断。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['source', 'project'],
    },
  },
  {
    name: 'peek_errors',
    description:
      '按主题抽样反复出现的失败 tool_result(类别 + 计数 + 单条截断样本),' +
      '用于定位用户的薄弱知识点。若样本门控已关闭会返回提示。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
        n: { type: 'integer', default: 6, description: '返回条数上限' },
      },
      required: ['source', 'project'],
    },
  },
  {
    name: 'peek_prompts',
    description:
      '抽几条截断/脱敏的 prompt 样本,用于判断 prompt 风格与抽象层级。' +
      '若样本门控已关闭会返回提示。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
        n: { type: 'integer', default: 6 },
        max_len: { type: 'integer', default: 200, description: '每条 prompt 截断长度' },
      },
      required: ['source', 'project'],
    },
  },
  {
    name: 'list_sessions',
    description: '下钻某项目的会话清单(可选)。通常 load_project_stats 已够用。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['source', 'project'],
    },
  },
  {
    name: 'submit_narrative',
    description:
      '对一个项目提交你的结构化判断。每个项目都必须调用一次,且只调用一次。' +
      '提交后该项目的分析完成。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
        tier: { type: 'string', enum: ['初学', '进阶', '资深'] },
        tier_evidence: { type: 'string', description: '一句话,列出支撑评级的关键数字' },
        persona: { type: 'array', items: { type: 'string' } },
        strengths: { type: 'array', items: { type: 'string' } },
        weaknesses: { type: 'array', items: { type: 'string' } },
        usage_tips: { type: 'array', items: { type: 'string' } },
        growth_advice: { type: 'array', items: { type: 'string' } },
      },
      required: ['source', 'project', 'tier', 'tier_evidence'],
    },
  },
  {
    name: 'submit_aggregate',
    description: '所有项目分析完成后,提交一次全局聚合判断,然后停止(不再调用任何工具)。',
    input_schema: {
      type: 'object',
      properties: {
        growth_advice: {
          type: 'array',
          items: { type: 'string' },
          description: '跨项目的共性建议(2-5 条)',
        },
        cross_project_patterns: {
          type: 'array',
          items: { type: 'string' },
          description: '跨项目观察到的共性模式(好/坏均可)',
        },
      },
      required: ['growth_advice'],
    },
  },
  {
    name: 'peek_project_meta',
    description:
      '拉取项目元数据:顶层目录结构、manifest(package.json/pyproject.toml/pom.xml 等)、' +
      'README 预览、CLAUDE.md/AGENTS.md 项目指令预览。' +
      '**每个项目都建议先调一次它**,把项目主题和技术栈真伪核对清楚,' +
      '避免只凭 transcript 瞎猜。门控由 --no-project-context 控制。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['source', 'project'],
    },
  },
  {
    name: 'peek_git_activity',
    description:
      '拉取项目的 git 提交记录摘要:最近若干条 commit message、提交时间分布、' +
      '贡献者、是否带「Co-Authored-By: Claude / Generated with Claude」痕迹。' +
      '项目无 .git 或 --no-project-context 时返回提示。' +
      '用于判断工程习惯(提交频率/message 质量)和 agent 依赖度。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
        since: {
          type: 'string',
          description: '可选:只看某个时间点后的提交(ISO 日期或相对 e.g. 30d)',
        },
      },
      required: ['source', 'project'],
    },
  },
  {
    name: 'peek_file',
    description:
      '读取项目内任意文件的截断内容(默认 2000 字符),用于按需核对具体源码/配置/测试。' +
      '路径越权(跳出项目根)会被拒。**由你自己判断哪些文件值得读**——' +
      '典型用法:看完 transcript 知道用户反复改 foo.py,先 peek_file 确认现状;' +
      '或看 README 提到某模块,peek 验证其实现风格。门控由 --no-project-context 控制。',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        project: { type: 'string' },
        path: {
          type: 'string',
          description: "相对项目根的路径,e.g. 'src/foo.py' 或 'tests/test_bar.py'",
        },
        max_chars: { type: 'integer', default: 2000 },
      },
      required: ['source', 'project', 'path'],
    },
  },
  {
    name: 'peek_installed_skills',
    description:
      '扫描本机已安装的 Claude Code skills/plugins(来自 ~/.claude/plugins/),' +
      '与 proficiency.skills_used 做差集,识别「装了但没用」的 skill。' +
      '给 skill 使用建议时调一次即可。门控由 --no-project-context 控制。' +
      'Codex 源没有 skill 概念,调用后可能返回空。',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'peek_skill_catalog',
    description:
      '拉取 Anthropic 官方 marketplace(当前 256 个 Claude Code plugin)并按 GitHub star 排序,' +
      '用于「该装但没装」的 skill 推荐。catalog 是全局数据,不随项目变化——' +
      '整个 agent run 调一次即可,后续项目复用结果。' +
      '默认 top_n=12;按 category 缩小范围时 top_n=6 即可。' +
      '需 GITHUB_TOKEN 环境变量以避免 60 req/h 限流;缺失时降级 cap 到前 60 个 + unauthed=true。',
    input_schema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description:
            '可选:按 manifest 的 category 字段过滤。14 个枚举值之一:' +
            'development / productivity / database / monitoring / security / ' +
            'deployment / design / learning / testing / automation / migration / ' +
            'location / math。',
        },
        top_n: { type: 'integer', default: 12 },
        min_stars: {
          type: 'integer',
          default: 0,
          description: '过滤低 star;stars_unknown(拉取失败的)条目永远保留。',
        },
      },
      required: [],
    },
  },
] as const;

export type ToolName = (typeof TOOL_DEFINITIONS)[number]['name'];

// ─── ToolContext (tools.py:238-262) ──────────────────────────────────────
export interface ToolContextOptions {
  noSamples?: boolean;
  fullContext?: boolean;
  projectContext?: boolean;
}

export class ToolContext {
  readonly refsBySource: Map<string, SessionRef[]>;
  readonly sourcesRegistry: Map<string, TranscriptSource>;
  readonly noSamples: boolean;
  readonly fullContext: boolean;
  readonly projectContext: boolean;

  // Lazy caches keyed by `${source}|${project}`.
  private readonly sessionEvents = new Map<string, ParsedEvent[][]>();
  private readonly sessionStats = new Map<string, SessionStats[]>();
  private readonly projectStats = new Map<string, ProjectStats>();
  private readonly projectRootCache = new Map<string, string | null>();
  private globalStatsCache: GlobalStats | null = null;
  private installedSkillsCache: ScanResult | null = null;

  readonly narratives = new Map<string, Record<string, unknown>>();
  public aggregateNarrative: Record<string, unknown> | null = null;
  readonly toolCallLog: string[] = [];

  constructor(
    refsBySource: Map<string, SessionRef[]>,
    sourcesRegistry: Map<string, TranscriptSource>,
    opts: ToolContextOptions = {},
  ) {
    this.refsBySource = refsBySource;
    this.sourcesRegistry = sourcesRegistry;
    this.noSamples = opts.noSamples ?? false;
    this.fullContext = opts.fullContext ?? false;
    this.projectContext = opts.projectContext ?? true;
  }

  // ─── accessors (tools.py:264-319) ─────────────────────────────────────

  /** All refs in `source` whose .project matches. */
  private refsFor(source: string, project: string): SessionRef[] {
    const all = this.refsBySource.get(source) ?? [];
    return all.filter((r) => r.project === project);
  }

  private async eventsFor(source: string, project: string): Promise<ParsedEvent[][]> {
    const key = `${source}|${project}`;
    const cached = this.sessionEvents.get(key);
    if (cached) return cached;
    const adapter = this.sourcesRegistry.get(source);
    if (!adapter) throw new Error(`unknown source: ${source}`);
    const refs = this.refsFor(source, project);
    const perSession: ParsedEvent[][] = [];
    for (const ref of refs) {
      const evs: ParsedEvent[] = [];
      for await (const e of adapter.loadSession(ref)) evs.push(e);
      // Python sorts each session by e.ts before computing stats.
      evs.sort(tsCompare);
      perSession.push(evs);
    }
    this.sessionEvents.set(key, perSession);
    return perSession;
  }

  private async sessionStatsFor(source: string, project: string): Promise<SessionStats[]> {
    const key = `${source}|${project}`;
    const cached = this.sessionStats.get(key);
    if (cached) return cached;
    const sessions = await this.eventsFor(source, project);
    const stats = sessions.map((evs) => computeSessionStats(evs));
    this.sessionStats.set(key, stats);
    return stats;
  }

  public async projectStatsFor(source: string, project: string): Promise<ProjectStats> {
    const key = `${source}|${project}`;
    const cached = this.projectStats.get(key);
    if (cached) return cached;
    const sessions = await this.sessionStatsFor(source, project);
    if (sessions.length === 0) {
      throw new Error(`no sessions for ${source}/${project}`);
    }
    const stats = computeProjectStats(sessions);
    this.projectStats.set(key, stats);
    return stats;
  }

  public async globalStats(): Promise<GlobalStats> {
    if (this.globalStatsCache) return this.globalStatsCache;
    const projects: ProjectStats[] = [];
    for (const [source, refs] of this.refsBySource) {
      const projectsInSource = new Set(refs.map((r) => r.project));
      for (const project of projectsInSource) {
        try {
          projects.push(await this.projectStatsFor(source, project));
        } catch {
          /* skip empty / unknown */
        }
      }
    }
    this.globalStatsCache = computeGlobalStats(projects);
    return this.globalStatsCache;
  }

  /** Resolve the on-disk project root from the first session's cwd. */
  private async resolveProjectRoot(source: string, project: string): Promise<string | null> {
    const key = `${source}|${project}`;
    const cached = this.projectRootCache.get(key);
    if (cached !== undefined) return cached;
    const refs = this.refsFor(source, project);
    const firstCwd = refs.length > 0 ? refs[0]!.cwd : null;
    const root = firstCwd ? await findProjectRoot(firstCwd) : null;
    this.projectRootCache.set(key, root);
    return root;
  }

  // ─── tool implementations (tools.py:323-519) ──────────────────────────

  async listSources(): Promise<Record<string, unknown>> {
    const sources = Array.from(this.refsBySource.entries()).map(([s, refs]) => {
      const projects = new Set(refs.map((r) => r.project));
      return { source: s, sessions: refs.length, projects: projects.size };
    });
    this.toolCallLog.push('list_sources');
    return { sources };
  }

  async listProjects(source: string | null): Promise<Record<string, unknown>> {
    const rows: Record<string, unknown>[] = [];
    const sources = source ? [source] : Array.from(this.refsBySource.keys());
    for (const s of sources) {
      const refs = this.refsBySource.get(s) ?? [];
      const byProject = new Map<string, SessionRef[]>();
      for (const r of refs) {
        const list = byProject.get(r.project) ?? [];
        list.push(r);
        byProject.set(r.project, list);
      }
      const sortedProjects = Array.from(byProject.keys()).sort();
      for (const proj of sortedProjects) {
        const refsForProj = byProject.get(proj)!;
        const firstTsValues = refsForProj.map((r) => r.first_ts).filter(isNotNull);
        const lastTsValues = refsForProj.map((r) => r.last_ts).filter(isNotNull);
        const tsFirst = firstTsValues.length ? minDate(firstTsValues) : null;
        const tsLast = lastTsValues.length ? maxDate(lastTsValues) : null;
        rows.push({
          source: s,
          project: proj,
          sessions: refsForProj.length,
          first_ts: tsFirst ? tsFirst.toISOString() : null,
          last_ts: tsLast ? tsLast.toISOString() : null,
        });
      }
    }
    this.toolCallLog.push(`list_projects(source=${source})`);
    return { projects: rows };
  }

  async loadProjectStats(source: string, project: string): Promise<Record<string, unknown>> {
    try {
      const stats = await this.projectStatsFor(source, project);
      this.toolCallLog.push(`load_project_stats(${source},${project})`);
      return projectStatsToDict(stats) as Record<string, unknown>;
    } catch (e) {
      const err = e as Error;
      this.toolCallLog.push(`load_project_stats(${source},${project}) -> error`);
      return { error: err.message };
    }
  }

  async peekErrors(source: string, project: string, n = 6): Promise<Record<string, unknown>> {
    this.toolCallLog.push(`peek_errors(${source},${project},n=${n})`);
    if (this.noSamples) {
      return {
        disabled: '样本门控已关闭(--no-samples)。统计里的 top_error_clusters 仍可用。',
      };
    }
    let sessions: SessionStats[];
    try {
      sessions = await this.sessionStatsFor(source, project);
    } catch (e) {
      return { error: (e as Error).message };
    }
    const counts = new Counter();
    const samples: Record<string, string> = {};
    for (const s of sessions) {
      counts.add(s.error_clusters);
      for (const [k, v] of Object.entries(s.error_samples)) {
        if (!(k in samples)) samples[k] = v;
      }
    }
    const cap = this.fullContext ? 240 : 140;
    const rows = counts.most_common(n).map(([key, count]) => {
      const { tool, topic } = decodeClusterKey(key);
      return { tool, topic, count, sample: (samples[key] ?? '').slice(0, cap) };
    });
    return { clusters: rows };
  }

  async peekPrompts(
    source: string,
    project: string,
    n = 6,
    maxLen = 200,
  ): Promise<Record<string, unknown>> {
    this.toolCallLog.push(`peek_prompts(${source},${project},n=${n})`);
    if (this.noSamples) {
      return { disabled: '样本门控已关闭(--no-samples)。' };
    }
    let sessions: SessionStats[];
    try {
      sessions = await this.sessionStatsFor(source, project);
    } catch (e) {
      return { error: (e as Error).message };
    }
    const samples: Record<string, unknown>[] = [];
    const cap = this.fullContext ? maxLen : Math.min(maxLen, 200);
    // Round-robin across sessions: take turns popping the head of each queue.
    const queues = sessions.filter((s) => s.prompts.length > 0).map((s) => [...s.prompts]);
    let iter = 0;
    while (queues.length > 0 && samples.length < n) {
      for (const q of [...queues]) {
        if (q.length === 0) {
          queues.splice(queues.indexOf(q), 1);
          continue;
        }
        const p = q.shift()!;
        samples.push({
          lang: p.lang,
          is_question: p.is_question,
          is_command: p.is_command,
          is_high_level: p.is_high_level,
          length: p.length,
          text: (p.sample ?? '').slice(0, cap),
        });
        if (samples.length >= n) break;
      }
      iter += 1;
      if (iter > 1000) break;
    }
    return { prompts: samples };
  }

  async listSessions(source: string, project: string): Promise<Record<string, unknown>> {
    this.toolCallLog.push(`list_sessions(${source},${project})`);
    const refs = this.refsFor(source, project);
    return {
      sessions: refs.map((r) => ({
        session_id: r.session_id,
        first_ts: r.first_ts ? r.first_ts.toISOString() : null,
        last_ts: r.last_ts ? r.last_ts.toISOString() : null,
        size_bytes: r.size_bytes,
        cwd: r.cwd,
      })),
    };
  }

  async submitNarrative(
    source: string,
    project: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const key = `${source}|${project}`;
    if (this.narratives.has(key)) {
      return { error: `${source}/${project} 已提交过 narrative,不可重复提交。` };
    }
    const narrative = {
      tier: (payload['tier'] as string) ?? '进阶',
      tier_evidence: (payload['tier_evidence'] as string) ?? '',
      persona: ((payload['persona'] as string[]) ?? []) || [],
      strengths: ((payload['strengths'] as string[]) ?? []) || [],
      weaknesses: ((payload['weaknesses'] as string[]) ?? []) || [],
      usage_tips: ((payload['usage_tips'] as string[]) ?? []) || [],
      growth_advice: ((payload['growth_advice'] as string[]) ?? []) || [],
    };
    this.narratives.set(key, narrative);
    this.toolCallLog.push(`submit_narrative(${source},${project})`);
    return { ok: true, received_fields: Object.keys(narrative) };
  }

  async submitAggregate(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.aggregateNarrative !== null) {
      return { error: 'aggregate 已提交,不可重复提交。' };
    }
    this.aggregateNarrative = {
      growth_advice: ((payload['growth_advice'] as string[]) ?? []) || [],
      cross_project_patterns: ((payload['cross_project_patterns'] as string[]) ?? []) || [],
    };
    this.toolCallLog.push('submit_aggregate');
    return { ok: true };
  }

  async peekProjectMeta(source: string, project: string): Promise<Record<string, unknown>> {
    this.toolCallLog.push(`peek_project_meta(${source},${project})`);
    if (!this.projectContext) {
      return { disabled: '项目上下文门控已关闭(--no-project-context)。' };
    }
    const root = await this.resolveProjectRoot(source, project);
    return buildProjectMeta(root);
  }

  async peekGitActivity(
    source: string,
    project: string,
    since: string | null = null,
  ): Promise<Record<string, unknown>> {
    this.toolCallLog.push(`peek_git_activity(${source},${project},since=${since})`);
    if (!this.projectContext) {
      return { disabled: '项目上下文门控已关闭(--no-project-context)。' };
    }
    const root = await this.resolveProjectRoot(source, project);
    if (root === null) {
      return { available: false, reason: '项目无 .git 或项目根未解析' };
    }
    const result = await gitLogSummary(root, since);
    if (result === null) return { available: false, reason: 'git 调用失败' };
    return result as unknown as Record<string, unknown>;
  }

  async peekFile(
    source: string,
    project: string,
    path: string,
    maxChars = 2000,
  ): Promise<Record<string, unknown>> {
    this.toolCallLog.push(`peek_file(${source},${project},${path})`);
    if (!this.projectContext) {
      return { disabled: '项目上下文门控已关闭(--no-project-context)。' };
    }
    const root = await this.resolveProjectRoot(source, project);
    if (root === null || !existsSync(root)) {
      return { error: '项目根未解析或已不存在' };
    }
    return readFileSnippet(root, path, maxChars);
  }

  async peekInstalledSkills(): Promise<Record<string, unknown>> {
    this.toolCallLog.push('peek_installed_skills');
    if (!this.projectContext) {
      return { disabled: '项目上下文门控已关闭(--no-project-context)。' };
    }
    if (this.installedSkillsCache === null) {
      this.installedSkillsCache = await scanInstalledSkills();
    }
    return this.installedSkillsCache as unknown as Record<string, unknown>;
  }

  async peekSkillCatalog(opts?: {
    category?: string | null;
    topN?: number;
    minStars?: number;
  }): Promise<Record<string, unknown>> {
    const category = opts?.category ?? null;
    const topN = opts?.topN ?? 12;
    const minStars = opts?.minStars ?? 0;
    this.toolCallLog.push(
      `peek_skill_catalog(category=${category},top_n=${topN},min_stars=${minStars})`,
    );
    // No projectContext gating — catalog is global remote data, not user FS.
    // No ToolContext-level cache: marketplace+stars view is shared across calls
    // but filter/sort args vary per call; skill_catalog.ts handles disk caching.
    const result: SkillCatalogResult = await scanSkillCatalog({ category, topN, minStars });
    return result as unknown as Record<string, unknown>;
  }

  // ─── dispatch (tools.py:523-575) ──────────────────────────────────────
  //
  // Single entry point. Wraps every tool in try/catch — agent loop never
  // crashes on tool failure.
  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      switch (name) {
        case 'list_sources':
          return await this.listSources();
        case 'list_projects':
          return await this.listProjects((args['source'] as string) ?? null);
        case 'load_project_stats':
          return await this.loadProjectStats(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
          );
        case 'peek_errors':
          return await this.peekErrors(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
            intOrDefault(args, 'n', 6),
          );
        case 'peek_prompts':
          return await this.peekPrompts(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
            intOrDefault(args, 'n', 6),
            intOrDefault(args, 'max_len', 200),
          );
        case 'list_sessions':
          return await this.listSessions(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
          );
        case 'submit_narrative':
          return await this.submitNarrative(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
            args,
          );
        case 'submit_aggregate':
          return await this.submitAggregate(args);
        case 'peek_project_meta':
          return await this.peekProjectMeta(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
          );
        case 'peek_git_activity':
          return await this.peekGitActivity(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
            (args['since'] as string) ?? null,
          );
        case 'peek_file':
          return await this.peekFile(
            requiredString(args, 'source'),
            requiredString(args, 'project'),
            requiredString(args, 'path'),
            intOrDefault(args, 'max_chars', 2000),
          );
        case 'peek_installed_skills':
          return await this.peekInstalledSkills();
        case 'peek_skill_catalog':
          return await this.peekSkillCatalog({
            category: typeof args['category'] === 'string' ? args['category'] : null,
            topN: intOrDefault(args, 'top_n', 12),
            minStars: intOrDefault(args, 'min_stars', 0),
          });
        default:
          return { error: `unknown tool: ${name}` };
      }
    } catch (e) {
      const err = e as Error;
      return { error: `${err.name}: ${err.message}` };
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────

function tsCompare(a: ParsedEvent, b: ParsedEvent): number {
  // Python sorts by e.ts (datetime, possibly None). None compares arbitrarily
  // — we preserve the input order for null timestamps (stable behavior).
  if (a.ts === null && b.ts === null) return 0;
  if (a.ts === null) return 1;
  if (b.ts === null) return -1;
  return a.ts.getTime() - b.ts.getTime();
}

function isNotNull<T>(v: T | null): v is T {
  return v !== null;
}

function minDate(dates: Date[]): Date {
  return dates.reduce((a, b) => (a.getTime() <= b.getTime() ? a : b));
}
function maxDate(dates: Date[]): Date {
  return dates.reduce((a, b) => (a.getTime() >= b.getTime() ? a : b));
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || v.length === 0) {
    throw new Error(`missing required argument: ${key}`);
  }
  return v;
}

function intOrDefault(args: Record<string, unknown>, key: string, def: number): number {
  const v = args[key];
  if (v === undefined || v === null) return def;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : def;
}
