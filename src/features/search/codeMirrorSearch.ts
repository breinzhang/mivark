import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchPanelOpen,
  selectMatches,
  setSearchQuery,
} from '@codemirror/search';
import { runScopeHandlers, type EditorView } from '@codemirror/view';
import { searchMatches } from './indexedSearch';
import { createSearchBar } from './searchBar';

const panels = new WeakMap<EditorView, ReturnType<typeof createSearchBar>>();
const COUNT_LIMIT = 10_000;

export function openCodeMirrorSearch(view: EditorView, replace: boolean): void {
  openSearchPanel(view);
  if (replace) panels.get(view)?.setReplaceOpen(true);
}

export const codeMirrorSearch = search({
  top: true,
  createPanel(view) {
    const bar = createSearchBar({
      query: getSearchQuery(view.state),
      onQuery: (query) => view.dispatch({ effects: setSearchQuery.of(query) }),
      navigate: (direction) => (direction === 1 ? findNext(view) : findPrevious(view)),
      close: () => closeSearchPanel(view),
      selectAll: view.state.readOnly ? undefined : () => selectMatches(view),
      replace: view.state.readOnly
        ? undefined
        : (all) => {
            if (all) {
              replaceAll(view);
            } else {
              const before = view.state.doc;
              if (replaceNext(view) && before === view.state.doc) replaceNext(view);
            }
          },
    });
    bar.dom.addEventListener('keydown', (event) => {
      if (!event.defaultPrevented && runScopeHandlers(view, event, 'search-panel')) {
        event.preventDefault();
      }
    });
    panels.set(view, bar);

    let query = getSearchQuery(view.state);
    let matches = new Map<number, { to: number; index: number }>();
    let capped = false;
    const countMatches = () => {
      matches = new Map();
      capped = false;
      if (!query.valid) return;
      for (const { from, to } of searchMatches(query, view.state)) {
        if (matches.size >= COUNT_LIMIT) {
          capped = true;
          break;
        }
        matches.set(from, { to, index: matches.size + 1 });
      }
    };
    const updateCount = () => {
      const { from, to } = view.state.selection.main;
      const match = matches.get(from);
      bar.setCount(match?.to === to ? match.index : 0, matches.size, capped);
    };

    return {
      dom: bar.dom,
      top: true,
      mount() {
        countMatches();
        updateCount();
        bar.focus();
      },
      update(update) {
        const next = getSearchQuery(update.state);
        if (!query.eq(next) || update.docChanged) {
          query = next;
          bar.setQuery(query);
          countMatches();
        }
        updateCount();
      },
      destroy() {
        bar.dispose();
        panels.delete(view);
      },
    };
  },
});

export function closeCodeMirrorSearch(view: EditorView): void {
  if (searchPanelOpen(view.state)) closeSearchPanel(view);
}
