import { describeGuardReasons } from '../features/markdown/guard';
import { useTranslation } from '../shared/i18n/react';
import { lazy, Suspense, useRef } from 'react';
import { useAppStore } from '../documents/store';
import type { DocRecord } from '../documents/model';
import { JSON_VISUAL_LIMITS } from '../shared/types';

// Heavyweight editors load lazily per mode (02-ARCHITECTURE.md §9).
const SourceEditor = lazy(() => import('../features/markdown/SourceEditor'));
const RichEditor = lazy(() => import('../features/markdown/RichEditor'));
const Reader = lazy(() => import('../features/markdown/Reader'));
const RawViewer = lazy(() => import('../features/json/RawViewer'));
const VisualViewer = lazy(() => import('../features/json/VisualViewer'));
const PagedJsonViewer = lazy(() =>
  import('../features/json/RawViewer').then((m) => ({ default: m.PagedJsonViewer })),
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
  const scrollPositions = useRef(new WeakMap<HTMLElement, number>());
  const setJsonMode = useAppStore((s) => s.setJsonMode);
  const zoomBy = useAppStore((s) => s.zoomBy);

  let content: React.ReactElement;
  switch (doc.kind) {
    case 'markdown':
      if (doc.paged) {
        // Streamed read-only preview via the same pager the big-JSON viewer
        // uses, plus an external-open escape hatch (R11).
        content = (
          <PagedJsonViewer
            path={doc.file?.path ?? ''}
            fileToken={doc.file?.fileToken ?? ''}
            banner={t('pagedMarkdown')}
          />
        );
      } else {
        content = (
          <div
            className="markdown-view"
            data-mode={doc.mode}
            onScrollCapture={(e) => {
              if (doc.mode !== 'split') return;
              const target = e.target;
              if (
                !(target instanceof HTMLElement) ||
                !target.matches('.cm-scroller, .split-reader')
              )
                return;
              const positions = scrollPositions.current;
              const top = target.scrollTop;
              if (positions.get(target) === top) return;
              positions.set(target, top);

              const peer = e.currentTarget.querySelector<HTMLElement>(
                target.matches('.cm-scroller')
                  ? '.split-reader'
                  : '.source-editor-wrap .cm-scroller',
              );
              if (!peer) return;
              const range = target.scrollHeight - target.clientHeight;
              if (range <= 0) return;
              const progress = Math.max(0, Math.min(1, top / range));
              peer.scrollTop = progress * (peer.scrollHeight - peer.clientHeight);
              // Ignore the resulting event even if it arrives in a later frame.
              positions.set(peer, peer.scrollTop);
            }}
          >
            {doc.mode === 'split' ? (
              <>
                <SourceEditor docId={doc.id} text={doc.canonicalText} />
                <Reader documentId={doc.id} text={doc.canonicalText} split />
              </>
            ) : null}
            {doc.mode === 'source' ? (
              <SourceEditor docId={doc.id} text={doc.canonicalText} />
            ) : null}
            {doc.mode === 'read' ? <Reader documentId={doc.id} text={doc.canonicalText} /> : null}
            {doc.mode === 'wysiwyg' ? (
              doc.richEligibility.allowed ? (
                <RichEditor docId={doc.id} text={doc.canonicalText} />
              ) : (
                <div className="rich-denied" data-testid="rich-denied">
                  <p>
                    {t('richGuardBlocked', {
                      reasons: describeGuardReasons(doc.richEligibility.reasons, t).join(
                        t('guardReasonSeparator'),
                      ),
                    })}
                  </p>
                  <p className="muted">{t('richGuardFallback')}</p>
                  <SourceEditor docId={doc.id} text={doc.canonicalText} />
                </div>
              )
            ) : null}
          </div>
        );
      }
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
          <PagedJsonViewer path={doc.file?.path ?? ''} fileToken={doc.file?.fileToken ?? ''} />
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
            rawText={text}
            onEdit={() => setJsonMode(doc.id, 'raw')}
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
        content = <RawViewer docId={doc.id} />;
      }
      break;
    }
    case 'pdf':
      content = doc.file ? (
        <PdfViewer
          key={doc.file.path}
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
      data-kind={doc.kind}
      data-search-scope={
        doc.kind === 'markdown' ? doc.mode : doc.kind === 'json' ? doc.jsonMode : undefined
      }
      onFocusCapture={rememberPane}
      onPointerDownCapture={rememberPane}
    >
      <Suspense fallback={<Loading />}>{content}</Suspense>
    </div>
  );
}
