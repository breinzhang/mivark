import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DocRecord } from '../../documents/model';
import { useAppStore } from '../../documents/store';
import type { ScrollTopHandoff } from '../../documents/useDocumentScroll';
import { useTranslation } from '../../shared/i18n/react';
import { describeGuardReasons } from './guard';
import { findMarkdownHeading, type MarkdownHeading, type MarkdownHeadingTarget } from './headings';
import { MarkdownOutline } from './MarkdownOutline';
import { usePreparedMarkdown } from './usePreparedMarkdown';

const SourceEditor = lazy(() => import('./SourceEditor'));
const RichEditor = lazy(() => import('./RichEditor'));
const Reader = lazy(() => import('./Reader'));

export function MarkdownView({ doc }: { doc: DocRecord }): React.ReactElement {
  const t = useTranslation();
  const loading = <div className="view-loading">{t('loadingView')}</div>;
  const { id, canonicalText, mode, markdownNavigation } = doc;
  const prepared = usePreparedMarkdown(canonicalText);
  const result = prepared?.text === canonicalText ? prepared.result : undefined;
  const [source, setSource] = useState<MarkdownHeadingTarget | null>(null);
  const [reader, setReader] = useState<MarkdownHeadingTarget | null>(null);
  const [rich, setRich] = useState<MarkdownHeadingTarget | null>(null);
  const panes = useRef<HTMLDivElement>(null);
  const scrollHandoff: ScrollTopHandoff = useRef(null);
  const scrollPositions = useRef(new WeakMap<HTMLElement, number>());
  const releaseSplitJump = useRef<number | null>(null);
  const showRich = mode === 'wysiwyg' && doc.richEligibility.allowed;
  const showSource = mode === 'source' || mode === 'split' || (mode === 'wysiwyg' && !showRich);
  const showReader = mode === 'read' || mode === 'split';

  useLayoutEffect(() => {
    if (!showRich) scrollHandoff.current = null;
  }, [showRich, scrollHandoff]);

  const onJump = useCallback(
    (heading: MarkdownHeading) => {
      useAppStore.getState().requestMarkdownNavigation(id, encodeURIComponent(heading.id));
    },
    [id],
  );

  useEffect(() => {
    if (!markdownNavigation || result === undefined) return;
    if ((showSource && !source) || (showReader && !reader) || (showRich && !rich)) return;

    const store = useAppStore.getState();
    const heading = result && findMarkdownHeading(result.headings, markdownNavigation.fragment);
    let found = false;
    if (heading) {
      if (mode === 'split') {
        // The two views can have very different scroll ratios. Let both
        // heading targets settle before linking their scroll positions again.
        if (releaseSplitJump.current !== null) cancelAnimationFrame(releaseSplitJump.current);
        releaseSplitJump.current = requestAnimationFrame(() => {
          releaseSplitJump.current = requestAnimationFrame(() => {
            panes.current
              ?.querySelectorAll<HTMLElement>('.cm-scroller, .split-reader')
              .forEach((element) => scrollPositions.current.set(element, element.scrollTop));
            releaseSplitJump.current = null;
          });
        });
        const inSource = source?.jumpToHeading(heading, false);
        const inReader = reader?.jumpToHeading(heading, true);
        found = !!(inSource && inReader);
      } else {
        const target = showSource ? source : showReader ? reader : rich;
        found = target?.jumpToHeading(heading, true) ?? false;
      }
    }
    store.finishMarkdownNavigation(id, markdownNavigation);
    if (!found) store.pushToast(t('markdownHeadingNotFound'));
  }, [
    id,
    mode,
    markdownNavigation,
    result,
    showSource,
    showReader,
    showRich,
    source,
    reader,
    rich,
    t,
  ]);

  useEffect(
    () => () => {
      if (releaseSplitJump.current !== null) cancelAnimationFrame(releaseSplitJump.current);
    },
    [],
  );

  // Search targets are registered against the editor’s mounted mode.
  const sourceEditor = showSource ? (
    <Suspense key={`source-${mode}`} fallback={loading}>
      <SourceEditor
        sourceMode={mode === 'source'}
        docId={id}
        text={canonicalText}
        headingTarget={setSource}
      />
    </Suspense>
  ) : null;
  return (
    <div className="markdown-layout">
      {mode !== 'wysiwyg' && doc.markdownOutlineOpen ? (
        <MarkdownOutline
          documentId={id}
          headings={result === null ? null : result?.headings}
          onJump={onJump}
        />
      ) : null}
      <div
        ref={panes}
        className="markdown-view"
        data-mode={mode}
        onScrollCapture={(e) => {
          if (mode !== 'split' || releaseSplitJump.current !== null) return;
          const target = e.target;
          if (!(target instanceof HTMLElement) || !target.matches('.cm-scroller, .split-reader'))
            return;
          const positions = scrollPositions.current;
          const top = target.scrollTop;
          if (positions.get(target) === top) return;
          positions.set(target, top);

          const peer = e.currentTarget.querySelector<HTMLElement>(
            target.matches('.cm-scroller') ? '.split-reader' : '.source-editor-wrap .cm-scroller',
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
        {mode === 'wysiwyg' && !showRich ? (
          <div className="rich-denied" data-testid="rich-denied">
            <p>
              {t('richGuardBlocked', {
                reasons: describeGuardReasons(doc.richEligibility.reasons, t).join(
                  t('guardReasonSeparator'),
                ),
              })}
            </p>
            <p className="muted">{t('richGuardFallback')}</p>
            {sourceEditor}
          </div>
        ) : (
          sourceEditor
        )}
        {showReader ? (
          <Suspense key={`reader-${mode}`} fallback={loading}>
            <Reader
              documentId={id}
              tree={prepared?.result === null ? null : prepared?.result.tree}
              frontmatter={prepared?.result?.frontmatter}
              split={mode === 'split'}
              headingTarget={setReader}
              scrollHandoff={scrollHandoff}
            />
          </Suspense>
        ) : null}
        {showRich ? (
          <Suspense fallback={loading}>
            <RichEditor
              docId={id}
              text={canonicalText}
              headings={result?.headings}
              headingTarget={setRich}
              scrollHandoff={scrollHandoff}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
  );
}
