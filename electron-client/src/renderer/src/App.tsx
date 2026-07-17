/**
 * App — top-level router. Initializes auth on mount, subscribes to agent
 * events, and switches between Login and Dashboard based on auth state.
 */

import { useEffect } from 'react';
import { useAuth } from './store/auth';
import { useAgent } from './store/agent';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';

export default function App() {
  const state = useAuth((s) => s.state);
  const init = useAuth((s) => s.init);
  const subscribeAgent = useAgent((s) => s.subscribe);

  // Bootstrap auth state on first paint.
  useEffect(() => {
    void init();
  }, [init]);

  // Subscribe to agent events on mount; unsubscribe on unmount. Empty deps —
  // we deliberately want this to fire exactly once for the lifetime of App.
  useEffect(() => {
    const unsub = subscribeAgent();
    return unsub;
  }, [subscribeAgent]);

  // Native 账户 menu → 登出 click lands here. Route through the same logout
  // path as the (now removed) in-Dashboard button so auth state stays single-
  // sourced in the zustand store.
  useEffect(() => {
    return window.oc.onMenuLogout(() => {
      void useAuth.getState().logout();
    });
  }, []);

  if (state.status === 'loading') {
    return (
      <main className="flex h-screen w-screen items-center justify-center bg-zinc-950 text-zinc-600">
        loading…
      </main>
    );
  }

  if (state.status === 'anonymous') {
    return <Login />;
  }

  return <Dashboard />;
}
