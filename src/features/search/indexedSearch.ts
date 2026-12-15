import { SearchQuery } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { createSearchBar } from './searchBar';
import { registerSearchTarget, searchCache } from './searchRouting';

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
  const cache = searchCache(host);
  const saved = cache?.load();
  let query = saved?.query ?? new SearchQuery({ search: '' });
  let restoringIndex = saved?.index;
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
    const desiredIndex = keepPosition ? (restoringIndex ?? index) : -1;
    index = Math.min(desiredIndex, matches.length - 1);
    if (index === restoringIndex) restoringIndex = undefined;
    updateHighlight();
  };

  const close = () => {
    if (bar.dom.hidden) return;
    if (bar.dom.contains(document.activeElement)) target.focus();
    bar.dom.hidden = true;
    matches = [];
    cache?.clear();
    target.highlight([]);
  };

  const bar = createSearchBar({
    query,
    onQuery(next) {
      const patternChanged = !query.eq(new SearchQuery({ ...next, replace: query.replace }));
      query = next;
      if (patternChanged) {
        restoringIndex = undefined;
        refresh();
      }
    },
    navigate(direction) {
      if (matches.length === 0) return;
      restoringIndex = undefined;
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
  bar.dom.hidden = !saved;
  host.prepend(bar.dom);
  if (saved) {
    bar.setReplaceOpen(!!saved.replaceOpen);
    refresh(true);
  }

  const onHostKeyDown = (event: KeyboardEvent) => {
    if (
      bar.dom.hidden ||
      event.key !== 'Escape' ||
      event.isComposing ||
      event.defaultPrevented ||
      (event.target instanceof Element &&
        event.target.closest('input, textarea, select') &&
        !bar.dom.contains(event.target))
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  host.addEventListener('keydown', onHostKeyDown, true);

  const unregister = registerSearchTarget(
    host,
    (replace) => {
      const selectedText = !bar.dom.contains(document.activeElement)
        ? target.selectedText?.()
        : undefined;
      const hasSelectedQuery =
        !!selectedText && selectedText.length <= 100 && !selectedText.includes('\n');
      const queryChanged = hasSelectedQuery && selectedText !== query.search;
      if (queryChanged) {
        query = new SearchQuery({ ...query, search: selectedText });
        bar.setQuery(query);
        restoringIndex = undefined;
      }
      if (bar.dom.hidden) {
        bar.dom.hidden = false;
        refresh();
      } else if (queryChanged) {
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
      if (!bar.dom.hidden && cache?.canSave()) {
        cache.save({ query, index: restoringIndex ?? index, replaceOpen: bar.replaceOpen });
      } else {
        cache?.clear();
      }
      host.removeEventListener('keydown', onHostKeyDown, true);
      unregister();
      target.highlight([]);
      bar.dispose();
      bar.dom.remove();
    },
  };
}
