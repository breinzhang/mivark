import { useEffect } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauriRuntime } from '../shared/ipc';
import { useAppStore } from '../documents/store';
import type { Prefs } from '../documents/store';
import { fireOnce } from './actionDedup';

type UnlistenFn = () => void;

/**
 * Bridge Tauri events to the store. In browser/test mode this is a no-op;
 * the Playwright harness drives the store directly.
 */
export function useAppEvents(): void {
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    const unlisten: UnlistenFn[] = [];

    void import('../shared/ipc')
      .then(({ invoke }) => invoke('take_pending_folder'))
      .then((path) => {
        if (path) useAppStore.getState().switchFolder(path);
      })
      .catch(() => undefined);

    const listen = (event: string, handler: (payload: unknown) => void) => {
      return import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen<unknown>(
            event,
            (e) => handler(e.payload),
            event === 'mivark://external-change'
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
          if (!disposed) useAppStore.getState().pushToast(`事件监听失败:${String(error)}`);
          throw error;
        });
    };

    // Rust marks the window ready during the drain. Register FIRST so events
    // delivered after that point cannot fall between buffering and listening.
    void listen('mivark://open-paths', (payload) => {
      if (Array.isArray(payload)) void useAppStore.getState().openPaths(payload as string[]);
    })
      .then(async () => {
        if (disposed) return;
        const { invoke } = await import('../shared/ipc');
        if (disposed) return;
        const paths = await invoke('take_pending_open_paths');
        if (!disposed && paths.length) await useAppStore.getState().openPaths(paths);
      })
      .catch(() => undefined);
    void listen('mivark://menu', (payload) => {
      const p = payload as { action?: string } | null;
      const action = p?.action;
      if (!action) return;
      // Theme entries act on prefs only (no document interaction), so they are
      // handled here instead of runMenuAction's document switch.
      if (action === 'theme-light' || action === 'theme-dark' || action === 'theme-system') {
        const theme = action.slice('theme-'.length) as Prefs['theme'];
        useAppStore.getState().updatePrefs({ theme });
        return;
      }
      const { runMenuAction } = useAppStore.getState();
      // Same dedup window as the keydown channel (actionDedup.ts): an
      // accelerator delivered as both menu event and keydown fires once.
      const a = action as Parameters<typeof runMenuAction>[0];
      fireOnce(a, () => void runMenuAction(a));
    }).catch(() => undefined);

    // A theme change in another window (menu is routed to the focused window)
    // lands in shared localStorage; keep this window's prefs in sync.
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'mivark.prefs') useAppStore.getState().syncPrefsFromStorage();
    };
    window.addEventListener('storage', onStorage);
    unlisten.push(() => window.removeEventListener('storage', onStorage));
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
