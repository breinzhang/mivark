import { useLocale } from '../shared/i18n/react';
import { syncLocale, t } from '../shared/i18n/locale';
import { useEffect, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { draftsSupported, hasInjectedBackend, invoke, isTauriRuntime } from '../shared/ipc';
import { isDirty, isTextDocument } from '../documents/model';
import { PROJECTS_KEY, useAppStore } from '../documents/store';
import { isFileError, type RecentEntry } from '../shared/types';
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
    // The native draft store handles periodic checkpoints. Hot Exit still
    // writes the session and tab layout on an explicit window close.
    if (draftsSupported() || (!isTauriRuntime() && !hasInjectedBackend())) return;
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
    if (!isTauriRuntime()) return stopStorage;
    let disposed = false;
    const unlisten: UnlistenFn[] = [stopStorage];

    const listen = (event: string, handler: (payload: unknown) => void) => {
      return import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<unknown>(
            event,
            (e) => {
              if (!disposed) handler(e.payload);
            },
            {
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

    const externalChanges = listen('mivark://external-change', (payload) => {
      const p = payload as { path?: string } | null;
      if (p?.path) void useAppStore.getState().markExternalChange(p.path);
    }).catch(() => undefined);

    const label = getCurrentWindow().label;
    let receivedOpenSignal = false;
    const drainOpenBatches = async (initial: boolean) => {
      if (disposed) return;
      const store = useAppStore.getState();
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
      if (initial && label === 'main' && !disposed)
        await store.loadRecovery('when-available', () => !disposed);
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
        await externalChanges;
        await drainOpenBatches(true);
      })
      .catch(reportOpenFailure);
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
        if (entry && (entry.directory || store.modal?.kind !== 'quick-open')) {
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
