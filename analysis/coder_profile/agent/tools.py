"""Tool layer between the analysis agent and the deterministic metrics.

The agent invokes these tools via the Anthropic SDK tool-use protocol; each
method on :class:`ToolContext` returns a JSON-serializable payload that becomes
the ``tool_result`` content for the next turn.

Privacy contract
----------------
``load_project_stats`` returns only counts / ratios / distributions — no raw
prompts, no full tool inputs, no full error stacks. ``peek_errors`` and
``peek_prompts`` are the *only* tools that expose (heavily truncated) text, and
they refuse when ``no_samples`` is set. ``full_context`` raises the truncation
cap but still never exposes raw tool-input values (those are local-only).
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from ..metrics import (
    GlobalStats,
    ProjectStats,
    SessionStats,
    compute_global_stats,
    compute_project_stats,
    compute_session_stats,
    global_stats_to_dict,
    project_stats_to_dict,
)
from ..project import (
    build_project_meta,
    find_project_root,
    git_log_summary,
    read_file_snippet,
)
from ..sources.base import Event, SessionRef, USER_PROMPT


# --------------------------------------------------------------------------- #
# Tool schemas (Anthropic SDK format)
# --------------------------------------------------------------------------- #

TOOL_DEFINITIONS: list[dict] = [
    {
        "name": "list_sources",
        "description": "列出检测到的数据源 (claude_code / codex 等) 及各自的会话数。先调用它了解全局。",
        "input_schema": {"type": "object", "properties": {}, "required": []},
    },
    {
        "name": "list_projects",
        "description": "列出项目清单(可选按数据源过滤),含每个项目的会话数与时间范围。",
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string", "description": "可选:只列出来自该源的项目"},
            },
            "required": [],
        },
    },
    {
        "name": "load_project_stats",
        "description": (
            "返回某个 (源, 项目) 的完整统计 JSON:工具分布、错误率、熟练度信号"
            "(验证得分、提问/指令比、错误聚类、技术栈、prompt 抽象层级等)。"
            "对每个项目都必须先调一次它再下判断。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
            },
            "required": ["source", "project"],
        },
    },
    {
        "name": "peek_errors",
        "description": (
            "按主题抽样反复出现的失败 tool_result(类别 + 计数 + 单条截断样本),"
            "用于定位用户的薄弱知识点。若样本门控已关闭会返回提示。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
                "n": {"type": "integer", "default": 6, "description": "返回条数上限"},
            },
            "required": ["source", "project"],
        },
    },
    {
        "name": "peek_prompts",
        "description": (
            "抽几条截断/脱敏的 prompt 样本,用于判断 prompt 风格与抽象层级。"
            "若样本门控已关闭会返回提示。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
                "n": {"type": "integer", "default": 6},
                "max_len": {"type": "integer", "default": 200, "description": "每条 prompt 截断长度"},
            },
            "required": ["source", "project"],
        },
    },
    {
        "name": "list_sessions",
        "description": "下钻某项目的会话清单(可选)。通常 load_project_stats 已够用。",
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
            },
            "required": ["source", "project"],
        },
    },
    {
        "name": "submit_narrative",
        "description": (
            "对一个项目提交你的结构化判断。每个项目都必须调用一次,且只调用一次。"
            "提交后该项目的分析完成。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
                "tier": {"type": "string", "enum": ["初学", "进阶", "资深"]},
                "tier_evidence": {"type": "string", "description": "一句话,列出支撑评级的关键数字"},
                "persona": {"type": "array", "items": {"type": "string"}},
                "strengths": {"type": "array", "items": {"type": "string"}},
                "weaknesses": {"type": "array", "items": {"type": "string"}},
                "usage_tips": {"type": "array", "items": {"type": "string"}},
                "growth_advice": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["source", "project", "tier", "tier_evidence"],
        },
    },
    {
        "name": "submit_aggregate",
        "description": (
            "所有项目分析完成后,提交一次全局聚合判断,然后停止(不再调用任何工具)。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "growth_advice": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "跨项目的共性建议(2-5 条)",
                },
                "cross_project_patterns": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "跨项目观察到的共性模式(好/坏均可)",
                },
            },
            "required": ["growth_advice"],
        },
    },
    {
        "name": "peek_project_meta",
        "description": (
            "拉取项目元数据:顶层目录结构、manifest(package.json/pyproject.toml/pom.xml 等)、"
            "README 预览、CLAUDE.md/AGENTS.md 项目指令预览。"
            "**每个项目都建议先调一次它**,把项目主题和技术栈真伪核对清楚,"
            "避免只凭 transcript 瞎猜。门控由 --no-project-context 控制。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
            },
            "required": ["source", "project"],
        },
    },
    {
        "name": "peek_git_activity",
        "description": (
            "拉取项目的 git 提交记录摘要:最近若干条 commit message、提交时间分布、"
            "贡献者、是否带「Co-Authored-By: Claude / Generated with Claude」痕迹。"
            "项目无 .git 或 --no-project-context 时返回提示。"
            "用于判断工程习惯(提交频率/message 质量)和 agent 依赖度。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
                "since": {
                    "type": "string",
                    "description": "可选:只看某个时间点后的提交(ISO 日期或相对 e.g. 30d)",
                },
            },
            "required": ["source", "project"],
        },
    },
    {
        "name": "peek_file",
        "description": (
            "读取项目内任意文件的截断内容(默认 2000 字符),用于按需核对具体源码/配置/测试。"
            "路径越权(跳出项目根)会被拒。**由你自己判断哪些文件值得读**——"
            "典型用法:看完 transcript 知道用户反复改 foo.py,先 peek_file 确认现状;"
            "或看 README 提到某模块,peek 验证其实现风格。"
            "门控由 --no-project-context 控制。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "source": {"type": "string"},
                "project": {"type": "string"},
                "path": {
                    "type": "string",
                    "description": "相对项目根的路径,e.g. 'src/foo.py' 或 'tests/test_bar.py'",
                },
                "max_chars": {"type": "integer", "default": 2000},
            },
            "required": ["source", "project", "path"],
        },
    },
    {
        "name": "peek_installed_skills",
        "description": (
            "扫描本机已安装的 Claude Code skills/plugins(来自 ~/.claude/plugins/),"
            "与 proficiency.skills_used 做差集,识别「装了但没用」的 skill。"
            "给 skill 使用建议时调一次即可。门控由 --no-project-context 控制。"
            "Codex 源没有 skill 概念,调用后可能返回空。"
        ),
        "input_schema": {"type": "object", "properties": {}, "required": []},
    },
    {
        "name": "peek_skill_catalog",
        "description": (
            "拉取 Anthropic 官方 marketplace(当前 256 个 Claude Code plugin)并按 GitHub star 排序,"
            "用于「该装但没装」的 skill 推荐。catalog 是全局数据,不随项目变化——"
            "整个 agent run 调一次即可,后续项目复用结果。"
            "默认 top_n=12;按 category 缩小范围时 top_n=6 即可。"
            "需 GITHUB_TOKEN 环境变量以避免 60 req/h 限流;缺失时降级 cap 到前 60 个 + unauthed=true。"
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "category": {
                    "type": "string",
                    "description": (
                        "可选:按 manifest 的 category 字段过滤。14 个枚举值之一:"
                        "development / productivity / database / monitoring / security / "
                        "deployment / design / learning / testing / automation / migration / "
                        "location / math。"
                    ),
                },
                "top_n": {"type": "integer", "default": 12},
                "min_stars": {
                    "type": "integer",
                    "default": 0,
                    "description": "过滤低 star;stars_unknown(拉取失败的)条目永远保留。",
                },
            },
            "required": [],
        },
    },
]


# --------------------------------------------------------------------------- #
# Context + dispatch
# --------------------------------------------------------------------------- #


@dataclass
class ToolContext:
    """Holds everything the tools need to answer agent queries.

    The runner pre-loads session events once (lazily per project on first
    access) so repeated ``load_project_stats`` / ``peek_*`` calls don't reparse
    JSONL.
    """

    refs_by_source: dict[str, list[SessionRef]]
    sources_registry: dict[str, Any]                  # source_id -> TranscriptSource
    no_samples: bool = False
    full_context: bool = False
    project_context: bool = True                      # peek_project_meta / peek_git_activity / peek_file
    # Populated lazily.
    _session_events: dict[tuple[str, str], list[Event]] = field(default_factory=dict)
    _session_stats: dict[tuple[str, str], list[SessionStats]] = field(default_factory=dict)
    _project_stats: dict[tuple[str, str], ProjectStats] = field(default_factory=dict)
    _project_root_cache: dict[tuple[str, str], Optional[Path]] = field(default_factory=dict)
    _global_stats: Optional[GlobalStats] = None
    _installed_skills_cache: Optional[dict] = None
    _skill_catalog_cache: Optional[dict] = None
    # Outputs the runner picks up after the loop ends.
    narratives: dict[tuple[str, str], dict] = field(default_factory=dict)
    aggregate_narrative: Optional[dict] = None
    # Diagnostics.
    tool_call_log: list[str] = field(default_factory=list)

    # ----- helpers -------------------------------------------------------- #

    def _refs(self, source: str, project: str) -> list[SessionRef]:
        return [
            r for r in self.refs_by_source.get(source, [])
            if r.project == project
        ]

    def _events_for(self, source: str, project: str) -> list[Event]:
        key = (source, project)
        if key not in self._session_events:
            adapter = self.sources_registry.get(source)
            refs = self._refs(source, project)
            events: list[Event] = []
            if adapter is None:
                raise RuntimeError(f"unknown source: {source}")
            for ref in refs:
                events.extend(adapter.load_session(ref))
            events.sort(key=lambda e: e.ts)
            self._session_events[key] = events
        return self._session_events[key]

    def _session_stats_for(self, source: str, project: str) -> list[SessionStats]:
        key = (source, project)
        if key not in self._session_stats:
            adapter = self.sources_registry.get(source)
            refs = self._refs(source, project)
            if adapter is None:
                raise RuntimeError(f"unknown source: {source}")
            # Need per-session events for compute_session_stats.
            per_session: list[list[Event]] = []
            for ref in refs:
                evs = list(adapter.load_session(ref))
                evs.sort(key=lambda e: e.ts)
                per_session.append(evs)
            self._session_stats[key] = [compute_session_stats(evs) for evs in per_session]
        return self._session_stats[key]

    def _project_stats_for(self, source: str, project: str) -> ProjectStats:
        key = (source, project)
        if key not in self._project_stats:
            sessions = self._session_stats_for(source, project)
            if not sessions:
                raise ValueError(f"no sessions for {source}/{project}")
            self._project_stats[key] = compute_project_stats(sessions)
        return self._project_stats[key]

    def _global(self) -> GlobalStats:
        if self._global_stats is None:
            projects = [
                self._project_stats_for(s, p)
                for s in self.refs_by_source
                for p in sorted({r.project for r in self.refs_by_source[s]})
            ]
            self._global_stats = compute_global_stats(projects)
        return self._global_stats

    # ----- tool implementations ------------------------------------------ #

    def list_sources(self) -> dict:
        out = {
            "sources": [
                {
                    "source": s,
                    "sessions": len(refs),
                    "projects": len({r.project for r in refs}),
                }
                for s, refs in self.refs_by_source.items()
            ],
        }
        self.tool_call_log.append("list_sources")
        return out

    def list_projects(self, source: Optional[str] = None) -> dict:
        rows: list[dict] = []
        sources = [source] if source else list(self.refs_by_source.keys())
        for s in sources:
            refs = self.refs_by_source.get(s, [])
            by_proj: dict[str, list[SessionRef]] = {}
            for r in refs:
                by_proj.setdefault(r.project, []).append(r)
            for proj, prrefs in sorted(by_proj.items()):
                ts_first = min((r.first_ts for r in prrefs if r.first_ts), default=None)
                ts_last = max((r.last_ts for r in prrefs if r.last_ts), default=None)
                rows.append({
                    "source": s,
                    "project": proj,
                    "sessions": len(prrefs),
                    "first_ts": ts_first.isoformat() if ts_first else None,
                    "last_ts": ts_last.isoformat() if ts_last else None,
                })
        self.tool_call_log.append(f"list_projects(source={source})")
        return {"projects": rows}

    def load_project_stats(self, source: str, project: str) -> dict:
        try:
            stats = self._project_stats_for(source, project)
        except ValueError as e:
            self.tool_call_log.append(f"load_project_stats({source},{project}) -> error")
            return {"error": str(e)}
        self.tool_call_log.append(f"load_project_stats({source},{project})")
        return project_stats_to_dict(stats)

    def peek_errors(self, source: str, project: str, n: int = 6) -> dict:
        self.tool_call_log.append(f"peek_errors({source},{project},n={n})")
        if self.no_samples:
            return {"disabled": "样本门控已关闭(--no-samples)。统计里的 top_error_clusters 仍可用。"}
        try:
            sessions = self._session_stats_for(source, project)
        except ValueError as e:
            return {"error": str(e)}
        # Aggregate clusters across sessions, carry one sample per (tool, topic).
        from collections import Counter
        counts: Counter = Counter()
        samples: dict = {}
        for s in sessions:
            for (tool, topic), c in s.error_clusters.items():
                counts[(tool, topic)] += c
            for k, v in s.error_samples.items():
                samples.setdefault(k, v)
        cap = 240 if self.full_context else 140
        rows = [
            {
                "tool": tool,
                "topic": topic,
                "count": c,
                "sample": samples.get((tool, topic), "")[:cap],
            }
            for (tool, topic), c in counts.most_common(n)
        ]
        return {"clusters": rows}

    def peek_prompts(self, source: str, project: str, n: int = 6, max_len: int = 200) -> dict:
        self.tool_call_log.append(f"peek_prompts({source},{project},n={n})")
        if self.no_samples:
            return {"disabled": "样本门控已关闭(--no-samples)。"}
        try:
            sessions = self._session_stats_for(source, project)
        except ValueError as e:
            return {"error": str(e)}
        # Spread samples across sessions.
        samples: list[dict] = []
        cap = max_len if self.full_context else min(max_len, 200)
        # Rotate through sessions, take prompts in turn until we have n.
        queues = [list(s.prompts) for s in sessions if s.prompts]
        i = 0
        while queues and len(samples) < n:
            for q in list(queues):
                if not q:
                    queues.remove(q)
                    continue
                p = q.pop(0)
                samples.append({
                    "lang": p.lang,
                    "is_question": p.is_question,
                    "is_command": p.is_command,
                    "is_high_level": p.is_high_level,
                    "length": p.length,
                    "text": (p.sample or "")[:cap],
                })
                if len(samples) >= n:
                    break
            i += 1
            if i > 1000:
                break
        return {"prompts": samples}

    def list_sessions(self, source: str, project: str) -> dict:
        self.tool_call_log.append(f"list_sessions({source},{project})")
        refs = self._refs(source, project)
        return {
            "sessions": [
                {
                    "session_id": r.session_id,
                    "first_ts": r.first_ts.isoformat() if r.first_ts else None,
                    "last_ts": r.last_ts.isoformat() if r.last_ts else None,
                    "size_bytes": r.size_bytes,
                    "cwd": r.cwd,
                }
                for r in refs
            ]
        }

    # ----- project-context tools (transcript × source tree × git) -------- #

    def _resolve_project_root(self, source: str, project: str) -> Optional[Path]:
        """Find the on-disk project root for a (source, project).

        Uses the raw ``cwd`` captured on the SessionRef (the first session's
        cwd wins; sessions within the same project share a root in practice).
        Result is cached so repeated probes don't re-parse the filesystem.
        """
        key = (source, project)
        if key in self._project_root_cache:
            return self._project_root_cache[key]
        cwd_str: Optional[str] = None
        for ref in self._refs(source, project):
            if ref.cwd:
                cwd_str = ref.cwd
                break
        root = find_project_root(Path(cwd_str) if cwd_str else None)
        self._project_root_cache[key] = root
        return root

    def peek_project_meta(self, source: str, project: str) -> dict:
        self.tool_call_log.append(f"peek_project_meta({source},{project})")
        if not self.project_context:
            return {"disabled": "项目上下文门控已关闭(--no-project-context)。"}
        root = self._resolve_project_root(source, project)
        return build_project_meta(root)

    def peek_git_activity(self, source: str, project: str, since: Optional[str] = None) -> dict:
        self.tool_call_log.append(f"peek_git_activity({source},{project},since={since})")
        if not self.project_context:
            return {"disabled": "项目上下文门控已关闭(--no-project-context)。"}
        root = self._resolve_project_root(source, project)
        if root is None or not (root / ".git").exists():
            return {"available": False, "reason": "项目无 .git 或项目根未解析"}
        return git_log_summary(root, since=since) or {"available": False, "reason": "git 调用失败"}

    def peek_file(self, source: str, project: str, path: str, max_chars: int = 2000) -> dict:
        self.tool_call_log.append(f"peek_file({source},{project},{path})")
        if not self.project_context:
            return {"disabled": "项目上下文门控已关闭(--no-project-context)。"}
        root = self._resolve_project_root(source, project)
        if root is None or not root.exists():
            return {"error": "项目根未解析或已不存在"}
        return read_file_snippet(root, path, max_chars=max_chars) or {"error": "读取失败"}

    def peek_installed_skills(self) -> dict:
        self.tool_call_log.append("peek_installed_skills")
        if not self.project_context:
            return {"disabled": "项目上下文门控已关闭(--no-project-context)。"}
        if self._installed_skills_cache is None:
            from ..skills import scan_installed_skills
            self._installed_skills_cache = scan_installed_skills()
        return self._installed_skills_cache

    def peek_skill_catalog(
        self,
        category: Optional[str] = None,
        top_n: int = 12,
        min_stars: int = 0,
    ) -> dict:
        # No project_context gating — catalog is global remote data, not user FS.
        self.tool_call_log.append(
            f"peek_skill_catalog(category={category},top_n={top_n},min_stars={min_stars})"
        )
        from ..skill_catalog import get_skill_catalog
        # NOTE: get_skill_catalog reads/writes ~/.claude/cache/skills/ itself;
        # no ToolContext-level cache because marketplace+stars view is shared
        # across calls but filter/sort args vary per call.
        return get_skill_catalog(category=category, top_n=top_n, min_stars=min_stars)

    def submit_narrative(self, source: str, project: str, payload: dict) -> dict:
        key = (source, project)
        if key in self.narratives:
            return {"error": f"{source}/{project} 已提交过 narrative,不可重复提交。"}
        # Validate required structured fields; ignore extras the model might add.
        narrative = {
            "tier": payload.get("tier", "进阶"),
            "tier_evidence": payload.get("tier_evidence", ""),
            "persona": payload.get("persona", []) or [],
            "strengths": payload.get("strengths", []) or [],
            "weaknesses": payload.get("weaknesses", []) or [],
            "usage_tips": payload.get("usage_tips", []) or [],
            "growth_advice": payload.get("growth_advice", []) or [],
        }
        self.narratives[key] = narrative
        self.tool_call_log.append(f"submit_narrative({source},{project})")
        return {"ok": True, "received_fields": list(narrative.keys())}

    def submit_aggregate(self, payload: dict) -> dict:
        if self.aggregate_narrative is not None:
            return {"error": "aggregate 已提交,不可重复提交。"}
        self.aggregate_narrative = {
            "growth_advice": payload.get("growth_advice", []) or [],
            "cross_project_patterns": payload.get("cross_project_patterns", []) or [],
        }
        self.tool_call_log.append("submit_aggregate")
        return {"ok": True}

    # ----- dispatch ------------------------------------------------------- #

    def call(self, name: str, arguments: dict) -> str:
        """Execute one tool call by name, return JSON-serializable string."""
        try:
            if name == "list_sources":
                result = self.list_sources()
            elif name == "list_projects":
                result = self.list_projects(source=arguments.get("source"))
            elif name == "load_project_stats":
                result = self.load_project_stats(
                    source=arguments["source"], project=arguments["project"]
                )
            elif name == "peek_errors":
                result = self.peek_errors(
                    source=arguments["source"], project=arguments["project"],
                    n=int(arguments.get("n", 6)),
                )
            elif name == "peek_prompts":
                result = self.peek_prompts(
                    source=arguments["source"], project=arguments["project"],
                    n=int(arguments.get("n", 6)),
                    max_len=int(arguments.get("max_len", 200)),
                )
            elif name == "list_sessions":
                result = self.list_sessions(
                    source=arguments["source"], project=arguments["project"]
                )
            elif name == "submit_narrative":
                result = self.submit_narrative(
                    source=arguments["source"], project=arguments["project"],
                    payload=arguments,
                )
            elif name == "submit_aggregate":
                result = self.submit_aggregate(arguments)
            elif name == "peek_project_meta":
                result = self.peek_project_meta(
                    source=arguments["source"], project=arguments["project"]
                )
            elif name == "peek_git_activity":
                result = self.peek_git_activity(
                    source=arguments["source"], project=arguments["project"],
                    since=arguments.get("since"),
                )
            elif name == "peek_file":
                result = self.peek_file(
                    source=arguments["source"], project=arguments["project"],
                    path=arguments["path"],
                    max_chars=int(arguments.get("max_chars", 2000)),
                )
            elif name == "peek_installed_skills":
                result = self.peek_installed_skills()
            elif name == "peek_skill_catalog":
                result = self.peek_skill_catalog(
                    category=arguments.get("category"),
                    top_n=int(arguments.get("top_n", 12)),
                    min_stars=int(arguments.get("min_stars", 0)),
                )
            else:
                result = {"error": f"unknown tool: {name}"}
        except Exception as e:  # never let a tool crash abort the loop
            result = {"error": f"{type(e).__name__}: {e}"}
        return json.dumps(result, ensure_ascii=False, default=str)
