import { isUpdateState, type UpdateState } from '../shared/types';
import { describeGuardBanner } from '../documents/model';
import { describeGuardReasons } from '../features/markdown/guard';
import { t } from '../shared/i18n/locale';
import { useLocale } from '../shared/i18n/react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { hasBlockingDialog, useAppStore } from '../documents/store';
import { flushDoc as flushEditor } from '../documents/editorRegistry';
import { DocumentView } from './DocumentView';
import Explorer from './Explorer';
import { TabBar } from './TabBar';
import { StatusBar } from './StatusBar';
import { TitleBar } from './TitleBar';
import { Toolbar } from './Toolbar';
import { GuardBanner, Modals, Toasts } from './Overlays';
import { DiskChangeBanner } from './DiskConflict';
import { useShortcuts } from './useShortcuts';
import { useAppEvents } from './useAppEvents';
import { Settings, useDocumentPreferences } from './Settings';
import { useTheme } from './theme';
import { Welcome } from './Welcome';
import { MarkdownPrintPreview } from '../features/markdown/MarkdownPrintPreview';

export default function App(): React.ReactElement {
  const locale = useLocale();
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const workspaceDir = useAppStore((s) => s.workspaceDir);
  const welcomeTabOpen = useAppStore((s) => s.welcomeTabOpen);
  const openPaths = useAppStore((s) => s.openPaths);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const activeDoc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId) ?? null);

  const dialogOpen = useAppStore(hasBlockingDialog);
  const markdownPrint = useAppStore((s) => s.markdownPrint);
  const closeMarkdownPrint = useAppStore((s) => s.closeMarkdownPrint);
  const wasDialogOpen = useRef(false);
  const wasPrintOpen = useRef(false);
  const shell = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (wasDialogOpen.current && !dialogOpen && document.activeElement === document.body) {
      // Native dialog restores the invoker if it still exists. Closing a tab or
      // reloading a document can remove it while the dialog is open.
      const fallback =
        (wasPrintOpen.current
          ? shell.current?.querySelector<HTMLElement>('[data-testid="markdown-print"]')
          : null) ??
        shell.current?.querySelector<HTMLElement>('main [contenteditable="true"]') ??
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
    const name = activeDoc?.file?.displayName ?? null;
    const dirty = activeDoc && activeDoc.revision !== activeDoc.savedRevision ? '● ' : '';
    const title = name ? `${dirty}Mivark — ${name}` : 'Mivark';
    document.title = title;
    if (!('__TAURI_INTERNALS__' in window)) return;
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
      .catch(() => undefined);
  }, [activeDoc]);

  const doc = docs.find((d) => d.id === activeId) ?? null;

  return (
    <>
      <div className="app-shell" ref={shell} inert={!!markdownPrint}>
        <TitleBar />
        <div className="app-main-row">
          {workspaceDir ? <Explorer key={workspaceDir} root={workspaceDir} /> : null}
          <div className="app-column">
            <div className="tab-row">
              <TabBar />
              <Toolbar />
            </div>
            <DiskChangeBanner doc={doc} />
            <GuardBanner />
            <main className="content" tabIndex={-1}>
              {doc ? (
                // Remount on reload (generation bump) so no editor keeps stale
                // content or can flush stale text over the fresh version (R07).
                <DocumentView key={`${doc.id}:${doc.generation}`} doc={doc} />
              ) : welcomeTabOpen ? (
                <Welcome />
              ) : null}
            </main>
          </div>
        </div>
        <StatusBar />
        <Modals />
        <Settings />
        <Toasts />
      </div>
      {markdownPrint && (
        <MarkdownPrintPreview snapshot={markdownPrint} dismiss={closeMarkdownPrint} />
      )}
    </>
  );
}
