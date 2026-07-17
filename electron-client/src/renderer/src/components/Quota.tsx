/**
 * Quota — Sidebar 内嵌的配额展示, 位于分析按钮下方。竖排紧凑布局:
 *
 *   配额              <window>
 *   [━━━━━━━━━━━━━━━━━━━━]
 *   1.2k / 2.0k       单次 100k
 *
 * 由本组件负责 5min 轮询; 数据由 useQuota store 持有, 失败时保留上次值。
 */

import { useEffect } from 'react';
import { useQuota } from '../store/quota';
import { useAgent } from '../store/agent';

export function Quota() {
  const data = useQuota((s) => s.data);
  const loading = useQuota((s) => s.loading);
  const refresh = useQuota((s) => s.refresh);
  const agentStatus = useAgent((s) => s.status);

  // 挂载时 + agent 状态变化 (尤其跑完) 时拉一次, 让配额立即反映刚消耗的额度。
  useEffect(() => {
    void refresh();
  }, [agentStatus, refresh]);

  // 5min 兜底轮询, 与上面的一shot 互不干扰。
  useEffect(() => {
    const id = window.setInterval(() => void refresh(), 5 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [refresh]);

  if (!data) {
    return (
      <div className="mt-3 border-t border-subtle pt-3 text-[11px] text-faint">
        {loading ? '加载配额中…' : '配额不可用'}
      </div>
    );
  }

  const pct = data.daily_token_limit > 0
    ? Math.min(100, (data.used / data.daily_token_limit) * 100)
    : 0;
  const tone =
    pct > 90 ? 'bg-danger' :
    pct > 70 ? 'bg-warning' :
    'bg-accent';

  return (
    <div className="mt-3 border-t border-subtle pt-3">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted">配额</span>
        <span className="font-mono text-faint">{data.window}</span>
      </div>
      <div className="relative mt-1.5 h-1 w-full overflow-hidden rounded-full bg-subtle">
        <div className={`h-full transition-all ${tone}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1.5 flex items-center justify-between text-[11px]">
        <span className="font-mono text-secondary">
          {formatTokens(data.used)} / {formatTokens(data.daily_token_limit)}
        </span>
        <span className="text-faint">单次 {formatTokens(data.max_tokens_per_request)}</span>
      </div>
    </div>
  );
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
