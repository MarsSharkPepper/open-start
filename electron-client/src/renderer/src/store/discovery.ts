/**
 * Discovery store — wraps `window.oc.discoverTranscripts()` for the Sidebar.
 */

import { create } from 'zustand';
import type { DiscoveredSource } from '../types';

interface DiscoveryStore {
  sources: DiscoveredSource[];
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
}

export const useDiscovery = create<DiscoveryStore>((set) => ({
  sources: [],
  loading: false,
  error: null,

  async refresh() {
    set({ loading: true, error: null });
    const r = await window.oc.discoverTranscripts();
    if (r.ok) {
      set({ sources: r.sources, loading: false });
    } else {
      set({ loading: false, error: r.error });
    }
  },
}));
