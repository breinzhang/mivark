import { useEffect, useState, type RefObject } from 'react';
import { SearchQuery } from '@codemirror/search';
import {
  AbortException,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import { searchMatches, searchText } from '../search/indexedSearch';
import { createSearchBar } from '../search/searchBar';
import { registerSearchTarget, searchCache } from '../search/searchRouting';

export interface PdfMatch {
  page: number;
  first: { item: number; offset: number };
  last: { item: number; offset: number };
}

interface TextRun {
  item: number;
  start: number;
  end: number;
}

interface PdfSearchView {
  byPage: ReadonlyMap<number, PdfMatch[]>;
  current?: PdfMatch;
}

const MATCH_LIMIT = 10_000;
const EMPTY: PdfSearchView = { byPage: new Map() };

async function readPageText(page: PDFPageProxy, signal: AbortSignal) {
  const reader = (
    page.streamTextContent() as ReadableStream<Awaited<ReturnType<PDFPageProxy['getTextContent']>>>
  ).getReader();
  const parts: string[] = [];
  const runs: TextRun[] = [];
  let offset = 0;
  let itemIndex = 0;
  const cancel = () =>
    void reader.cancel(new AbortException('PDF search cancelled')).catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      for (const item of value.items) {
        if (!('str' in item)) continue;
        if (item.str) {
          parts.push(item.str);
          runs.push({ item: itemIndex, start: offset, end: offset + item.str.length });
          offset += item.str.length;
        }
        if (item.hasEOL) {
          parts.push(' ');
          offset++;
        }
        itemIndex++;
      }
    }
    return { text: parts.join(''), runs };
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function firstRunAfter(runs: TextRun[], offset: number): number {
  let left = 0;
  let right = runs.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (runs[middle]!.end <= offset) left = middle + 1;
    else right = middle;
  }
  return left;
}

async function findPdfMatches(pdf: PDFDocumentProxy, query: SearchQuery, signal: AbortSignal) {
  const matches: PdfMatch[] = [];
  const byPage = new Map<number, PdfMatch[]>();
  let hasText = false;
  let incomplete = false;

  for (let index = 0; index < pdf.numPages; index++) {
    if (signal.aborted) break;
    let pageText: Awaited<ReturnType<typeof readPageText>>;
    try {
      const page = await pdf.getPage(index + 1);
      if (signal.aborted) break;
      pageText = await readPageText(page, signal);
    } catch {
      incomplete = true;
      continue;
    }
    if (signal.aborted) break;
    const { text, runs } = pageText;
    if (!text.trim()) continue;
    hasText = true;
    const pageMatches: PdfMatch[] = [];
    for (const { from, to } of searchMatches(query, searchText(text))) {
      const first = runs[firstRunAfter(runs, from)];
      let lastIndex = firstRunAfter(runs, to - 1);
      if (!runs[lastIndex] || runs[lastIndex]!.start >= to) lastIndex--;
      const last = runs[lastIndex];
      if (!first || !last || first.start >= to) continue;
      if (matches.length === MATCH_LIMIT) return { matches, byPage, hasText, incomplete: true };
      if (pageMatches.length === 0) byPage.set(index, pageMatches);
      const match: PdfMatch = {
        page: index,
        first: { item: first.item, offset: Math.max(0, from - first.start) },
        last: { item: last.item, offset: Math.min(last.end, to) - last.start },
      };
      matches.push(match);
      pageMatches.push(match);
    }
  }
  return { matches, byPage, hasText, incomplete };
}

export function usePdfSearch(
  pdf: PDFDocumentProxy,
  host: RefObject<HTMLElement | null>,
  scroll: RefObject<HTMLDivElement | null>,
  reveal: (page: number) => void,
): PdfSearchView {
  const [view, setView] = useState(EMPTY);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const cache = searchCache(element);
    const saved = cache?.load();
    let task: AbortController | undefined;
    let timer: number | undefined;
    let result: Awaited<ReturnType<typeof findPdfMatches>> | undefined;
    let current = -1;
    let query = new SearchQuery({ search: '', literal: true });

    const stop = () => {
      task?.abort();
      window.clearTimeout(timer);
      result = undefined;
      current = -1;
    };
    const close = () => {
      stop();
      cache?.clear();
      bar.dom.hidden = true;
      bar.setCount(0, 0);
      setView(EMPTY);
      scroll.current?.focus({ preventScroll: true });
    };
    const search = (next: SearchQuery, restoreIndex = -1) => {
      query = next;
      stop();
      current = restoreIndex;
      setView(EMPTY);
      const term = query.search.trim();
      if (!term) {
        bar.setCount(0, 0);
        return;
      }
      const { signal } = (task = new AbortController());
      bar.setCount(0, 0, false, 'pdfSearchRunning');
      timer = window.setTimeout(() => {
        void findPdfMatches(pdf, new SearchQuery({ ...query, search: term }), signal)
          .then((found) => {
            if (signal.aborted) return;
            result = found;
            current = Math.min(current, found.matches.length - 1);
            setView({ byPage: found.byPage, current: found.matches[current] });
            const status = found.matches.length
              ? undefined
              : found.incomplete
                ? 'pdfSearchIncomplete'
                : found.hasText
                  ? undefined
                  : 'pdfSearchNoText';
            bar.setCount(current + 1, found.matches.length, found.incomplete, status);
          })
          .catch(() => {
            if (!signal.aborted) bar.setCount(0, 0, false, 'pdfSearchFailed');
          });
      }, 150);
    };
    const bar = createSearchBar({
      literal: true,
      query: saved?.query,
      onQuery: search,
      navigate(direction) {
        const count = result?.matches.length ?? 0;
        if (!result || !count) return;
        current =
          current < 0 && direction === -1 ? count - 1 : (current + direction + count) % count;
        const match = result.matches[current]!;
        setView({ byPage: result.byPage, current: match });
        bar.setCount(current + 1, count, result.incomplete);
        reveal(match.page);
      },
      close,
    });
    bar.dom.hidden = !saved;
    element.append(bar.dom);
    if (saved) search(saved.query, saved.index);
    const unregister = registerSearchTarget(
      element,
      () => {
        if (bar.dom.hidden) {
          bar.dom.hidden = false;
          search(query);
        }
        bar.focus();
      },
      close,
    );
    return () => {
      if (!bar.dom.hidden && cache?.canSave()) cache.save({ query, index: current });
      else cache?.clear();
      stop();
      unregister();
      bar.dispose();
      bar.dom.remove();
    };
  }, [host, pdf, reveal, scroll]);

  return view;
}
