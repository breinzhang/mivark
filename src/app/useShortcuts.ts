import { useEffect } from 'react';
import {
  SETTINGS_TAB_ID,
  getActivePaneIndex,
  getPaneStates,
  hasBlockingDialog,
  orderedPaneTabIds,
  updateLocksEditing,
  useAppStore,
} from '../documents/store';
import { fireOnce } from './actionDedup';
import { closeActiveDocumentSearch, requestDocumentSearch } from '../features/search/searchRouting';
import { getWindowChromeMode, toggleWindowFullscreen } from './windowChrome';

// Keep the default browser behavior for editing keys such as Cmd/Ctrl+A or Z.
const blockedKeys = new Set([
  'p',
  'n',
  'o',
  's',
  'w',
  'q',
  ',',
  'f',
  'h',
  '=',
  '+',
  '-',
  '0',
  '\\',
]);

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
      if (updateLocksEditing(store.appUpdate)) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const customWindowsChrome = getWindowChromeMode() === 'windows';
      if (hasBlockingDialog(store)) {
        foldChordAt = 0;
        if (store.markdownPrint && key === 'escape' && !e.isComposing) {
          e.preventDefault();
          store.closeMarkdownPrint();
          return;
        }
        if (
          !e.isComposing &&
          ((mod &&
            (blockedKeys.has(key) ||
              (e.ctrlKey && key === 'tab') ||
              (e.shiftKey && key === 'e'))) ||
            (e.altKey && key === 'f4') ||
            (customWindowsChrome && key === 'f11'))
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        e.target instanceof Element &&
        ((['f', 'n', 'p'].includes(key) && e.target.closest('.cm-vimMode .cm-content')) ||
          (['o', 'w'].includes(key) &&
            e.target.closest('.cm-editor:has(.cm-vim-panel) .cm-content')))
      )
        return;
      if (customWindowsChrome && !mod && !e.altKey && !e.shiftKey && key === 'f11') {
        if (e.isComposing) return;
        e.preventDefault();
        if (!e.repeat) fireOnce('toggle-fullscreen', () => void toggleWindowFullscreen());
        return;
      }
      if (mod && !(e.metaKey && e.ctrlKey) && !e.altKey && !e.shiftKey && key === 'p') {
        if (e.isComposing) return;
        e.preventDefault();
        if (!e.repeat) fireOnce('quick-open', () => void store.runMenuAction('quick-open'));
        return;
      }
      const activeId = store.activeId;
      if (
        key === 'escape' &&
        !e.isComposing &&
        !document.activeElement?.closest('input, textarea, select, [contenteditable="true"]') &&
        closeActiveDocumentSearch()
      ) {
        e.preventDefault();
        return;
      }
      // Ctrl+Tab (and Ctrl+Shift+Tab) cycles tabs in the active pane. Must be
      // checked BEFORE the mod branch: mod includes ctrlKey, so the old
      // placement below `if (!mod)` was unreachable dead code (R10).
      if (e.key === 'Tab' && e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const step = e.shiftKey ? -1 : 1;
        fireOnce(step < 0 ? 'prev-tab' : 'next-tab', () => {
          const paneIndex = getActivePaneIndex(store);
          const pane = getPaneStates(store)[paneIndex];
          if (!pane) return;
          const tabs = orderedPaneTabIds(store.docs, pane);
          if (tabs.length < 2) return;
          const current = tabs.indexOf(pane.activeId);
          const next = (current + step + tabs.length) % tabs.length;
          store.activate(tabs[next] ?? null, paneIndex);
        });
        return;
      }
      if (!mod) {
        return;
      }
      if (e.metaKey && e.ctrlKey) return;
      if (e.altKey) {
        if (customWindowsChrome && !e.shiftKey && key === 'o') {
          if (e.isComposing) return;
          e.preventDefault();
          if (!e.repeat) fireOnce('open-folder', () => void store.runMenuAction('open-folder'));
        } else if (customWindowsChrome && !e.shiftKey && key === 's') {
          if (e.isComposing) return;
          e.preventDefault();
          if (!e.repeat) fireOnce('save-all', () => void store.runMenuAction('save-all'));
        }
        return;
      }
      if (key === 'n' && e.shiftKey) {
        if (!customWindowsChrome || e.isComposing) return;
        e.preventDefault();
        if (!e.repeat) fireOnce('new-window', () => void store.runMenuAction('new-window'));
        return;
      }
      if (key === 'k' && (e.target as Element)?.closest('.raw-viewer')) {
        foldChordAt = Date.now();
        return;
      }
      if ((key === '0' || key === 'j') && Date.now() - foldChordAt < 1500) {
        foldChordAt = 0;
        return;
      }
      if (key === 'e' && e.shiftKey) {
        if ((!store.workspaceDir && !store.explorerReveal) || e.isComposing) return;
        e.preventDefault();
        if (!e.repeat) fireOnce('toggle-sidebar', () => void store.runMenuAction('toggle-sidebar'));
      } else if (key === ',') {
        e.preventDefault();
        fireOnce('settings', () => void store.runMenuAction('settings'));
      } else if (['=', '+', '-', '0'].includes(key)) {
        e.preventDefault();
        store.updatePrefs({
          fontSize: key === '0' ? 16 : store.prefs.fontSize + (key === '-' ? -1 : 1),
        });
      } else if (key === 'f' || key === 'h') {
        if (e.shiftKey) {
          if ((!store.workspaceDir && !store.explorerReveal) || e.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) {
            if (key === 'f') {
              fireOnce('search-in-folder', () => void store.runMenuAction('search-in-folder'));
            } else {
              fireOnce('replace-in-folder', () =>
                store.openFolderSearch({ source: 'shortcut', focusTarget: 'replace' }),
              );
            }
          }
          return;
        }
        const doc = store.docs.find((entry) => entry.id === activeId);
        if (key === 'h' && doc?.kind === 'json' && doc.jsonMode === 'visual' && !doc.paged) {
          requestDocumentSearch(true, 'raw');
          store.setJsonMode(doc.id, 'raw');
        } else if (!requestDocumentSearch(key === 'h')) return;
        e.preventDefault();
        e.stopPropagation();
      } else if (key === 's' && !e.shiftKey) {
        e.preventDefault();
        fireOnce('save', () => void store.runMenuAction('save'));
      } else if (key === 's' && e.shiftKey) {
        e.preventDefault();
        fireOnce('save-as', () => void store.runMenuAction('save-as'));
      } else if (key === 'o') {
        e.preventDefault();
        fireOnce('open', () => void store.runMenuAction('open'));
      } else if (key === 'n') {
        e.preventDefault();
        fireOnce('new', () => void store.runMenuAction('new'));
      } else if (key === 'w') {
        e.preventDefault();
        fireOnce('close-tab', () => void store.runMenuAction('close-tab'));
      } else if (key === '\\' && !e.shiftKey) {
        if (!activeId || activeId === SETTINGS_TAB_ID || e.isComposing) return;
        e.preventDefault();
        if (!e.repeat) fireOnce('split-right', () => void store.runMenuAction('split-right'));
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () =>
      window.removeEventListener('keydown', onKey, { capture: true } as EventListenerOptions);
  }, []);
}
