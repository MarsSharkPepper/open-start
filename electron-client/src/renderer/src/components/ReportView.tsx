/**
 * ReportView — 渲染 agent 提交的 per-project narratives + 全局聚合。
 * 数据来自 agent store(submit_narrative / submit_aggregate tool_result)。
 */

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { useAgent } from '../store/agent';

export function ReportView() {
  const narratives = useAgent((s) => s.narratives);
  const aggregate = useAgent((s) => s.aggregate);

  if (narratives.length === 0 && aggregate === null) {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-muted">
        agent 提交叙事后会出现在这里
      </div>
    );
  }

  const md = renderMarkdown(narratives, aggregate);
  return (
    <div className="h-full overflow-y-auto px-6 py-4">
      <article className="prose-oc mx-auto max-w-3xl">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
        >
          {md}
        </ReactMarkdown>
      </article>
    </div>
  );
}

function renderMarkdown(
  narratives: ReturnType<typeof useAgent.getState>['narratives'],
  aggregate: ReturnType<typeof useAgent.getState>['aggregate'],
): string {
  const out: string[] = [];
  for (const n of narratives) {
    out.push(`## ${n.source} · ${n.project}`);
    out.push('');
    out.push(`**层级:** ${n.tier}`);
    out.push('');
    if (n.tier_evidence) {
      out.push(`> ${n.tier_evidence}`);
      out.push('');
    }
    if (n.persona.length) {
      out.push(`**画像:** ${n.persona.join(' · ')}`);
      out.push('');
    }
    if (n.strengths.length) {
      out.push('### 优势');
      for (const s of n.strengths) out.push(`- ${s}`);
      out.push('');
    }
    if (n.weaknesses.length) {
      out.push('### 短板');
      for (const s of n.weaknesses) out.push(`- ${s}`);
      out.push('');
    }
    if (n.usage_tips.length) {
      out.push('### 使用建议');
      for (const s of n.usage_tips) out.push(`- ${s}`);
      out.push('');
    }
    if (n.growth_advice.length) {
      out.push('### 成长建议');
      for (const s of n.growth_advice) out.push(`- ${s}`);
      out.push('');
    }
    out.push('---');
    out.push('');
  }

  if (aggregate) {
    out.push('## 聚合');
    out.push('');
    if (aggregate.cross_project_patterns.length) {
      out.push('### 跨项目模式');
      for (const s of aggregate.cross_project_patterns) out.push(`- ${s}`);
      out.push('');
    }
    if (aggregate.growth_advice.length) {
      out.push('### 成长建议');
      for (const s of aggregate.growth_advice) out.push(`- ${s}`);
      out.push('');
    }
  }
  return out.join('\n');
}
