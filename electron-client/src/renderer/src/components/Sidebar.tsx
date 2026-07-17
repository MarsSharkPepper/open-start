/**
 * Sidebar — discovery 概览 + 启动/取消控制 + 按来源/项目展开。底部含登出按钮。
 *
 * 多选:点击项目行 toggle 其 (source, project) 是否在 selected 集合里。
 * 空集合 = 全局分析;非空 = 仅分析选中项目。Source 行只管展开/折叠,
 * 不参与选择语义。
 */

import { useEffect, useState } from 'react';
import { useDiscovery } from '../store/discovery';
import { useAgent } from '../store/agent';
import { Quota } from './Quota';

interface ProjectSelection {
  source: string;
  project: string;
}

function sameSel(a: ProjectSelection, b: ProjectSelection): boolean {
  return a.source === b.source && a.project === b.project;
}

export function Sidebar() {
  const { sources, loading, error, refresh } = useDiscovery();
  const status = useAgent((s) => s.status);
  const start = useAgent((s) => s.start);
  const cancel = useAgent((s) => s.cancel);
  const reset = useAgent((s) => s.reset);

  const [selected, setSelected] = useState<ProjectSelection[]>([]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Discovery 刷新后,把已经不存在的选中项剔掉(目录被删/改名等情况)。
  useEffect(() => {
    if (selected.length === 0) return;
    const valid = new Set(
      sources.flatMap((s) => s.projects.map((p) => `${s.source}|${p.name}`)),
    );
    setSelected((cur) =>
      cur.filter((x) => valid.has(`${x.source}|${x.project}`)),
    );
  }, [sources]); // eslint-disable-line react-hooks/exhaustive-deps
  // ↑ selected 故意不入 deps:我们只在 sources 变化时做同步,避免选→剔的循环。

  const running = status === 'running';
  const selectedCount = selected.length;

  function toggle(sel: ProjectSelection): void {
    setSelected((cur) =>
      cur.some((x) => sameSel(x, sel))
        ? cur.filter((x) => !sameSel(x, sel))
        : [...cur, sel],
    );
  }

  return (
    <aside className="flex h-full w-72 flex-col border-r border-subtle bg-base">
      {/* macOS traffic-light clearance + abnormal-state surface. Empty when
         discovery has data — the source list speaks for itself. */}
      <div className="oc-titlebar-clearance px-4 pb-2 text-[12px]">
        {loading ? (
          <span className="text-muted">扫描中…</span>
        ) : error ? (
          <span className="text-danger">{error}</span>
        ) : sources.length === 0 ? (
          <span className="text-muted">未发现会话记录</span>
        ) : null}
      </div>

      {/* Source / project list */}
      <div className="flex-1 overflow-y-auto px-4 pb-4">
        {sources.map((s) => (
          <SourceGroup
            key={s.source}
            name={s.source}
            projects={s.projects}
            selected={selected}
            onToggleProject={(project) => toggle({ source: s.source, project })}
          />
        ))}
      </div>

      {/* Controls */}
      <div className="space-y-2 border-t border-subtle px-4 py-3">
        {!running ? (
          <button
            type="button"
            disabled={sources.length === 0}
            onClick={() => {
              reset();
              void start(selectedCount > 0 ? { projects: selected } : {});
            }}
            className="h-8 w-full rounded-sm bg-accent text-[13px] font-medium text-base transition-colors hover:bg-accent-hover disabled:bg-subtle disabled:text-faint"
          >
            {selectedCount === 0 ? '开始分析' : `分析 ${selectedCount} 个项目`}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void cancel()}
            className="h-8 w-full rounded-sm border border-subtle text-[13px] font-medium text-secondary transition-colors hover:border-default hover:text-primary"
          >
            取消
          </button>
        )}

        <Quota />
      </div>
    </aside>
  );
}

function SourceGroup({
  name,
  projects,
  selected,
  onToggleProject,
}: {
  name: string;
  projects: { name: string; sessions: number }[];
  selected: ProjectSelection[];
  onToggleProject: (project: string) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div className="mb-4">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between text-left"
      >
        <span className="flex items-center gap-1.5 font-mono text-[13px] text-secondary">
          <span className="text-faint w-2 inline-block">{open ? '▾' : '▸'}</span>
          {name}
        </span>
        <span className="text-[11px] text-faint tabular-nums">{projects.length}</span>
      </button>
      {open && projects.length > 0 && (
        <ul className="mt-1 space-y-0.5 pl-3.5">
          {projects.map((p) => {
            const isSel = selected.some(
              (x) => x.source === name && x.project === p.name,
            );
            return (
              <li key={p.name}>
                <button
                  type="button"
                  onClick={() => onToggleProject(p.name)}
                  aria-pressed={isSel}
                  className={`flex w-full items-center justify-between rounded-sm px-1 py-0.5 text-left text-[12px] transition-colors ${
                    isSel
                      ? 'bg-accent-subtle text-primary font-medium'
                      : 'text-muted hover:bg-hover'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`w-4 shrink-0 text-center text-[15px] leading-none ${
                        isSel ? 'text-accent' : 'text-faint'
                      }`}
                      aria-hidden="true"
                    >
                      {isSel ? '☑' : '☐'}
                    </span>
                    <span className="truncate font-mono">{p.name}</span>
                  </span>
                  <span className="ml-2 shrink-0 text-faint tabular-nums">
                    {p.sessions}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
