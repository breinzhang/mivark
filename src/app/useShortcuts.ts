import { useEffect } from 'react';
import { useAppStore } from '../documents/store';
import { invoke } from '../shared/ipc';
import { fireOnce } from './actionDedup';

/**
 * Global keyboard shortcuts (01-PRODUCT-SPEC §3.2). fireOnce shares its dedup
 * window with the native-menu event channel (see actionDedup.ts), so an
 * accelerator arriving as both a menu event and a keydown runs once.
 */
export function useShortcuts(): void {
  useEffect(() => {
    let foldChordAt = 0;
    const onKey = (e: KeyboardEvent) => {
      const store = useAppStore.getState();
      const mod = e.metaKey || e.ctrlKey;
      const activeId = store.activeId;
      // Ctrl+Tab cycles tabs (both platforms per spec). Must be checked
      // BEFORE the mod branch: mod includes ctrlKey, so the old placement
      // below `if (!mod)` was unreachable dead code (R10).
      if (e.key === 'Tab' && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        fireOnce('next-tab', () => {
          const tabs = [
            ...store.docs.filter((doc) => doc.pinned).map((doc) => doc.id),
            ...(store.welcomeTabOpen ? [null] : []),
            ...store.docs.filter((doc) => !doc.pinned).map((doc) => doc.id),
          ];
          if (tabs.length < 2) return;
          store.activate(tabs[(tabs.indexOf(activeId) + 1) % tabs.length] ?? null);
        });
        return;
      }
      if (!mod) {
        return;
      }
      const key = e.key.toLowerCase();
      // These are distinct native commands (new window, open folder, save all,
      // fullscreen), not variants of the simple webview fallback shortcuts.
      if (e.altKey || (e.metaKey && e.ctrlKey) || (key === 'n' && e.shiftKey)) return;
      if (key === 'k' && (e.target as Element)?.closest('.raw-viewer')) {
        foldChordAt = Date.now();
        return;
      }
      if ((key === '0' || key === 'j') && Date.now() - foldChordAt < 1500) {
        foldChordAt = 0;
        return;
      }
      if (key === ',') {
        e.preventDefault();
        useAppStore.setState({ settingsOpen: true });
      } else if (['=', '+', '-', '0'].includes(key)) {
        e.preventDefault();
        store.updatePrefs({
          fontSize: key === '0' ? 16 : store.prefs.fontSize + (key === '-' ? -1 : 1),
        });
      } else if ((key === 'f' || key === 'h') && !store.settingsOpen && !store.modal) {
        const doc = store.docs.find((d) => d.id === activeId);
        if (!doc || doc.paged || (doc.kind !== 'markdown' && doc.kind !== 'json')) return;
        e.preventDefault();
        e.stopPropagation();
        if (doc.kind === 'markdown' && doc.mode !== 'split') store.setMode(doc.id, 'source');
        if (doc.kind === 'json') store.setJsonMode(doc.id, 'raw');
        useAppStore.setState({ searchRequest: store.searchRequest + 1 });
      } else if (key === 's' && !e.shiftKey) {
        e.preventDefault();
        if (activeId) void fireOnce('save', () => void store.save(activeId));
      } else if (key === 's' && e.shiftKey) {
        e.preventDefault();
        if (activeId) void fireOnce('save-as', () => void store.saveAs(activeId));
      } else if (key === 'o') {
        e.preventDefault();
        void fireOnce('open', async () => {
          const paths = await invoke('pick_open_files');
          await store.openPaths(paths as string[]);
        });
      } else if (key === 'n') {
        e.preventDefault();
        fireOnce('new', () => store.openNewMarkdown());
      } else if (key === 'w') {
        e.preventDefault();
        fireOnce('close-tab', () => void store.runMenuAction('close-tab'));
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () =>
      window.removeEventListener('keydown', onKey, { capture: true } as EventListenerOptions);
  }, []);
}
