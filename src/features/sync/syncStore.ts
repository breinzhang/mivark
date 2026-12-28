import { create } from 'zustand';
import { useSyncExternalStore } from 'react';

import { syncApi } from './syncApi';
import type {
  SyncStatusEvent,
  ProjectSyncStatus,
  SyncConfigView,
  SyncConfirmRequest,
} from './syncApi';

export interface SyncStore {
  rulesProject: string | null;
  openRuleRoots: Record<string, boolean>;
  config: SyncConfigView | null;
  /** By project root. */
  statuses: Record<string, ProjectSyncStatus>;
  pendingConfirm: SyncConfirmRequest | null;
  pendingConfirms: SyncConfirmRequest[];
  loading: boolean;
  error: boolean;
  refreshConfig: () => Promise<void>;
  refreshStatus: (root: string) => Promise<void>;
  applyConfig: (config: SyncConfigView) => void;
  applyStatus: (status: SyncStatusEvent) => void;
  setConfirm: (request: SyncConfirmRequest) => void;
  clearConfirm: (jobId: string) => void;
  refreshConfirms: () => Promise<void>;
  toggleRuleRoot: (root: string) => void;
  requestRules: (root: string) => void;
  clearOpenRuleRoots: () => void;
}

export const useSyncStore = create<SyncStore>((set, get) => ({
  rulesProject: null,
  openRuleRoots: {},
  config: null,
  statuses: {},
  pendingConfirm: null,
  pendingConfirms: [],
  loading: false,
  error: false,
  refreshConfig: async () => {
    set({ loading: true, error: false });
    try {
      const previous = get().config;
      const config = await syncApi.getConfig();
      if (get().config === previous) get().applyConfig(config);
    } catch {
      set({ error: true });
    } finally {
      set({ loading: false });
    }
  },
  refreshStatus: async (root) => {
    try {
      const previous = get().statuses[root];
      const status = await syncApi.status(root);
      if (get().statuses[root] !== previous) return;
      set((state) => ({ statuses: { ...state.statuses, [status.root]: status } }));
    } catch {
      set({ error: true });
    }
  },
  applyConfig: (config) => set({ config }),
  applyStatus: (status) => {
    set((state) => {
      const pendingConfirms = state.pendingConfirms.filter(
        (request) =>
          request.root !== status.root ||
          request.sourceId !== status.sourceId ||
          status.state === 'awaitingConfirm',
      );
      return {
        statuses: {
          ...state.statuses,
          [status.root]: {
            ...status,
            lastRun: status.lastRun ?? state.statuses[status.root]?.lastRun ?? null,
            lastError: status.lastError ?? null,
            rerun: false,
          },
        },
        pendingConfirms,
        pendingConfirm: pendingConfirms[0] ?? null,
      };
    });
  },
  setConfirm: (request) =>
    set((state) => {
      const pendingConfirms = [
        ...state.pendingConfirms.filter((item) => item.jobId !== request.jobId),
        request,
      ];
      return { pendingConfirms, pendingConfirm: pendingConfirms[0] };
    }),
  clearConfirm: (jobId) =>
    set((state) => {
      const pendingConfirms = state.pendingConfirms.filter((item) => item.jobId !== jobId);
      return { pendingConfirms, pendingConfirm: pendingConfirms[0] ?? null };
    }),
  refreshConfirms: async () => {
    const previous = get().pendingConfirms;
    const requests = await syncApi.pendingConfirms();
    set((state) => {
      const pendingConfirms = [
        ...state.pendingConfirms.filter(
          (item) =>
            !previous.includes(item) || requests.some((request) => request.jobId === item.jobId),
        ),
      ];
      for (const request of requests) {
        if (
          !previous.some((item) => item.jobId === request.jobId) &&
          !pendingConfirms.some((item) => item.jobId === request.jobId)
        )
          pendingConfirms.push(request);
      }
      return { pendingConfirms, pendingConfirm: pendingConfirms[0] ?? null };
    });
  },
  toggleRuleRoot: (root) =>
    set((state) => ({
      openRuleRoots: { ...state.openRuleRoots, [root]: !state.openRuleRoots[root] },
    })),
  requestRules: (root) =>
    set((state) => ({
      rulesProject: root,
      openRuleRoots: { ...state.openRuleRoots, [root]: true },
    })),
  clearOpenRuleRoots: () => set({ openRuleRoots: {}, rulesProject: null }),
}));

export function shouldShowConfirm(request: SyncConfirmRequest | null, root: string | null) {
  return (
    !!request && (request.root === root || (typeof document !== 'undefined' && document.hasFocus()))
  );
}

export function subscribeFocus(notify: () => void) {
  window.addEventListener('focus', notify);
  window.addEventListener('blur', notify);
  return () => {
    window.removeEventListener('focus', notify);
    window.removeEventListener('blur', notify);
  };
}

export function useSyncConfirmVisible(root: string | null) {
  const request = useSyncStore((state) => state.pendingConfirm);
  return useSyncExternalStore(subscribeFocus, () => shouldShowConfirm(request, root));
}
