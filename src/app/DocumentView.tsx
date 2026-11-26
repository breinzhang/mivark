import { lazy, Suspense, useRef } from 'react';
import { useAppStore } from '../documents/store';
import type { DocRecord } from '../documents/model';

// Heavyweight editors load lazily per mode (02-ARCHITECTURE.md §9).
const SourceEditor = lazy(() => import('../features/markdown/SourceEditor'));
const RichEditor = lazy(() => import('../features/markdown/RichEditor'));
const Reader = lazy(() => import('../features/markdown/Reader'));
const RawViewer = lazy(() => import('../features/json/RawViewer'));
const TreeViewer = lazy(() => import('../features/json/TreeViewer'));
const PagedJsonViewer = lazy(() =>
  import('../features/json/RawViewer').then((m) => ({ default: m.PagedJsonViewer })),
);
const ImageViewer = lazy(() => import('../features/image/ImageViewer'));
const PdfViewer = lazy(() => import('../features/pdf/PdfViewer'));

function Loading(): React.ReactElement {
  return <div className="view-loading">加载视图…</div>;
}

export function DocumentView(props: { doc: DocRecord }): React.ReactElement {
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
            banner="文件超过 5 MiB,分页只读预览(非完整内容)。"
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
                <div className="split-reader">
                  <Reader documentId={doc.id} text={doc.canonicalText} />
                </div>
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
                  <p>富文本编辑被安全守卫阻止:{doc.richEligibility.reasons.join('、')}</p>
                  <p className="muted">内容不会丢失,已回退到源码模式。</p>
                  <SourceEditor docId={doc.id} text={doc.canonicalText} />
                </div>
              )
            ) : null}
          </div>
        );
      }
      break;
    case 'json': {
      const overTreeLimit = (doc.file?.sizeBytes ?? 0) > 8 * 1024 * 1024;
      if (doc.jsonMode === 'tree' && (overTreeLimit || doc.rawText === null)) {
        content = (
          <div className="tree-error" data-testid="json-tree-disabled">
            {overTreeLimit
              ? '文件超过 8 MiB,解析树已禁用;请使用原文或分页视图。'
              : '分页大文件不提供解析树。'}
            <button type="button" onClick={() => setJsonMode(doc.id, 'raw')}>
              回到原文
            </button>
          </div>
        );
      } else if (doc.jsonMode === 'tree' && doc.rawText !== null) {
        content = <TreeViewer rawText={doc.rawText} />;
      } else if (doc.rawText !== null) {
        content = <RawViewer rawText={doc.rawText} />;
      } else {
        content = (
          <PagedJsonViewer path={doc.file?.path ?? ''} fileToken={doc.file?.fileToken ?? ''} />
        );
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

  return (
    <div className="document-view" data-kind={doc.kind}>
      <Suspense fallback={<Loading />}>{content}</Suspense>
    </div>
  );
}
