import { SyncConfirmDialog } from '../features/sync/SyncConfirmDialog';
import { useSyncConfirmVisible } from '../features/sync/syncStore';
import { isUpdateState, type UpdateState } from '../shared/types';
import { describeGuardBanner } from '../documents/model';
import { describeGuardReasons } from '../features/markdown/guard';
import { t } from '../shared/i18n/locale';
import { translate } from '../shared/i18n/messages';
import { useLocale } from '../shared/i18n/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  SETTINGS_TAB_ID,
  hasBlockingDialog,
  updateLocksEditing,
  useAppStore,
} from '../documents/store';
import { flushDoc as flushEditor } from '../documents/editorRegistry';
import { DocumentPanes } from './DocumentPanes';
import Explorer from './Explorer';
import { FolderSearch } from './FolderSearch';
import { StatusBar } from './StatusBar';
import { TitleBar } from './TitleBar';
import { Modals, Toasts } from './Overlays';
import { useShortcuts } from './useShortcuts';
import { useAppEvents } from './useAppEvents';
import { useDocumentPreferences } from './Settings';
import { useTheme } from './theme';
import { MarkdownPrintPreview } from '../features/markdown/MarkdownPrintPreview';

export default function App(): React.ReactElement {
  const locale = useLocale();
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const explorerRoot = useAppStore((s) => s.explorerReveal?.root ?? s.workspaceDir);
  const folderSearch = useAppStore((s) => s.folderSearch);
  const openFolderSearch = useAppStore((s) => s.openFolderSearch);
  const closeFolderSearch = useAppStore((s) => s.closeFolderSearch);
  const split = useAppStore((s) => s.split !== null);
  const openPaths = useAppStore((s) => s.openPaths);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const activeId = useAppStore((s) => s.activeId);
  const activeDoc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId) ?? null);
  const [productName, setProductName] = useState('Mivark');

  const appDialogOpen = useAppStore(hasBlockingDialog);
  const syncDialogOpen = useSyncConfirmVisible(useAppStore((s) => s.workspaceDir));
  const dialogOpen = appDialogOpen || syncDialogOpen;
  const update = useAppStore((state) => state.appUpdate);
  const updateLocked = updateLocksEditing(update);
  const markdownPrint = useAppStore((s) => s.markdownPrint);
  const closeMarkdownPrint = useAppStore((s) => s.closeMarkdownPrint);
  const wasDialogOpen = useRef(false);
  const wasPrintOpen = useRef(false);
  const shell = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!updateLocked) return;
    const dialogs = Array.from(
      document.querySelectorAll<HTMLDialogElement>('dialog[open]:not([inert])'),
    );
    for (const dialog of dialogs) dialog.inert = true;
    return () => {
      for (const dialog of dialogs) dialog.inert = false;
    };
  }, [updateLocked]);

  useLayoutEffect(() => {
    if (update.status === 'preparing' && typeof update.installationId === 'number') {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      void useAppStore.getState().prepareUpdateWindow(update.installationId);
    }
  }, [update.status, update.installationId]);

  useLayoutEffect(() => {
    if (wasDialogOpen.current && !dialogOpen && document.activeElement === document.body) {
      // Native dialog restores the invoker if it still exists. Closing a tab or
      // reloading a document can remove it while the dialog is open.
      const fallback =
        (wasPrintOpen.current
          ? shell.current?.querySelector<HTMLElement>('[data-testid="markdown-print"]')
          : null) ??
        shell.current?.querySelector<HTMLElement>(
          '[data-active-pane="true"] [contenteditable="true"]',
        ) ??
        shell.current?.querySelector<HTMLElement>(
          '[data-active-pane="true"] [role="tab"][aria-selected="true"]',
        ) ??
        shell.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
        shell.current?.querySelector('main');
      fallback?.focus();
    }
    wasDialogOpen.current = dialogOpen;
    wasPrintOpen.current = !!markdownPrint;
  }, [dialogOpen, markdownPrint]);

  useTheme();
  useDocumentPreferences();
  useShortcuts();
  useAppEvents();

  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return;
    let active = true;
    void import('@tauri-apps/api/app')
      .then(({ getName }) => getName())
      .then((name) => {
        if (active && typeof name === 'string' && name) setProductName(name);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    // Expose a minimal hook for E2E harnesses (dev/test mode only).
    if (!import.meta.env.DEV) return;
    (window as unknown as Record<string, unknown>).__mivark = {
      openPaths,
      notifyExternalChange: (path: string) => useAppStore.getState().markExternalChange(path),
      openText: (name: string, text: string) => {
        const { openTextDoc } = useAppStore.getState();
        return openTextDoc(name, text);
      },
      docState: (index?: number) => {
        const state = useAppStore.getState();
        const d =
          index === undefined ? state.docs.find((x) => x.id === state.activeId) : state.docs[index];
        if (!d) return null;
        return {
          id: d.id,
          mode: d.mode,
          dirty: d.revision !== d.savedRevision,
          revision: d.revision,
          savedRevision: d.savedRevision,
          preview: d.preview,
          guardBanner: describeGuardBanner(d, t),
          richEligibility: {
            ...d.richEligibility,
            reasons: describeGuardReasons(d.richEligibility.reasons, t),
          },
          externalChanged: d.externalChanged !== null,
          canonicalText: d.canonicalText,
        };
      },
      editorText: (docId: string) => flushEditor(docId),
      runMenuAction: (action: string) => {
        const { runMenuAction } = useAppStore.getState();
        return runMenuAction(action as Parameters<typeof runMenuAction>[0]);
      },
      requestWindowClose: () => useAppStore.getState().requestWindowClose(),
      restoreLastSession: () => useAppStore.getState().restoreLastSession(() => true),
      setPref: updatePrefs,
      updateState: () => useAppStore.getState().appUpdate,
      setUpdateState: (next: UpdateState) => {
        if (isUpdateState(next)) useAppStore.getState().setAppUpdate(next);
      },
      checkForUpdate: (manual?: boolean) => useAppStore.getState().checkForUpdate(manual),
    };
    return () => {
      delete (window as unknown as Record<string, unknown>).__mivark;
    };
  }, [openPaths, updatePrefs]);

  // Window title follows the active document (also the observable used by the
  // desktop open-file smoke: launching with a file changes the title).
  useEffect(() => {
    const name =
      activeId === SETTINGS_TAB_ID
        ? translate(locale, 'settings')
        : (activeDoc?.file?.displayName ?? null);
    const dirty = activeDoc && activeDoc.revision !== activeDoc.savedRevision ? '● ' : '';
    const title = name ? `${dirty}${productName} — ${name}` : productName;
    document.title = title;
    if (!('__TAURI_INTERNALS__' in window)) return;
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
      .catch(() => undefined);
  }, [activeDoc, activeId, productName, locale]);

  return (
    <>
      <div className="app-shell" ref={shell} inert={!!markdownPrint || updateLocked}>
        <TitleBar />
        <div className="app-main-row">
          {explorerRoot && (
            <Explorer
              key={explorerRoot}
              root={explorerRoot}
              onSearchFolder={(path) => openFolderSearch({ path, source: 'context-menu' })}
            />
          )}
          <div className="app-column" data-workbench-split={split || undefined}>
            <DocumentPanes />
          </div>
          {folderSearch && folderSearch.workspace === explorerRoot && (
            <FolderSearch
              key={
                folderSearch.source === 'context-menu'
                  ? `context:${folderSearch.request}`
                  : `shortcut:${folderSearch.workspace}`
              }
              workspace={folderSearch.workspace}
              selectedFolder={folderSearch.path}
              request={folderSearch.request}
              source={folderSearch.source}
              focusTarget={folderSearch.focusTarget}
              close={closeFolderSearch}
            />
          )}
        </div>
        <StatusBar />
        <Modals />
        <SyncConfirmDialog />
        <Toasts />
      </div>
      {markdownPrint && !updateLocked && (
        <MarkdownPrintPreview snapshot={markdownPrint} dismiss={closeMarkdownPrint} />
      )}
      {updateLocked && (
        <div className="update-installation-status" role="status">
          {update.status === 'preparing' ? t('updatePreparing') : t('updateInstalling')}
        </div>
      )}
    </>
  );
}
