import { describeFileError } from '../../shared/errors';
import { useTranslation } from '../../shared/i18n/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import './pdfCompatibility';
import {
  getDocument,
  PDFWorker,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { invoke } from '../../shared/ipc';
import { isFileError } from '../../shared/types';
import { useAppStore } from '../../documents/store';
import { useDocumentScroll } from '../../documents/useDocumentScroll';
import { pageRatio, PdfCanvas } from './PdfCanvas';
import { PdfNavigation, type OutlineNode } from './PdfNavigation';
import { PdfPageNumber } from './PdfPageNumber';
import { PdfTextLayer } from './PdfTextLayer';
import { usePdfSearch } from './pdfSearch';

const assets = new URL(
  import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : 'pdf-assets/',
  document.baseURI,
);
const assetDirectory = (directory: string) => new URL(`${directory}/`, assets).href;
const describeError = (error: unknown) =>
  isFileError(error)
    ? describeFileError(error)
    : error instanceof Error
      ? error.message
      : String(error);

const PAGE_GAP = 16;

interface LoadedPdf {
  pdf: PDFDocumentProxy;
  ratio: number;
  outline: OutlineNode[];
}

function PdfPages({
  docId,
  loaded,
  zoom,
  navigationOpen,
}: {
  docId: string;
  loaded: LoadedPdf;
  zoom: number;
  navigationOpen: boolean;
}): React.ReactElement {
  const t = useTranslation();
  const { pdf, ratio, outline } = loaded;
  const scroll = useRef<HTMLDivElement>(null);
  const pageList = useRef<HTMLDivElement>(null);
  const viewer = useRef<HTMLElement>(null);
  const searchHost = useRef<HTMLDivElement>(null);
  const ratios = useRef(new Map<number, number>());
  const previousWidth = useRef(0);
  const [{ width: availableWidth, height: availableHeight }, setAvailableSize] = useState({
    width: 0,
    height: 0,
  });
  const pageWidth = Math.max(1, Math.min(900, availableWidth - 32) * zoom);
  const zoomBy = useAppStore((s) => s.zoomBy);
  const pushToast = useAppStore((s) => s.pushToast);
  const lastPageHeight = Math.round(pageWidth * (ratios.current.get(pdf.numPages - 1) ?? ratio));
  const pages = useVirtualizer({
    count: pdf.numPages,
    getScrollElement: () => scroll.current,
    estimateSize: (index) =>
      Math.round(pageWidth * (ratios.current.get(index) ?? ratio)) + PAGE_GAP,
    overscan: 2,
    paddingStart: PAGE_GAP,
    scrollPaddingStart: PAGE_GAP,
    // A short last page still needs enough scroll range to align with the top.
    paddingEnd: pdf.numPages > 1 ? Math.max(0, availableHeight - lastPageHeight - 2 * PAGE_GAP) : 0,
  });

  useLayoutEffect(() => {
    const pane = scroll.current;
    if (!pane) return;
    const measure = () => setAvailableSize({ width: pane.clientWidth, height: pane.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    measure();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const pane = scroll.current;
    const oldWidth = previousWidth.current;
    previousWidth.current = pageWidth;
    if (!pane || oldWidth === pageWidth) return;
    const anchor =
      oldWidth > 1 ? pages.getVirtualItemForOffset(pane.scrollTop + PAGE_GAP) : undefined;
    const offset = anchor ? pane.scrollTop + PAGE_GAP - anchor.start : 0;
    pages.measure();
    if (!anchor || pane.scrollTop === 0) return;
    const frame = requestAnimationFrame(() => {
      const top = pages.getOffsetForIndex(anchor.index, 'start')?.[0];
      if (top !== undefined) pane.scrollTop = top + offset * (pageWidth / oldWidth);
    });
    return () => cancelAnimationFrame(frame);
  }, [pages, pageWidth]);

  useDocumentScroll(docId, 'pdf', scroll, availableWidth > 0, pageList);

  useEffect(() => {
    const element = viewer.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 160 : 1);
      zoomBy(docId, Math.exp(Math.max(-0.3, Math.min(0.3, -delta * 0.002))));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [docId, zoomBy]);

  const setPageRatio = useCallback(
    (index: number, ratio: number) => {
      ratios.current.set(index, ratio);
      pages.resizeItem(index, Math.round(pageWidth * ratio) + PAGE_GAP);
    },
    [pageWidth, pages],
  );

  const jump = useCallback(
    (index: number) => pages.scrollToIndex(index, { align: 'start' }),
    [pages],
  );
  const reveal = useCallback(
    (index: number) => {
      const top = (pages.scrollOffset ?? 0) + PAGE_GAP;
      // On the current page the text layer can scroll directly to the match.
      if (pages.getVirtualItemForOffset(top)?.index !== index) jump(index);
    },
    [jump, pages],
  );
  const search = usePdfSearch(pdf, searchHost, scroll, reveal);
  const currentPage =
    (pages.getVirtualItemForOffset((pages.scrollOffset ?? 0) + PAGE_GAP)?.index ?? 0) + 1;
  return (
    <section
      className="pdf-viewer"
      aria-label={t('pdfReader')}
      data-testid="pdf-viewer"
      ref={viewer}
    >
      <PdfPageNumber current={currentPage} total={pdf.numPages} jump={jump} />
      <div ref={searchHost} />
      <div className="pdf-content">
        {navigationOpen ? (
          <PdfNavigation
            pdf={pdf}
            outline={outline}
            jump={jump}
            reportError={() => pushToast(t('pdfOutlineFailed'))}
          />
        ) : null}
        <div className="pdf-scroll" ref={scroll} tabIndex={0} aria-label={t('pdfPages')}>
          <div
            className="pdf-virtual-list pdf-pages"
            ref={pageList}
            style={{ height: pages.getTotalSize(), minWidth: pageWidth + 32 }}
          >
            {availableWidth > 0
              ? pages.getVirtualItems().map(({ index, start, size }) => (
                  <div
                    className="pdf-page"
                    key={index}
                    data-pdf-page={index + 1}
                    style={{ top: start, width: pageWidth, height: size - PAGE_GAP }}
                  >
                    <PdfCanvas pdf={pdf} index={index} width={pageWidth} onSize={setPageRatio} />
                    <PdfTextLayer
                      pdf={pdf}
                      index={index}
                      width={pageWidth}
                      height={size - PAGE_GAP}
                      matches={search.byPage.get(index)}
                      current={search.current?.page === index ? search.current : undefined}
                      scroll={scroll}
                    />
                  </div>
                ))
              : null}
          </div>
        </div>
      </div>
    </section>
  );
}

export default function PdfViewer({
  docId,
  path,
  fileToken,
  zoom,
  navigationOpen,
}: {
  docId: string;
  path: string;
  fileToken: string;
  zoom: number;
  navigationOpen: boolean;
}): React.ReactElement {
  const t = useTranslation();
  const [loaded, setLoaded] = useState<LoadedPdf | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let active = true;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let loading: PDFDocumentLoadingTask | undefined;
    void invoke('read_pdf', { path, fileToken })
      .then(async (bytes) => {
        if (!active) return;
        port = new Worker(new URL('./pdfWorker.ts', import.meta.url), {
          type: 'module',
          name: 'mivark-pdf',
        });
        worker = PDFWorker.create({ port });
        loading = getDocument({
          data: new Uint8Array(bytes),
          worker,
          enableXfa: false,
          useWasm: false,
          useWorkerFetch: false,
          maxImageSize: 40_000_000,
          cMapUrl: assetDirectory('cmaps'),
          standardFontDataUrl: assetDirectory('standard_fonts'),
          iccUrl: assetDirectory('iccs'),
          wasmUrl: assetDirectory('wasm'),
        });
        const pdf = await loading.promise;
        if (!active) return;
        const [page, outline] = await Promise.all([
          pdf.getPage(1),
          pdf.getOutline().catch(() => null),
        ]);
        if (active)
          setLoaded({
            pdf,
            ratio: pageRatio(page.getViewport({ scale: 1 })),
            outline: outline ?? [],
          });
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(reason);
      });

    return () => {
      active = false;
      const release = () => {
        worker?.destroy();
        port?.terminate();
      };
      if (loading) void loading.destroy().then(release, release);
      else release();
    };
  }, [path, fileToken]);

  if (error)
    return (
      <div className="pdf-notice" role="alert">
        <strong>{t('pdfDisplayFailed')}</strong>
        <span>
          {error instanceof Error && error.name === 'PasswordException'
            ? t('pdfPasswordRequired')
            : describeError(error)}
        </span>
        <button
          type="button"
          onClick={() => void invoke('open_external_file', { path }).catch(setError)}
        >
          {t('openExternal')}
        </button>
      </div>
    );

  if (!loaded)
    return (
      <div className="pdf-notice" role="status">
        {t('pdfLoading')}
      </div>
    );

  return <PdfPages docId={docId} loaded={loaded} zoom={zoom} navigationOpen={navigationOpen} />;
}
