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
import { keymap, runScopeHandlers, ViewPlugin, type EditorView } from '@codemirror/view';
import { Prec, StateEffect, StateField, type EditorState } from '@codemirror/state';
import { searchMatches } from './indexedSearch';
import { createSearchBar } from './searchBar';
import { registerEditorSelection } from '../../documents/editorRegistry';

const panels = new WeakMap<EditorView, ReturnType<typeof createSearchBar>>();
const restoredStates = new WeakSet<EditorState>();
const COUNT_LIMIT = 10_000;
const toggleReplace = StateEffect.define<boolean>();
const panelState = StateField.define<{ replaceOpen: boolean; selectedBySearch: boolean }>({
  create: () => ({ replaceOpen: false, selectedBySearch: false }),
  update(previous, transaction) {
    const open = searchPanelOpen(transaction.state);
    const replaceOpen =
      open &&
      (transaction.effects.find((effect) => effect.is(toggleReplace))?.value ??
        previous.replaceOpen);
    const selectedBySearch =
      open &&
      (transaction.selection
        ? transaction.isUserEvent('select.search') || transaction.isUserEvent('input.replace')
        : previous.selectedBySearch);
    return { replaceOpen, selectedBySearch };
  },
});

// CodeMirror can draw a selection even when the tab label owns focus.
export const dismissCodeMirrorSelection = ViewPlugin.define((view) => {
  const unregister = registerEditorSelection(view.dom, (target, force) => {
    const { main, ranges } = view.state.selection;
    if (
      (main.empty && ranges.length === 1) ||
      view.state.field(panelState, false)?.selectedBySearch ||
      (!force && view.contentDOM.contains(target))
    )
      return;
    view.dispatch({ selection: { anchor: main.head } });
  });
  return { destroy: unregister };
});

export function restoreCodeMirrorSearch(state: EditorState): EditorState {
  if (searchPanelOpen(state)) restoredStates.add(state);
  return state;
}

export function openCodeMirrorSearch(view: EditorView, replace: boolean): void {
  openSearchPanel(view);
  if (replace) {
    panels.get(view)?.setReplaceOpen(true);
    view.dispatch({ effects: toggleReplace.of(true) });
  }
}

const searchExtension = search({
  top: true,
  createPanel(view) {
    const bar = createSearchBar({
      query: getSearchQuery(view.state),
      onQuery: (query) => view.dispatch({ effects: setSearchQuery.of(query) }),
      navigate: (direction) => (direction === 1 ? findNext(view) : findPrevious(view)),
      close: () => closeCodeMirrorSearch(view),
      onReplaceToggle: (open) => view.dispatch({ effects: toggleReplace.of(open) }),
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
        if (restoredStates.delete(view.state)) {
          bar.setReplaceOpen(view.state.field(panelState).replaceOpen);
        } else {
          bar.focus();
        }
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
export const codeMirrorSearch = [
  panelState,
  searchExtension,
  dismissCodeMirrorSelection,
  Prec.high(keymap.of([{ key: 'Escape', run: closeCodeMirrorSearch }])),
];

export function closeCodeMirrorSearch(view: EditorView): boolean {
  if (!searchPanelOpen(view.state)) return false;
  const searchSelection = view.state.field(panelState).selectedBySearch;
  closeSearchPanel(view);
  if (searchSelection) {
    view.dispatch({ selection: { anchor: view.state.selection.main.head } });
  }
  return true;
}
