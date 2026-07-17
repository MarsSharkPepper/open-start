/**
 * ProcessFeed — 卡片流。单次 agent 运行产生的卡片在几十量级,不做虚拟列表。
 * 流式期间自动 stick 到底部。
 */

import { useEffect, useRef } from 'react';
import { useAgent } from '../store/agent';
import { CardView } from './cards';

export function ProcessFeed() {
  const cards = useAgent((s) => s.cards);
  const status = useAgent((s) => s.status);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const stickyRef = useRef(true);

  // 跟踪用户是否滚离底部
  useEffect(() => {
    const el = bottomRef.current?.parentElement;
    if (!el) return;
    const onScroll = () => {
      stickyRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  // 流式期间自动跟随
  useEffect(() => {
    if (stickyRef.current) {
      bottomRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [cards.length]);

  if (cards.length === 0 && status === 'idle') {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-muted">
        按下「开始分析」启动 agent
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto px-6 py-4">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        {cards.map((c, i) => (
          <CardView key={i} card={c} />
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
