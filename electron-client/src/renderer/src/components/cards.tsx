/**
 * ProcessFeed 的卡片。每个 Card 变体对应一个 view 组件。
 * 视觉:Linear/Anthropic 极简,暗底 + 细边框,无阴影。
 */

import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Card, ToolUseCard, ThinkingCard, TextCard, MetaCard, ErrorCard } from '../store/agent';

export function CardView({ card }: { card: Card }) {
  switch (card.kind) {
    case 'thinking': return <ThinkingCardView card={card} />;
    case 'text':     return <TextCardView card={card} />;
    case 'tool_use': return <ToolUseCardView card={card} />;
    case 'meta':     return <MetaCardView card={card} />;
    case 'error':    return <ErrorCardView card={card} />;
  }
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-[10px] uppercase tracking-widest text-muted">{children}</span>
  );
}

function ThinkingCardView({ card }: { card: ThinkingCard }) {
  return (
    <div className="rounded-md border border-subtle px-4 py-3">
      <Label>思考</Label>
      <div className="mt-1 font-mono text-[13px] leading-relaxed whitespace-pre-wrap text-muted">
        {card.text || '…'}
      </div>
    </div>
  );
}

function TextCardView({ card }: { card: TextCard }) {
  return (
    <div className="rounded-md border border-subtle border-l-2 border-l-accent px-4 py-3">
      <div className="prose-oc font-mono text-[13px]">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{card.text || ''}</ReactMarkdown>
      </div>
    </div>
  );
}

function ToolUseCardView({ card }: { card: ToolUseCard }) {
  const [open, setOpen] = useState(false);
  const running = card.result === undefined;
  // Failure contract: tool dispatcher (tools.ts) and each tool surface errors
  // as { error: "..." }. { ok: true } is just one success shape — list_sources
  // returns { sources }, peek_errors returns { clusters }, gated tools return
  // { disabled }, etc. Treat anything without an `error` field as success.
  const result = card.result;
  const failed =
    result !== undefined &&
    result['error'] !== undefined &&
    result['error'] !== null &&
    result['error'] !== '';
  const statusLabel = running ? '进行中' : failed ? '失败' : '完成';
  const dotClass = running
    ? 'bg-warning oc-pulse'
    : failed
      ? 'bg-danger'
      : 'bg-accent';

  return (
    <div className="rounded-md border border-subtle px-4 py-3">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
          <Label>工具调用</Label>
          <span className="truncate font-mono text-[13px] text-secondary">{card.name}</span>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className="text-[10px] uppercase tracking-widest text-faint">{statusLabel}</span>
          <span className="text-faint">{open ? '−' : '+'}</span>
        </div>
      </button>

      {open && (
        <div className="mt-3 space-y-3">
          <div>
            <Label>输入</Label>
            <pre className="mt-1 overflow-x-auto rounded bg-elevated p-2 font-mono text-[12px] text-secondary">
              {card.input ? JSON.stringify(card.input, null, 2) : (card.inputPartial || '(空)')}
            </pre>
          </div>
          {card.result !== undefined && (
            <div>
              <Label>结果</Label>
              <pre className="mt-1 overflow-x-auto rounded bg-elevated p-2 font-mono text-[12px] text-secondary">
                {JSON.stringify(card.result, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MetaCardView({ card }: { card: MetaCard }) {
  if (card.variant === 'turn_start') {
    return (
      <div className="flex items-center gap-3 py-2 text-[11px] uppercase tracking-widest text-faint">
        <span className="h-px flex-1 bg-subtle" />
        <span>轮次 {card.iteration}</span>
        <span className="h-px flex-1 bg-subtle" />
      </div>
    );
  }
  if (card.variant === 'nudge_injected') {
    return (
      <div className="py-1 pl-2 text-[11px] italic text-faint">↳ 已注入催促</div>
    );
  }
  return (
    <div className="py-1 text-[11px] text-faint">
      stop_reason: {card.stopReason ?? 'null'}
    </div>
  );
}

function ErrorCardView({ card }: { card: ErrorCard }) {
  return (
    <div className="rounded-md border border-danger/40 bg-danger-subtle/30 px-4 py-3">
      <Label>错误</Label>
      <div className="mt-1 font-mono text-[13px] text-danger">{card.message}</div>
    </div>
  );
}
