import { useTranslation } from '../shared/i18n/react';
import { lazy, Suspense, useCallback, useRef } from 'react';
import { MarkdownView } from '../features/markdown/MarkdownView';
import { useAppStore } from '../documents/store';
import type { DocRecord } from '../documents/model';
import { JSON_VISUAL_LIMITS, type JsonErrorLocation } from '../shared/types';
import { documentSearchScope } from '../features/search/searchRouting';
import { useDocumentSelection } from '../documents/useDocumentSelection';
import { useDocumentContextMenu } from './useDocumentContextMenu';

// Heavyweight editors load lazily per mode (02-ARCHITECTURE.md §9).
const RawViewer = lazy(() => import('../features/json/RawViewer'));
const VisualViewer = lazy(() => import('../features/json/VisualViewer'));
const PagedTextViewer = lazy(() =>
  import('../features/json/RawViewer').then((m) => ({ default: m.PagedTextViewer })),
);
const ImageViewer = lazy(() => import('../features/image/ImageViewer'));
const PdfViewer = lazy(() => import('../features/pdf/PdfViewer'));

function Loading(): React.ReactElement {
  const t = useTranslation();
  return <div className="view-loading">{t('loadingView')}</div>;
}

export function DocumentView(props: { doc: DocRecord }): React.ReactElement {
  const t = useTranslation();
  const { doc } = props;
  const scope = documentSearchScope(doc);
  const viewRef = useRef<HTMLDivElement>(null);
  useDocumentSelection(viewRef, doc.id, doc.generation, scope);
  const { contextMenu, onContextMenu, onKeyDown } = useDocumentContextMenu(scope !== undefined);
  const setJsonMode = useAppStore((s) => s.setJsonMode);
  const zoomBy = useAppStore((s) => s.zoomBy);
  const rawJump = useRef<{ text: string; location: JsonErrorLocation } | null>(null);
  const takeRawJump = useCallback((text: string) => {
    const request = rawJump.current;
    rawJump.current = null;
    return request?.text === text ? request.location : undefined;
  }, []);

  let content: React.ReactElement;
  switch (doc.kind) {
    case 'markdown':
      if (doc.paged) {
        // Streamed read-only preview via the same pager the big-JSON viewer
        // uses, plus an external-open escape hatch (R11).
        content = (
          <PagedTextViewer
            path={doc.file?.path ?? ''}
            fileToken={doc.file?.fileToken ?? ''}
            banner={t('pagedMarkdown')}
          />
        );
      } else {
        content = <MarkdownView doc={doc} />;
      }
      break;
    case 'text':
      content = doc.paged ? (
        <PagedTextViewer
          path={doc.file?.path ?? ''}
          fileToken={doc.file?.fileToken ?? ''}
          banner={t('pagedText')}
        />
      ) : (
        <RawViewer docId={doc.id} />
      );
      break;
    case 'json': {
      const maxBytes = JSON_VISUAL_LIMITS.parseMaxBytes;
      const text = doc.canonicalText;
      const overVisualLimit =
        doc.jsonMode === 'visual' &&
        (text.length > maxBytes ||
          (text.length * 3 > maxBytes && new TextEncoder().encode(text).length > maxBytes));
      if (doc.paged) {
        content = (
          <PagedTextViewer path={doc.file?.path ?? ''} fileToken={doc.file?.fileToken ?? ''} />
        );
      } else if (overVisualLimit) {
        content = (
          <div className="json-visual-message" data-testid="json-visual-disabled" role="status">
            {t('jsonFormTooLarge')}
            <button type="button" onClick={() => setJsonMode(doc.id, 'raw')}>
              {t('backToRaw')}
            </button>
          </div>
        );
      } else if (doc.jsonMode === 'visual') {
        content = (
          <VisualViewer
            docId={doc.id}
            generation={doc.generation}
            rawText={text}
            onEdit={(location) => {
              if (location) rawJump.current = { text, location };
              setJsonMode(doc.id, 'raw');
            }}
            onChange={(next, previous) => {
              const state = useAppStore.getState();
              const current = state.docs.find((entry) => entry.id === doc.id);
              if (current?.generation !== doc.generation || current.canonicalText !== previous) {
                return false;
              }
              state.applyEdit(doc.id, next);
              return true;
            }}
          />
        );
      } else {
        content = <RawViewer docId={doc.id} takeJump={takeRawJump} />;
      }
      break;
    }
    case 'pdf':
      content = doc.file ? (
        <PdfViewer
          key={JSON.stringify([doc.file.path, doc.file.fileToken])}
          docId={doc.id}
          path={doc.file.path}
          fileToken={doc.file.fileToken}
          zoom={doc.zoom}
          navigationOpen={doc.pdfNavigationOpen}
        />
      ) : (
        <Loading />
      );
      break;
    case 'image':
      content = (
        <ImageViewer
          docId={doc.id}
          assetId={doc.assetId}
          zoom={doc.zoom}
          fitToWindow={doc.fitToWindow}
          error={doc.assetError}
          onZoomBy={(factor) => zoomBy(doc.id, factor)}
        />
      );
      break;
  }

  const rememberPane = (event: React.SyntheticEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const pane = event.target.closest<HTMLElement>('[data-search-pane]');
    if (pane?.dataset.searchPane)
      event.currentTarget.dataset.searchActive = pane.dataset.searchPane;
  };

  return (
    <div
      className="document-view"
      ref={viewRef}
      data-kind={doc.kind}
      data-document-id={doc.id}
      data-document-generation={doc.generation}
      data-search-scope={scope}
      tabIndex={-1}
      onFocusCapture={rememberPane}
      onPointerDownCapture={rememberPane}
      onContextMenu={onContextMenu}
      onKeyDown={onKeyDown}
    >
      <Suspense fallback={<Loading />}>{content}</Suspense>
      {contextMenu}
    </div>
  );
}
