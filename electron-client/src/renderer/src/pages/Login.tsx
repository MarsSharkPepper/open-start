/**
 * Login — 单列登录/注册表单。Segmented 切换登录/注册模式,内联显示服务端错误
 * (invalid_credentials / email_taken 等)。
 *
 * 视觉:Linear/Anthropic 极简风。Wordmark 居顶,输入框只有底线,提交按钮
 * 是 emerald 主色填充。
 */

import { useState } from 'react';
import { useAuth } from '../store/auth';

export function Login() {
  const auth = useAuth();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const r = mode === 'login'
        ? await auth.login(email, password)
        : await auth.register(email, password);
      if (!r.ok) setError(r.error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex h-screen w-screen items-center justify-center bg-base">
      <form onSubmit={submit} className="w-96">
        <header className="mb-8">
          <div className="text-sm font-semibold tracking-tight text-primary">open-context</div>
          <h1 className="mt-6 text-2xl font-semibold tracking-tight text-primary">
            {mode === 'login' ? '登录' : '创建账号'}
          </h1>
          <p className="mt-1.5 text-[13px] text-muted">
            登录以分析你的 agent 会话记录
          </p>
        </header>

        <div className="mb-6 flex gap-6 border-b border-subtle text-sm">
          {(['login', 'register'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              className={`-mb-px border-b-2 pb-2 transition-colors ${
                mode === m
                  ? 'border-accent text-primary'
                  : 'border-transparent text-muted hover:text-secondary'
              }`}
            >
              {m === 'login' ? '登录' : '注册'}
            </button>
          ))}
        </div>

        <label className="block mb-4">
          <span className="block text-[11px] uppercase tracking-widest text-muted">邮箱</span>
          <input
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1.5 w-full border-0 border-b border-subtle border-solid bg-transparent px-0 py-1.5 font-mono text-[13px] text-primary transition-colors placeholder:text-faint focus:border-accent focus:outline-none focus:ring-0"
            placeholder="you@example.com"
          />
        </label>

        <label className="block mb-6">
          <span className="block text-[11px] uppercase tracking-widest text-muted">密码</span>
          <input
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="mt-1.5 w-full border-0 border-b border-subtle border-solid bg-transparent px-0 py-1.5 font-mono text-[13px] text-primary transition-colors placeholder:text-faint focus:border-accent focus:outline-none focus:ring-0"
            placeholder="••••••••"
          />
        </label>

        {error && (
          <div className="mb-4 border-l-2 border-danger px-3 py-2 text-[13px] text-danger">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={busy}
          className="h-9 w-full rounded-sm bg-accent text-[13px] font-medium text-base transition-colors hover:bg-accent-hover disabled:bg-subtle disabled:text-faint"
        >
          {busy ? '…' : mode === 'login' ? '登录' : '创建账号'}
        </button>
      </form>
    </main>
  );
}
