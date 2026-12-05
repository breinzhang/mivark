import { useLocale } from '../shared/i18n/react';
import { syncLocale, t } from '../shared/i18n/locale';
import { useEffect, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { hasInjectedBackend, invoke, isTauriRuntime } from '../shared/ipc';
import { isDirty, isTextDocument } from '../documents/model';
import { PROJECTS_KEY, useAppStore } from '../documents/store';
import { isFileError, isUpdateState, type RecentEntry } from '../shared/types';
import { describeFileError } from '../shared/errors';
import { fireOnce } from './actionDedup';

type UnlistenFn = () => void;

/**
 * Bridge Tauri events to the store. In browser/test mode this is a no-op;
 * the Playwright harness drives the store directly.
 */
export function useAppEvents(): void {
  const recentFiles = useAppStore((s) => s.recentFiles);
  const recentEnabled = useAppStore((s) => s.prefs.recentFilesEnabled);
  const projects = useAppStore((s) => s.projects);
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const workspaceDir = useAppStore((s) => s.workspaceDir);
  const hasSyncedDirty = useRef(false);
  const locale = useLocale();
  useEffect(() => {
    if (!isTauriRuntime() && !hasInjectedBackend()) return;
    const hasDirty = docs.some(
      (d) => isTextDocument(d) && !d.paged && isDirty(d) && !d.file?.path.startsWith('virtual:'),
    );
    if (!hasDirty && !hasSyncedDirty.current) return;
    const timer = window.setTimeout(() => {
      hasSyncedDirty.current = hasDirty;
      void useAppStore.getState().syncUnsavedSession();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [docs, activeId, workspaceDir]);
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
        void useAppStore.getState().checkForUpdate(false);
      }
      return stopStorage;
    }
    let disposed = false;
    const unlisten: UnlistenFn[] = [stopStorage];

    const listen = (event: string, handler: (payload: unknown) => void) => {
      return import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<unknown>(
            event,
            (e) => handler(e.payload),
            event === 'mivark://external-change' || event === 'mivark://update-state'
              ? undefined
              : {
                  target: { kind: 'WebviewWindow', label: getCurrentWindow().label },
                },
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

    // Rust marks the window ready during the drain. Register FIRST so events
    // delivered after that point cannot fall between buffering and listening.
    const label = getCurrentWindow().label;
    let receivedPaths = false;
    let opening = listen('mivark://open-paths', (payload) => {
      if (disposed || !Array.isArray(payload) || !payload.length) return;
      receivedPaths = true;
      opening = opening
        .then(() => useAppStore.getState().openLaunchPaths(payload as string[]))
        .catch(() => undefined);
    })
      .then(async () => {
        if (disposed) return;
        const folder = await invoke('take_pending_folder').catch(() => null);
        if (disposed) return;
        const paths = await invoke('take_pending_open_paths');
        if (disposed) return;
        const store = useAppStore.getState();
        if (folder) await store.switchFolder(folder);
        if (paths.length) {
          if (!folder && label === 'main') {
            await store.restoreUnsavedSession(() => !disposed);
            if (disposed) return;
          }
          await store.openLaunchPaths(paths);
        } else if (!folder && label === 'main' && !receivedPaths) {
          await store.restoreLastSession(() => !disposed && !receivedPaths);
        }
      })
      .catch(() => undefined);
    void listen('mivark://menu', (payload) => {
      const p = payload as { action?: string; recent?: RecentEntry; project?: string } | null;
      const action = p?.action;
      if (!action) return;
      if (action === 'open-recent' || action === 'open-project') {
        const store = useAppStore.getState();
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
      const { runMenuAction } = useAppStore.getState();
      // Same dedup window as the keydown channel (actionDedup.ts): an
      // accelerator delivered as both menu event and keydown fires once.
      const a = action as Parameters<typeof runMenuAction>[0];
      fireOnce(a, () => void runMenuAction(a));
    }).catch(() => undefined);

    void listen('mivark://update-state', (payload) => {
      if (!disposed && isUpdateState(payload)) {
        useAppStore.getState().setAppUpdate(payload);
      }
    })
      .then(() => {
        if (disposed) return;
        const store = useAppStore.getState();
        if (label === 'main') {
          void store.checkForUpdate(false);
        } else {
          void store.syncUpdateState();
        }
      })
      .catch(() => undefined);

    void listen('mivark://external-change', (payload) => {
      const p = payload as { path?: string } | null;
      if (p?.path) void useAppStore.getState().markExternalChange(p.path);
    }).catch(() => undefined);

    // Native close/quit request (window red X, Cmd+Q). The store flushes all
    // editors and protects unsaved edits before letting the close through.
    void listen('mivark://close-requested', () => {
      void useAppStore.getState().requestWindowClose();
    }).catch(() => undefined);

    // Drag & drop open (OS-level drop with real file paths). The drop itself
    // is explicit user intent, so the paths are authorized first (R06) —
    // otherwise open_document would reject them as NOT_AUTHORIZED.
    void listen('tauri://drag-drop', (payload) => {
      const p = payload as { paths?: string[] } | null;
      if (!p?.paths || p.paths.length === 0) return;
      void useAppStore
        .getState()
        .dropPaths(p.paths)
        .catch((e) => useAppStore.getState().pushToast(String(e)));
    }).catch(() => undefined);

    return () => {
      disposed = true;
      for (const off of unlisten) off();
    };
  }, []);
}
