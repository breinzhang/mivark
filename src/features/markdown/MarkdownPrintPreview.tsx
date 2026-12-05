import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MarkdownPrintSnapshot } from '../../documents/store';
import { useTranslation } from '../../shared/i18n/react';
import { invoke, isTauriRuntime } from '../../shared/ipc';
import { usePreparedMarkdown } from './usePreparedMarkdown';
import './print.css';

const MarkdownContent = lazy(() =>
  import('./Reader').then(({ MarkdownContent }) => ({ default: MarkdownContent })),
);

export function MarkdownPrintPreview({
  snapshot,
  dismiss,
}: {
  snapshot: MarkdownPrintSnapshot;
  dismiss(): void;
}): React.ReactElement {
  const t = useTranslation();
  const prepared = usePreparedMarkdown(snapshot.text);
  const article = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [printError, setPrintError] = useState(false);
  const tree = prepared?.result?.tree;
  const parseFailed = prepared?.result === null;

  useLayoutEffect(() => closeButton.current?.focus(), []);

  useEffect(() => {
    const paper = article.current;
    if (!tree || !paper) return;
    const update = () => {
      const content = paper.querySelector('[data-print-content]');
      setReady(
        !!content &&
          !content.querySelector('[data-image-loading], .mermaid-loading') &&
          Array.from(content.querySelectorAll('img')).every((image) => image.complete),
      );
    };
    const observer = new MutationObserver(update);
    observer.observe(paper, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });
    // Image loads and failures do not bubble; either settles that reference.
    paper.addEventListener('load', update, true);
    paper.addEventListener('error', update, true);
    update();
    return () => {
      observer.disconnect();
      paper.removeEventListener('load', update, true);
      paper.removeEventListener('error', update, true);
    };
  }, [tree]);

  async function print() {
    setPrinting(true);
    setPrintError(false);
    try {
      await document.fonts.ready;
      if (!article.current) return;
      if (isTauriRuntime()) await invoke('print_markdown');
      else window.print();
    } catch {
      setPrintError(true);
    } finally {
      if (article.current) setPrinting(false);
    }
  }

  return (
    <section className="markdown-print-preview" aria-labelledby="markdown-print-title">
      <header className="markdown-print-controls">
        <div>
          <h1 id="markdown-print-title">{t('printPreview')}</h1>
          <p>{snapshot.name ?? t('untitled')}</p>
          <p role={printError || parseFailed ? 'alert' : 'status'}>
            {printError
              ? t('printDialogFailed')
              : parseFailed
                ? t('markdownPreparationFailed')
                : !ready
                  ? t('printPreparing')
                  : null}
          </p>
        </div>
        <button
          ref={closeButton}
          className="icon-button markdown-print-close"
          type="button"
          aria-label={t('closePrintPreview')}
          title={t('closePrintPreview')}
          onClick={dismiss}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="m6 6 12 12M18 6 6 18"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      <button
        className="btn-primary markdown-print-trigger"
        type="button"
        aria-label={t('printOrSavePdf')}
        title={t('printOrSavePdf')}
        disabled={!ready || printing}
        onClick={() => void print()}
      >
        <svg width="23" height="23" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6zM17 11h1"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <div className="markdown-print-scroll" tabIndex={0} aria-label={t('printPreviewContent')}>
        <article ref={article} id="markdown-print-paper" className="reader">
          <Suspense fallback={null}>
            {tree && (
              <div data-print-content="">
                <MarkdownContent documentId={snapshot.documentId} tree={tree} print />
              </div>
            )}
          </Suspense>
        </article>
      </div>
    </section>
  );
}
