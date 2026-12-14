import { useSyncStore } from '../features/sync/syncStore';
import {
  SYNC_CONFIG_EVENT,
  SYNC_STATUS_EVENT,
  SYNC_CONFIRM_EVENT,
  type SyncConfigView,
  type SyncStatusEvent,
  type SyncConfirmRequest,
} from '../features/sync/syncApi';
import { useLocale } from '../shared/i18n/react';
import { syncLocale, t } from '../shared/i18n/locale';
import { useEffect } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { hasInjectedBackend, invoke, isTauriRuntime } from '../shared/ipc';
import {
  hasBlockingDialog,
  PROJECTS_KEY,
  updateLocksEditing,
  useAppStore,
} from '../documents/store';
import { isFileError, isUpdateConfig, isUpdateState, type RecentEntry } from '../shared/types';
import { describeFileError } from '../shared/errors';
import { fireOnce } from './actionDedup';

type UnlistenFn = () => void;

/**
 * Bridge Tauri events to the store. The browser test backend can simulate
 * the startup update check without registering native listeners.
 */
export function useAppEvents(): void {
  const recentFiles = useAppStore((s) => s.recentFiles);
  const recentEnabled = useAppStore((s) => s.prefs.recentFilesEnabled);
  const projects = useAppStore((s) => s.projects);
  const locale = useLocale();
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invoke('sync_app_menu', {
      locale,
      entries: recentEnabled ? recentFiles : [],
      projects,
    }).catch(console.error);
  }, [locale, recentFiles, recentEnabled, projects]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      syncLocale(e);
      if (e.key === 'mivark.prefs') useAppStore.getState().syncPrefsFromStorage();
      if (e.key === 'mivark.recentFiles') useAppStore.getState().syncRecentFiles();
      if (e.key === PROJECTS_KEY) useAppStore.getState().syncProjects();
    };
    window.addEventListener('storage', onStorage);
    const stopStorage = () => window.removeEventListener('storage', onStorage);
    if (!isTauriRuntime()) {
      if (hasInjectedBackend()) {
        void useSyncStore.getState().refreshConfig();
        void useAppStore.getState().initializeUpdateConfig(true);
      }
      return stopStorage;
    }
    let disposed = false;
    const label = getCurrentWindow().label;
    const unlisten: UnlistenFn[] = [stopStorage];

    const listen = (
      event: string,
      handler: (payload: unknown) => void,
      scope: 'window' | 'app' = 'window',
    ) => {
      return import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<unknown>(
            event,
            (e) => {
              if (!disposed) handler(e.payload);
            },
            scope === 'app' ? undefined : { target: { kind: 'WebviewWindow', label } },
          ).then((off) => {
            if (disposed) off();
            else unlisten.push(off);
          }),
        )
        .catch((error: unknown) => {
          if (!disposed)
            useAppStore.getState().pushToast(t('eventListenerFailed', { error: String(error) }));
          throw error;
        });
    };

    const sync = useSyncStore.getState();
    const syncReady = Promise.allSettled([
      listen(SYNC_CONFIG_EVENT, (p) => sync.applyConfig(p as SyncConfigView), 'app'),
      listen(SYNC_STATUS_EVENT, (p) => sync.applyStatus(p as SyncStatusEvent), 'app'),
      listen(SYNC_CONFIRM_EVENT, (p) => sync.setConfirm(p as SyncConfirmRequest), 'app'),
    ]).then(() => {
      if (!disposed) {
        void sync.refreshConfig();
        void sync.refreshConfirms().catch(() => undefined);
      }
    });
    const externalChanges = listen('mivark://external-change', (payload) => {
      const p = payload as { path?: string } | null;
      if (p?.path) void useAppStore.getState().markExternalChange(p.path);
    }).catch(() => undefined);

    let receivedOpenSignal = false;
    let deferredOpen = false;
    const drainOpenBatches = async (initial: boolean) => {
      if (disposed) return;
      const store = useAppStore.getState();
      if (!initial && updateLocksEditing(store.appUpdate)) {
        deferredOpen = true;
        return;
      }
      deferredOpen = false;
      const folder = initial ? await invoke('take_pending_folder').catch(() => null) : null;
      if (disposed) return;
      const batches = await invoke('take_pending_open_paths');
      if (disposed) return;
      if (folder) {
        await store.switchFolder(folder);
      } else if (initial && label === 'main') {
        // A startup request supersedes the last-open path. Hot Exit still
        // restores unsaved tabs, including when a wake-up arrives mid-restore.
        await store.restoreLastSession(
          () => !disposed,
          () => !batches.length && !receivedOpenSignal,
        );
      }
      if (disposed) return;
      if (batches.length) await store.openNativeBatches(batches);
    };
    const reportOpenFailure = (error: unknown) => {
      if (disposed) return;
      const message = isFileError(error) ? describeFileError(error) : String(error);
      useAppStore.getState().pushToast(t('openFailed', { error: message }));
    };

    // Register before the first drain. Both cold and live requests come from
    // the same native queue, and notifications carry no paths.
    let opening = listen('mivark://open-paths', () => {
      receivedOpenSignal = true;
      opening = opening.then(() => drainOpenBatches(false)).catch(reportOpenFailure);
    })
      .then(async () => {
        await Promise.all([externalChanges, syncReady]);
        await drainOpenBatches(true);
      })
      .catch(reportOpenFailure);
    void listen('mivark://menu', (payload) => {
      const p = payload as { action?: string; recent?: RecentEntry; project?: string } | null;
      const action = p?.action;
      const store = useAppStore.getState();
      if (!action || hasBlockingDialog(store) || updateLocksEditing(store.appUpdate)) return;
      if (action === 'open-recent' || action === 'open-project') {
        const recent = p?.recent;
        const project = p?.project;
        const entry =
          action === 'open-project'
            ? typeof project === 'string' && store.projects.includes(project)
              ? { path: project, directory: true }
              : undefined
            : recent && store.prefs.recentFilesEnabled
              ? store.recentFiles.find(
                  (item) => item.path === recent.path && item.directory === recent.directory,
                )
              : undefined;
        if (entry) {
          void fireOnce(`${action}:${entry.path}`, () =>
            store.openRecent(entry).catch((error: unknown) =>
              store.pushToast(
                t('openFailed', {
                  error: isFileError(error) ? describeFileError(error) : String(error),
                }),
              ),
            ),
          );
        }
        return;
      }
      const { runMenuAction } = store;
      // Same dedup window as the keydown channel (actionDedup.ts): an
      // accelerator delivered as both menu event and keydown fires once.
      const a = action as Parameters<typeof runMenuAction>[0];
      fireOnce(a, () => void runMenuAction(a));
    }).catch(() => undefined);

    void Promise.all([
      listen(
        'mivark://update-state',
        (payload) => {
          if (!isUpdateState(payload)) return;
          useAppStore.getState().setAppUpdate(payload);
          if (deferredOpen && !updateLocksEditing(useAppStore.getState().appUpdate)) {
            opening = opening.then(() => drainOpenBatches(false)).catch(reportOpenFailure);
          }
        },
        'app',
      ),
      listen(
        'mivark://update-config',
        (payload) => {
          if (isUpdateConfig(payload)) useAppStore.getState().setUpdateConfigSnapshot(payload);
        },
        'app',
      ),
    ])
      .then(() => {
        if (disposed) return;
        void useAppStore.getState().initializeUpdateConfig(label === 'main');
      })
      .catch(() => undefined);

    // Native close/quit request (window red X, Cmd+Q). Hot Exit persists
    // unsaved tabs before letting the native close through.
    void listen('mivark://close-requested', () => {
      void useAppStore.getState().requestWindowClose();
    }).catch(() => undefined);

    return () => {
      disposed = true;
      for (const off of unlisten) off();
    };
  }, []);
}
