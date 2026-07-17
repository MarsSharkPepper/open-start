"""Deterministic statistics over normalized Events.

All numeric computation lives here — the analysis agent never counts stats in
its head, it calls :func:`compute_project_stats` via a tool. Everything is
source-agnostic; it consumes :class:`coder_profile.sources.base.Event`.

Privacy: these functions use local-only fields (prompt text, tool_input values,
truncated tool results) to derive *signals*, but the serialized output exposes
only counts / ratios / distributions / short redacted samples — never raw
prompts or full tool inputs.
"""

from __future__ import annotations

import re
import statistics
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from typing import Optional

from .sources.base import (
    ASSISTANT_TEXT,
    COMMAND,
    SYSTEM,
    THINKING,
    TOOL_CALL,
    TOOL_RESULT,
    USER_PROMPT,
    Event,
)

# --------------------------------------------------------------------------- #
# Heuristic regexes
# --------------------------------------------------------------------------- #

_CJK = re.compile(r"[\u4e00-\u9fff]")
_LATIN = re.compile(r"[A-Za-z]")
_PATH_OR_FILE = re.compile(r"[\w./-]+\.\w{1,5}\b|\b(?:src|lib|app|test)/\w")
_BACKTICK_OR_SYM = re.compile(r"`[^`]+`|\b[a-z_][a-z0-9_]*\([^)]*\)")
_Q_WORDS = re.compile(
    r"(?:怎么|如何|为什么|为啥|什么是|区别|吗|？|\?)|"
    r"\b(?:how|why|what|when|where|which|difference between)\b",
    re.IGNORECASE,
)
_CMD_WORDS = re.compile(
    r"(?:帮我|实现|添加|修改|修复|重构|写一个|写个|做个|新建|删除|配置)|"
    r"\b(?:implement|add|create|fix|refactor|write|build|make|update|delete|set up)\b",
    re.IGNORECASE,
)
_TEST_CMD = re.compile(
    r"\b(?:test|pytest|jest|vitest|mvn\s|gradle|cargo\s|npm\s+(?:test|run)|"
    r"pnpm\s+(?:test|run)|yarn\s+test|go\s+test|ruby\s|-m\s+unittest|check|lint|build)\b",
    re.IGNORECASE,
)
_MUTATION_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit", "Update"}
_VERIFY_TOOLS = {"Read", "Grep", "Glob"}
# Slash commands that are built-in Claude Code CLI subcommands, not user-defined
# skills. Used to filter /clear, /compact, etc. out of skill_usage aggregation.
# These are matched against the command name with the leading "/" stripped,
# case-insensitively. Keep alphabetical for readability; order does not matter.
_BUILTIN_CLI_COMMANDS = frozenset({
    "agents", "bug", "clear", "compact", "config", "cost", "doctor",
    "exit", "fast", "help", "hooks", "init", "login", "logout", "mcp",
    "memory", "model", "output-style", "permissions", "quit", "release-notes",
    "resume", "status", "upgrade", "vim",
})
_LANG_CMD = re.compile(
    r"\b(python3|python|node|npm|pnpm|yarn|mvn|gradle|cargo|rustc|gcc|g\+\+|"
    r"javac|ruby|php|dotnet|make|cmake|go)\b"
)

_CMD_TO_LANG = {
    "python3": "python", "python": "python", "node": "javascript",
    "npm": "javascript", "pnpm": "javascript", "yarn": "javascript",
    "mvn": "java", "gradle": "java", "javac": "java",
    "cargo": "rust", "rustc": "rust", "gcc": "c", "g++": "cpp",
    "go": "go", "ruby": "ruby", "php": "php", "dotnet": "csharp",
    "make": "make", "cmake": "cmake",
}

_KNOWN_LANGS = {
    ".py": "python", ".js": "javascript", ".jsx": "javascript", ".ts": "typescript",
    ".tsx": "typescript", ".java": "java", ".kt": "kotlin", ".go": "go",
    ".rs": "rust", ".rb": "ruby", ".php": "php", ".c": "c", ".h": "c",
    ".cpp": "cpp", ".cc": "cpp", ".cs": "csharp", ".scala": "scala",
    ".swift": "swift", ".m": "objc", ".sh": "shell", ".sql": "sql",
    ".html": "html", ".css": "css", ".vue": "vue", ".svelte": "svelte",
}


# --------------------------------------------------------------------------- #
# Result containers
# --------------------------------------------------------------------------- #

@dataclass
class PromptSummary:
    length: int
    lang: str            # "zh" | "en" | "mixed"
    is_question: bool
    is_command: bool     # phrased as an imperative ("帮我/实现/fix"), not a slash cmd
    is_high_level: bool
    sample: str          # truncated, LOCAL only (peek tools gate exposure)


@dataclass
class SessionStats:
    source: str
    project: str
    session_id: str
    first_ts: Optional[datetime]
    last_ts: Optional[datetime]
    duration_seconds: float
    turns: int
    tool_calls: Counter
    tool_results_total: int
    tool_errors: int
    assistant_text_chars: int
    thinking_chars: int
    commands: Counter
    sidechain_turns: int
    prompts: list[PromptSummary]
    error_clusters: Counter            # (tool_name, topic) -> count
    error_samples: dict                # (tool_name, topic) -> truncated sample
    verification_score: Optional[float]  # verified mutations / mutations
    avg_latency_seconds: Optional[float]
    languages: set[str]
    skill_usage: Counter            # skill name (no leading /) -> call count

    @property
    def tool_error_rate(self) -> float:
        return (self.tool_errors / self.tool_results_total) if self.tool_results_total else 0.0


@dataclass
class ProficiencySignals:
    """Inputs the model uses to infer a skill tier; all derived, no raw text."""

    verification_score: Optional[float]     # 0..1, higher = verifies more
    question_ratio: float                   # 0..1
    command_ratio: float                    # 0..1
    error_rate: float
    top_error_clusters: list[dict]          # [{tool, topic, count, sample}]
    stack_breadth: int
    languages: list[str]
    high_level_ratio: float                 # 0..1
    avg_prompt_len: float
    mutation_to_exploration_ratio: float    # edits vs reads
    # Auxiliary signals — NOT used for tier rating. Derived from skill_usage.
    skills_used: list[str]                  # deduped, sorted skill names
    skills_total_uses: int


@dataclass
class ProjectStats:
    source: str
    project: str
    sessions: int
    total_turns: int
    total_tool_calls: int
    total_tool_errors: int
    tool_distribution: Counter
    working_style: list[str]
    avg_session_turns: float
    avg_session_duration_seconds: float
    commands: Counter
    clear_count: int
    compact_count: int
    subagent_sessions: int
    cadence: dict                           # weekday -> count, hour-band -> count
    language_majority: str
    prompt_lengths: list[int]
    retry_signals: int
    proficiency: ProficiencySignals
    first_ts: Optional[datetime]
    last_ts: Optional[datetime]
    size_bytes: int

    @property
    def tool_error_rate(self) -> float:
        r = self.total_tool_calls
        # errors are measured over tool_results, approximate with tool_calls
        return (self.total_tool_errors / r) if r else 0.0


@dataclass
class GlobalStats:
    sources: list[str]
    projects: int
    sessions: int
    total_turns: int
    total_tool_calls: int
    tool_distribution: Counter
    project_ranking: list[dict]             # [{source, project, sessions, turns}]
    per_source: dict                        # source -> aggregate counts
    common_error_clusters: list[dict]
    first_ts: Optional[datetime]
    last_ts: Optional[datetime]


# --------------------------------------------------------------------------- #
# Per-session computation
# --------------------------------------------------------------------------- #

def _lang_of(text: str) -> str:
    if not text:
        return "en"
    cjk = len(_CJK.findall(text))
    lat = len(_LATIN.findall(text))
    if cjk and lat:
        return "zh" if cjk > lat else "mixed" if cjk > lat * 0.4 else "en"
    return "zh" if cjk else "en"


def _is_question(text: str) -> bool:
    return bool(_Q_WORDS.search(text or ""))


def _is_high_level(text: str) -> bool:
    t = text or ""
    if len(t) < 15:
        return False
    has_specific = bool(_PATH_OR_FILE.search(t) or _BACKTICK_OR_SYM.search(t))
    return not has_specific


def _topic_of(text: str) -> str:
    """Coarse keyword for clustering errors. Lowercased, alphanumeric."""
    t = (text or "").lower()
    m = re.search(r"([a-z_][a-z0-9_]{2,20}(?:error|exception|not found|undefined|failed))", t)
    if m:
        return m.group(1)
    for kw in ("error", "exception", "failed", "not found", "undefined",
               "timeout", "denied", "refused", "syntaxerror", "importerror"):
        if kw in t:
            return kw
    # first alphanumeric token >=4 chars
    m = re.search(r"[a-z_][a-z0-9_]{3,}", t)
    return m.group(0) if m else "other"


def _langs_from_tool(name: str, inp: dict) -> set[str]:
    """Language names touched by a tool call (from file paths or shell commands)."""
    langs: set[str] = set()
    if name in _VERIFY_TOOLS or name in _MUTATION_TOOLS or name in {"Glob"}:
        for key in ("file_path", "path", "pattern", "glob", "notebook_path"):
            v = inp.get(key)
            if isinstance(v, str):
                for m in re.finditer(r"\.([a-z0-9]{1,5})\b", v, re.IGNORECASE):
                    lang = _KNOWN_LANGS.get("." + m.group(1).lower())
                    if lang:
                        langs.add(lang)
    if name == "Bash":
        cmd = inp.get("command", "") or ""
        for m in _LANG_CMD.finditer(cmd):
            langs.add(_CMD_TO_LANG.get(m.group(1), m.group(1)))
    return langs


def compute_session_stats(events: list[Event]) -> SessionStats:
    tool_calls: Counter = Counter()
    commands: Counter = Counter()
    skill_usage: Counter = Counter()
    error_clusters: Counter = Counter()
    error_samples: dict = {}
    prompts: list[PromptSummary] = []
    assistant_chars = 0
    thinking_chars = 0
    tool_results_total = 0
    tool_errors = 0
    turns = 0
    sidechain = 0
    languages: set[str] = set()
    first_ts: Optional[datetime] = None
    last_ts: Optional[datetime] = None
    retry = 0

    # Keep an ordered view of events for sequence-based signals.
    seq = events
    for idx, e in enumerate(seq):
        if e.ts:
            first_ts = first_ts or e.ts
            last_ts = e.ts
        if e.is_sidechain and e.kind in (TOOL_CALL, USER_PROMPT, ASSISTANT_TEXT):
            sidechain += 1
        if e.extra.get("retryAttempt") is not None:
            retry += 1

        if e.kind == USER_PROMPT:
            turns += 1
            text = e.text or ""
            prompts.append(
                PromptSummary(
                    length=len(text),
                    lang=_lang_of(text),
                    is_question=_is_question(text),
                    is_command=bool(_CMD_WORDS.search(text)),
                    is_high_level=_is_high_level(text),
                    sample=text[:120].replace("\n", " "),
                )
            )
        elif e.kind == ASSISTANT_TEXT:
            assistant_chars += len(e.text or "")
        elif e.kind == THINKING:
            thinking_chars += len(e.text or "")
        elif e.kind == COMMAND:
            cmd_text = (e.text or "").strip()
            commands[cmd_text or "/unknown"] += 1
            # Normalize: strip leading "/", take first whitespace-delimited token,
            # skip built-in CLI subcommands (/clear, /compact, etc.).
            sn_raw = cmd_text[1:] if cmd_text.startswith("/") else cmd_text
            sn = sn_raw.split()[0] if sn_raw else ""
            if sn and sn.lower() not in _BUILTIN_CLI_COMMANDS:
                skill_usage[sn] += 1
        elif e.kind == TOOL_CALL:
            tname = e.tool_name or "unknown"
            tool_calls[tname] += 1
            languages |= _langs_from_tool(tname, e.tool_input or {})
            # Skill tool calls carry {"skill": "<name>"} in tool_input.
            if tname == "Skill":
                sn = (e.tool_input or {}).get("skill")
                if sn and isinstance(sn, str):
                    skill_usage[sn] += 1
        elif e.kind == TOOL_RESULT:
            tool_results_total += 1
            if e.is_error:
                tool_errors += 1
                topic = _topic_of(e.text or "")
                key = (e.tool_name or "unknown", topic)
                error_clusters[key] += 1
                if key not in error_samples and e.text:
                    error_samples[key] = e.text[:140].replace("\n", " ")

    duration = (last_ts - first_ts).total_seconds() if first_ts and last_ts else 0.0
    verification = _verification_score(seq)
    latency = _avg_latency(seq)

    return SessionStats(
        source=(events[0].source if events else ""),
        project=(events[0].project if events else ""),
        session_id=(events[0].session_id if events else ""),
        first_ts=first_ts,
        last_ts=last_ts,
        duration_seconds=duration,
        turns=turns,
        tool_calls=tool_calls,
        tool_results_total=tool_results_total,
        tool_errors=tool_errors,
        assistant_text_chars=assistant_chars,
        thinking_chars=thinking_chars,
        commands=commands,
        sidechain_turns=sidechain,
        prompts=prompts,
        error_clusters=error_clusters,
        error_samples=error_samples,
        verification_score=verification,
        avg_latency_seconds=latency,
        languages=languages,
        skill_usage=skill_usage,
    )


def _verification_score(events: list[Event], look_ahead: int = 6) -> Optional[float]:
    """Fraction of mutation tool calls followed soon by a verification action."""
    mut = 0
    verified = 0
    n = len(events)
    for i, e in enumerate(events):
        if e.kind != TOOL_CALL or not e.tool_name:
            continue
        if e.tool_name not in _MUTATION_TOOLS:
            continue
        mut += 1
        for j in range(i + 1, min(n, i + 1 + look_ahead)):
            nxt = events[j]
            if nxt.kind != TOOL_CALL or not nxt.tool_name:
                continue
            nm = nxt.tool_name
            if nm in _VERIFY_TOOLS:
                verified += 1
                break
            if nm == "Bash" and _TEST_CMD.search((nxt.tool_input or {}).get("command", "") or ""):
                verified += 1
                break
            # a new mutation before any verification = not verified
            if nm in _MUTATION_TOOLS:
                break
    return (verified / mut) if mut else None


def _avg_latency(events: list[Event]) -> Optional[float]:
    """Mean seconds from a user prompt to the next assistant output."""
    deltas: list[float] = []
    n = len(events)
    for i, e in enumerate(events):
        if e.kind != USER_PROMPT or not e.ts:
            continue
        for j in range(i + 1, n):
            nxt = events[j]
            if nxt.kind in (ASSISTANT_TEXT, THINKING, TOOL_CALL) and nxt.ts:
                d = (nxt.ts - e.ts).total_seconds()
                if 0 <= d < 600:  # ignore absurd gaps (interrupted sessions)
                    deltas.append(d)
                break
    return statistics.mean(deltas) if deltas else None


# --------------------------------------------------------------------------- #
# Per-project aggregation
# --------------------------------------------------------------------------- #

def _working_style(dist: Counter) -> list[str]:
    total = sum(dist.values()) or 1
    tags: list[str] = []
    code = (dist.get("Edit", 0) + dist.get("Write", 0) + dist.get("MultiEdit", 0)
            + dist.get("NotebookEdit", 0))
    explore = dist.get("Read", 0) + dist.get("Grep", 0) + dist.get("Glob", 0)
    shell = dist.get("Bash", 0)
    delegate = dist.get("Agent", 0) + dist.get("Task", 0)
    for label, val in (("coding-heavy", code), ("exploration-heavy", explore),
                       ("shell-heavy", shell), ("delegation-heavy", delegate)):
        if val / total >= 0.3:
            tags.append(label)
    return tags or ["mixed"]


def compute_project_stats(sessions: list[SessionStats]) -> ProjectStats:
    if not sessions:
        raise ValueError("compute_project_stats requires at least one session")
    source = sessions[0].source
    project = sessions[0].project

    tool_dist: Counter = Counter()
    commands: Counter = Counter()
    skill_usage: Counter = Counter()
    err_clusters: Counter = Counter()
    err_samples: dict = {}
    prompt_lengths: list[int] = []
    lang_votes: Counter = Counter()
    total_turns = 0
    total_calls = 0
    total_err = 0
    subagent_sessions = 0
    durations: list[float] = []
    first_ts: Optional[datetime] = None
    last_ts: Optional[datetime] = None
    size = 0
    retry = 0
    languages: set[str] = set()
    verification_num: list[float] = []
    verification_den: list[int] = []
    high_level = 0
    questions = 0
    imperatives = 0

    cadence_weekday: Counter = Counter()
    cadence_hour: Counter = Counter()

    for s in sessions:
        tool_dist.update(s.tool_calls)
        commands.update(s.commands)
        skill_usage.update(s.skill_usage)
        err_clusters.update(s.error_clusters)
        for k, v in s.error_samples.items():
            err_samples.setdefault(k, v)
        prompt_lengths.extend(p.length for p in s.prompts)
        for p in s.prompts:
            lang_votes[p.lang] += 1
            high_level += int(p.is_high_level)
            questions += int(p.is_question)
            imperatives += int(p.is_command)
        total_turns += s.turns
        total_calls += sum(s.tool_calls.values())
        total_err += s.tool_errors
        subagent_sessions += int(s.sidechain_turns > 0)
        durations.append(s.duration_seconds)
        first_ts = s.first_ts if first_ts is None else min(first_ts, s.first_ts)
        last_ts = s.last_ts if last_ts is None else max(last_ts, s.last_ts)
        size += 0
        languages |= s.languages
        if s.verification_score is not None:
            verification_num.append(s.verification_score)
        if s.first_ts:
            cadence_weekday[s.first_ts.strftime("%a")] += 1
            cadence_hour[_hour_band(s.first_ts.hour)] += 1

    n_sessions = len(sessions)
    n_prompts = len(prompt_lengths) or 1

    top_errors = [
        {"tool": t, "topic": topic, "count": c, "sample": err_samples.get((t, topic), "")}
        for (t, topic), c in err_clusters.most_common(8)
    ]
    verif = (sum(verification_num) / len(verification_num)) if verification_num else None
    mut = sum(tool_dist.get(x, 0) for x in _MUTATION_TOOLS)
    expl = sum(tool_dist.get(x, 0) for x in _VERIFY_TOOLS)
    mut_expl = (mut / expl) if expl else 0.0

    proficiency = ProficiencySignals(
        verification_score=verif,
        question_ratio=questions / n_prompts,
        command_ratio=imperatives / n_prompts,
        error_rate=(total_err / total_calls) if total_calls else 0.0,
        top_error_clusters=top_errors,
        stack_breadth=len(languages),
        languages=sorted(languages),
        high_level_ratio=high_level / n_prompts,
        avg_prompt_len=statistics.mean(prompt_lengths) if prompt_lengths else 0.0,
        mutation_to_exploration_ratio=mut_expl,
        skills_used=sorted(k for k, c in skill_usage.items() if c > 0),
        skills_total_uses=sum(skill_usage.values()),
    )

    return ProjectStats(
        source=source,
        project=project,
        sessions=n_sessions,
        total_turns=total_turns,
        total_tool_calls=total_calls,
        total_tool_errors=total_err,
        tool_distribution=tool_dist,
        working_style=_working_style(tool_dist),
        avg_session_turns=total_turns / n_sessions,
        avg_session_duration_seconds=statistics.mean(durations) if durations else 0.0,
        commands=commands,
        clear_count=sum(c for cmd, c in commands.items() if "clear" in cmd.lower()),
        compact_count=sum(c for cmd, c in commands.items() if "compact" in cmd.lower()),
        subagent_sessions=subagent_sessions,
        cadence={"weekday": dict(cadence_weekday), "hour_band": dict(cadence_hour)},
        language_majority=lang_votes.most_common(1)[0][0] if lang_votes else "en",
        prompt_lengths=prompt_lengths,
        retry_signals=retry,
        proficiency=proficiency,
        first_ts=first_ts,
        last_ts=last_ts,
        size_bytes=size,
    )


def _hour_band(h: int) -> str:
    if 0 <= h < 6:
        return "night"
    if h < 12:
        return "morning"
    if h < 18:
        return "afternoon"
    return "evening"


# --------------------------------------------------------------------------- #
# Global aggregation
# --------------------------------------------------------------------------- #

def _pct(values: list[int], q: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = max(0, min(len(s) - 1, int(round(q * (len(s) - 1)))))
    return float(s[idx])


def project_stats_to_dict(p: ProjectStats) -> dict:
    """JSON-serializable view for the analysis agent (no raw prompts/inputs)."""
    lengths = p.prompt_lengths or []
    return {
        "source": p.source,
        "project": p.project,
        "sessions": p.sessions,
        "total_turns": p.total_turns,
        "total_tool_calls": p.total_tool_calls,
        "total_tool_errors": p.total_tool_errors,
        "tool_error_rate": round(p.tool_error_rate, 4),
        "tool_distribution": dict(p.tool_distribution.most_common(20)),
        "working_style": p.working_style,
        "avg_session_turns": round(p.avg_session_turns, 2),
        "avg_session_duration_seconds": round(p.avg_session_duration_seconds, 1),
        "commands": dict(p.commands.most_common(15)),
        "clear_count": p.clear_count,
        "compact_count": p.compact_count,
        "subagent_sessions": p.subagent_sessions,
        "cadence": p.cadence,
        "language_majority": p.language_majority,
        "prompt_count": len(lengths),
        "prompt_len_mean": round(statistics.mean(lengths), 1) if lengths else 0,
        "prompt_len_p50": round(_pct(lengths, 0.5), 1),
        "prompt_len_p90": round(_pct(lengths, 0.9), 1),
        "retry_signals": p.retry_signals,
        "first_ts": p.first_ts.isoformat() if p.first_ts else None,
        "last_ts": p.last_ts.isoformat() if p.last_ts else None,
        "proficiency": {
            "verification_score": p.proficiency.verification_score,
            "question_ratio": round(p.proficiency.question_ratio, 3),
            "command_ratio": round(p.proficiency.command_ratio, 3),
            "error_rate": round(p.proficiency.error_rate, 4),
            "top_error_clusters": p.proficiency.top_error_clusters,
            "stack_breadth": p.proficiency.stack_breadth,
            "languages": p.proficiency.languages,
            "high_level_ratio": round(p.proficiency.high_level_ratio, 3),
            "avg_prompt_len": round(p.proficiency.avg_prompt_len, 1),
            "mutation_to_exploration_ratio": round(p.proficiency.mutation_to_exploration_ratio, 3),
            "skills_used": p.proficiency.skills_used,
            "skills_total_uses": p.proficiency.skills_total_uses,
        },
    }


def global_stats_to_dict(g: GlobalStats) -> dict:
    return {
        "sources": g.sources,
        "projects": g.projects,
        "sessions": g.sessions,
        "total_turns": g.total_turns,
        "total_tool_calls": g.total_tool_calls,
        "tool_distribution": dict(g.tool_distribution.most_common(25)),
        "project_ranking": g.project_ranking[:20],
        "per_source": g.per_source,
        "common_error_clusters": g.common_error_clusters,
        "first_ts": g.first_ts.isoformat() if g.first_ts else None,
        "last_ts": g.last_ts.isoformat() if g.last_ts else None,
    }


def compute_global_stats(projects: list[ProjectStats]) -> GlobalStats:
    tool_dist: Counter = Counter()
    per_source: dict = {}
    ranking: list[dict] = []
    err_clusters: Counter = Counter()
    sources: set[str] = set()
    total_turns = 0
    total_calls = 0
    sessions = 0
    first_ts: Optional[datetime] = None
    last_ts: Optional[datetime] = None

    for p in projects:
        sources.add(p.source)
        tool_dist.update(p.tool_distribution)
        for ec in p.proficiency.top_error_clusters:
            key = (ec["tool"], ec["topic"])
            err_clusters[key] += ec["count"]
        ranking.append({
            "source": p.source, "project": p.project,
            "sessions": p.sessions, "turns": p.total_turns,
        })
        bucket = per_source.setdefault(p.source, {"sessions": 0, "turns": 0, "tool_calls": 0})
        bucket["sessions"] += p.sessions
        bucket["turns"] += p.total_turns
        bucket["tool_calls"] += p.total_tool_calls
        total_turns += p.total_turns
        total_calls += p.total_tool_calls
        sessions += p.sessions
        first_ts = p.first_ts if first_ts is None else min(first_ts, p.first_ts)
        last_ts = p.last_ts if last_ts is None else max(last_ts, p.last_ts)

    common_errors = [
        {"tool": t, "topic": topic, "count": c}
        for (t, topic), c in err_clusters.most_common(10)
    ]
    ranking.sort(key=lambda r: r["turns"], reverse=True)

    return GlobalStats(
        sources=sorted(sources),
        projects=len(projects),
        sessions=sessions,
        total_turns=total_turns,
        total_tool_calls=total_calls,
        tool_distribution=tool_dist,
        project_ranking=ranking,
        per_source=per_source,
        common_error_clusters=common_errors,
        first_ts=first_ts,
        last_ts=last_ts,
    )
