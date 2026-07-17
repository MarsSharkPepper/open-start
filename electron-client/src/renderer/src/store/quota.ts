/**
 * Quota store. Polls /v1/quota/today on demand and after login. The QuotaBar
 * subscribes to `used` / `daily_token_limit`; failures leave the last-known
 * values intact so a transient outage doesn't blank the bar.
 */

import { create } from 'zustand';
import type { QuotaToday } from '../types';

interface QuotaStore {
  data: QuotaToday | null;
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
}

export const useQuota = create<QuotaStore>((set) => ({
  data: null,
  loading: false,
  error: null,

  async refresh() {
    set({ loading: true, error: null });
    const r = await window.oc.fetchQuota();
    if (r.ok) {
      set({ data: r.quota, loading: false });
    } else {
      set({ loading: false, error: r.error });
    }
  },
}));
