import { SearchQuery } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { createSearchBar } from './searchBar';
import { registerSearchTarget } from './searchRouting';

export type SearchMatch = { from: number; to: number; match?: RegExpExecArray };

export function searchText(text: string): EditorState {
  // One text chunk may contain line breaks, including those in code blocks.
  return EditorState.create({ doc: text });
}

export function* searchMatches(query: SearchQuery, state: EditorState): Iterable<SearchMatch> {
  const cursor: Iterator<SearchMatch> = query.getCursor(state);
  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    yield result.value;
  }
}

export function scrollToMatch(rect: { top: number; bottom: number }, scroller: HTMLElement): void {
  const bounds = scroller.getBoundingClientRect();
  if (rect.top >= bounds.top && rect.bottom <= bounds.bottom) return;
  scroller.scrollTop += rect.top - bounds.top - (bounds.height - (rect.bottom - rect.top)) / 2;
}

const MATCH_LIMIT = 10_000;

export function installIndexedSearch<T>(
  host: HTMLElement,
  target: {
    focus(): void;
    selectedText?(): string;
    matches(query: SearchQuery): Iterable<T>;
    highlight(matches: T[], active?: T): void;
    reveal(match: T): void;
    replace?: (matches: Iterable<T>, query: SearchQuery) => void;
  },
) {
  let query = new SearchQuery({ search: '' });
  let matches: T[] = [];
  let index = -1;
  let capped = false;

  const updateHighlight = () => {
    target.highlight(matches, matches[index]);
    bar.setCount(index + 1, matches.length, capped);
  };

  const refresh = (keepPosition = false) => {
    if (bar.dom.hidden) return;
    matches = [];
    capped = false;
    if (query.valid) {
      for (const match of target.matches(query)) {
        if (matches.length >= MATCH_LIMIT) {
          capped = true;
          break;
        }
        matches.push(match);
      }
    }
    index = keepPosition ? Math.min(index, matches.length - 1) : -1;
    updateHighlight();
  };

  const close = () => {
    if (bar.dom.hidden) return;
    if (bar.dom.contains(document.activeElement)) target.focus();
    bar.dom.hidden = true;
    matches = [];
    target.highlight([]);
  };

  const bar = createSearchBar({
    onQuery(next) {
      const patternChanged = !query.eq(new SearchQuery({ ...next, replace: query.replace }));
      query = next;
      if (patternChanged) refresh();
    },
    navigate(direction) {
      if (matches.length === 0) return;
      index =
        index === -1 && direction === -1
          ? matches.length - 1
          : (index + direction + matches.length) % matches.length;
      updateHighlight();
      target.reveal(matches[index]!);
    },
    close,
    replace: target.replace
      ? (all) => {
          const current = matches[Math.max(0, index)];
          if (current === undefined) return;
          // Keep the next result at the replaced position after refreshing.
          index = all ? -1 : Math.max(0, index);
          const replacements = all ? (capped ? target.matches(query) : matches) : [current];
          target.replace?.(replacements, query);
          refresh(true);
          const next = matches[index];
          if (next !== undefined) target.reveal(next);
        }
      : undefined,
  });
  bar.dom.hidden = true;
  host.prepend(bar.dom);

  const unregister = registerSearchTarget(
    host,
    (replace) => {
      if (bar.dom.hidden) {
        const selectedText = target.selectedText?.();
        if (selectedText && selectedText.length <= 100 && !selectedText.includes('\n')) {
          query = new SearchQuery({ ...query, search: selectedText });
          bar.setQuery(query);
        }
        bar.dom.hidden = false;
        refresh();
      }
      if (replace) bar.setReplaceOpen(true);
      bar.focus();
    },
    close,
  );

  return {
    refresh: () => refresh(true),
    destroy() {
      unregister();
      target.highlight([]);
      bar.dispose();
      bar.dom.remove();
    },
  };
}
