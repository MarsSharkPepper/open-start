/**
 * Dashboard — 主布局。两栏:
 *
 *   Sidebar     (左):  discovery 概览 + 启动/取消 + 配额 (位于按钮下方)
 *   Feed/Report (中):  tabs 切换实时流和分析报告
 *
 * 登录信息 (email + 登出) 不在这里, 放在原生顶部菜单的「账户」菜单里 —— 见
 * main/menu.ts。Dashboard 只剩 agent 状态指示灯 + 文案。
 */

import { useEffect, useState } from 'react';
import { Sidebar } from '../components/Sidebar';
import { ProcessFeed } from '../components/ProcessFeed';
import { ReportView } from '../components/ReportView';
import { ErrorModal } from '../components/ErrorModal';
import { useAgent } from '../store/agent';

type Tab = 'feed' | 'report';

export function Dashboard() {
  const status = useAgent((s) => s.status);
  const aggregate = useAgent((s) => s.aggregate);
  const narratives = useAgent((s) => s.narratives);
  const [tab, setTab] = useState<Tab>('feed');

  // 跑完自动切到 report 标签
  useEffect(() => {
    if (status === 'done' && (aggregate !== null || narratives.length > 0)) {
      setTab('report');
    }
  }, [status, aggregate, narratives.length]);

  return (
    <main className="flex h-screen w-screen flex-col bg-base">
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <section className="flex min-w-0 flex-1 flex-col">
          <nav className="flex h-10 items-center border-b border-subtle px-4">
            <TabButton active={tab === 'feed'} onClick={() => setTab('feed')}>
              实时流
            </TabButton>
            <TabButton
              active={tab === 'report'}
              disabled={narratives.length === 0 && aggregate === null}
              onClick={() => setTab('report')}
            >
              分析报告
            </TabButton>
            <div className="ml-auto flex items-center gap-3 pr-1 text-[11px]">
              <StatusDot status={status} />
              <span className="text-faint">
                {status === 'running'
                  ? 'agent 运行中…'
                  : status === 'error'
                    ? '出错'
                    : status === 'done'
                      ? '已完成'
                      : ''}
              </span>
            </div>
          </nav>
          <div className="min-h-0 flex-1">
            {tab === 'feed' ? <ProcessFeed /> : <ReportView />}
          </div>
        </section>
      </div>
      <ErrorModal />
    </main>
  );
}

function TabButton({
  active,
  disabled,
  onClick,
  children,
}: {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`-mb-px border-b-2 px-3 py-2 text-[13px] transition-colors ${
        active
          ? 'border-accent text-primary'
          : 'border-transparent text-muted hover:text-secondary disabled:opacity-40 disabled:hover:text-muted'
      }`}
    >
      {children}
    </button>
  );
}

function StatusDot({ status }: { status: 'idle' | 'running' | 'done' | 'error' }) {
  if (status === 'idle') return null;
  const color =
    status === 'running'
      ? 'bg-warning'
      : status === 'done'
        ? 'bg-accent'
        : 'bg-danger';
  const pulse = status === 'running' ? 'oc-pulse' : '';
  return <span className={`h-1.5 w-1.5 rounded-full ${color} ${pulse}`} />;
}
