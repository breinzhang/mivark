import { create } from 'zustand';

import { syncApi } from './syncApi';
import type {
  SyncStatusEvent,
  ProjectSyncStatus,
  SyncConfigView,
  SyncConfirmRequest,
} from './syncApi';

export interface SyncStore {
  config: SyncConfigView | null;
  /** By project root. */
  statuses: Record<string, ProjectSyncStatus>;
  pendingConfirm: SyncConfirmRequest | null;
  loading: boolean;
  error: boolean;
  refreshConfig: () => Promise<void>;
  refreshStatus: (root: string) => Promise<void>;
  applyConfig: (config: SyncConfigView) => void;
  applyStatus: (status: SyncStatusEvent) => void;
  setConfirm: (request: SyncConfirmRequest) => void;
  clearConfirm: () => void;
}

export const useSyncStore = create<SyncStore>((set, get) => ({
  config: null,
  statuses: {},
  pendingConfirm: null,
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
    const { pendingConfirm } = get();
    const clears =
      pendingConfirm?.root === status.root &&
      pendingConfirm.sourceId === status.sourceId &&
      status.state !== 'awaitingConfirm';
    set((state) => ({
      statuses: {
        ...state.statuses,
        [status.root]: {
          ...status,
          lastRun: status.lastRun ?? state.statuses[status.root]?.lastRun ?? null,
          lastError: status.lastError ?? null,
          rerun: false,
        },
      },
      ...(clears && { pendingConfirm: null }),
    }));
  },
  setConfirm: (request) => set({ pendingConfirm: request }),
  clearConfirm: () => set({ pendingConfirm: null }),
}));

export function shouldShowConfirm(request: SyncConfirmRequest | null, root: string | null) {
  return (
    !!request && (request.root === root || (typeof document !== 'undefined' && document.hasFocus()))
  );
}
