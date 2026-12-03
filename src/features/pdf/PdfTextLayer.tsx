import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { TextLayer, type PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { scrollToMatch } from '../search/indexedSearch';
import type { PdfMatch } from './pdfSearch';

const ALL_HIGHLIGHTS = 'mivark-pdf-matches';
const CURRENT_HIGHLIGHT = 'mivark-pdf-current';

function pdfHighlight(name: string, priority: number) {
  const highlights = CSS.highlights;
  let highlight = highlights.get(name);
  if (!highlight) {
    highlight = new Highlight();
    highlight.priority = priority;
    highlights.set(name, highlight);
  }
  return highlight;
}

function matchRange(
  runs: HTMLElement[],
  { first, last }: PdfMatch,
  item?: number,
): Range | undefined {
  const start = runs[item ?? first.item]?.firstChild;
  const end = runs[item ?? last.item]?.firstChild;
  if (!(start instanceof Text) || !(end instanceof Text)) return;
  const range = document.createRange();
  range.setStart(start, start === runs[first.item]?.firstChild ? first.offset : 0);
  range.setEnd(end, end === runs[last.item]?.firstChild ? last.offset : end.length);
  return range;
}

export function PdfTextLayer({
  pdf,
  index,
  width,
  height,
  matches,
  current,
  scroll,
}: {
  pdf: PDFDocumentProxy;
  index: number;
  width: number;
  height: number;
  matches?: readonly PdfMatch[];
  current?: PdfMatch;
  scroll: RefObject<HTMLDivElement | null>;
}): React.ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const dimensions = useRef({ width, height });
  const updateLayout = useRef<() => void>(undefined);
  const [runs, setRuns] = useState<HTMLElement[]>();

  useLayoutEffect(() => {
    dimensions.current = { width, height };
    updateLayout.current?.();
  }, [width, height]);

  useEffect(() => {
    const container = text.current;
    const pageBox = host.current;
    if (!container || !pageBox) return;
    let active = true;
    let layer: TextLayer | undefined;
    void pdf
      .getPage(index + 1)
      .then(async (page) => {
        if (!active) return;
        const original = page.getViewport({ scale: 1 });
        const viewport = () =>
          page.getViewport({
            scale: Math.min(
              dimensions.current.width / original.width,
              dimensions.current.height / original.height,
            ),
          });
        layer = new TextLayer({
          container,
          textContentSource: page.streamTextContent(),
          viewport: viewport(),
        });
        updateLayout.current = () => {
          const size = viewport();
          const scale = size.scale * size.userUnit;
          pageBox.style.width = size.width + 'px';
          pageBox.style.height = size.height + 'px';
          container.style.setProperty('--total-scale-factor', String(scale));
          const sideways = size.rotation % 180 !== 0;
          const rawWidth = (sideways ? size.height : size.width) + 'px';
          const rawHeight = (sideways ? size.width : size.height) + 'px';
          container.style.setProperty('--pdf-rotation-width', rawWidth);
          container.style.setProperty('--pdf-rotation-height', rawHeight);
          container.style.width = rawWidth;
          container.style.height = rawHeight;
          layer?.update({ viewport: size });
        };
        updateLayout.current();
        await layer.render();
        if (active) setRuns(layer.textDivs);
      })
      .catch(() => {
        if (active) container.replaceChildren();
      });
    return () => {
      active = false;
      layer?.cancel();
      updateLayout.current = undefined;
      container.replaceChildren();
    };
  }, [index, pdf]);

  const nativeHighlight = !!globalThis.CSS?.highlights && typeof Highlight === 'function';
  const fallbackWidth = nativeHighlight ? undefined : width;
  const fallbackHeight = nativeHighlight ? undefined : height;
  useLayoutEffect(() => {
    if (!runs || !matches?.length) return;
    if (nativeHighlight) {
      const all = pdfHighlight(ALL_HIGHLIGHTS, 0);
      const active = pdfHighlight(CURRENT_HIGHLIGHT, 1);
      const registered: { highlight: Highlight; range: Range }[] = [];
      for (const match of matches) {
        const range = matchRange(runs, match);
        if (!range) continue;
        const highlight = match === current ? active : all;
        highlight.add(range);
        registered.push({ highlight, range });
      }
      return () => {
        for (const { highlight, range } of registered) highlight.delete(range);
      };
    }

    const layer = overlay.current;
    if (!layer) return;
    const bounds = layer.getBoundingClientRect();
    const fragment = document.createDocumentFragment();
    for (const match of matches) {
      // Use per-run rectangles so a match broken across lines paints only glyph bounds.
      for (
        let item = match.first.item;
        item <= Math.min(match.last.item, runs.length - 1);
        item++
      ) {
        const range = matchRange(runs, match, item);
        if (!range) continue;
        for (const rect of range.getClientRects()) {
          if (!rect.width || !rect.height) continue;
          const mark = document.createElement('span');
          mark.className = match === current ? 'pdf-match current' : 'pdf-match';
          mark.style.left = rect.left - bounds.left + 'px';
          mark.style.top = rect.top - bounds.top + 'px';
          mark.style.width = rect.width + 'px';
          mark.style.height = rect.height + 'px';
          fragment.append(mark);
        }
      }
    }
    layer.replaceChildren(fragment);
    return () => layer.replaceChildren();
  }, [current, fallbackHeight, fallbackWidth, matches, nativeHighlight, runs]);

  useEffect(() => {
    if (!runs || !current) return;
    const frame = requestAnimationFrame(() => {
      const pane = scroll.current;
      const range = matchRange(runs, current, current.first.item);
      if (!pane || !range) return;
      const rect = range.getBoundingClientRect();
      scrollToMatch(rect, pane);
      const bounds = pane.getBoundingClientRect();
      if (rect.left < bounds.left || rect.right > bounds.left + pane.clientWidth) {
        pane.scrollLeft += rect.left - bounds.left - (pane.clientWidth - rect.width) / 2;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [current, runs, scroll]);

  return (
    <div className="pdf-text-box" ref={host}>
      <div className="pdf-text-layer" ref={text} />
      <div className="pdf-match-layer" aria-hidden="true" ref={overlay} />
    </div>
  );
}
