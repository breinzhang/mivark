import { StateEffect, StateField, type EditorState as SearchState } from '@codemirror/state';
import type { SearchQuery } from '@codemirror/search';
import {
  Decoration as CodeDecoration,
  EditorView as CodeEditorView,
  type DecorationSet as CodeDecorationSet,
} from '@codemirror/view';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import {
  installIndexedSearch,
  scrollToMatch,
  searchMatches,
  searchText,
  type SearchMatch,
} from '../search/indexedSearch';

const searchDecorations = new PluginKey<DecorationSet>('mivark-search');

export const setCodeSearchMarks = StateEffect.define<CodeDecorationSet>();
export const codeSearchMarks = StateField.define<CodeDecorationSet>({
  create: () => CodeDecoration.none,
  update(marks, transaction) {
    return (
      transaction.effects.find((effect) => effect.is(setCodeSearchMarks))?.value ??
      marks.map(transaction.changes)
    );
  },
  provide: (field) => CodeEditorView.decorations.from(field),
});

export function codeSearchMarksFrom(decorations: readonly Decoration[]): CodeDecorationSet {
  return (
    decorations.find((decoration) => decoration.spec.codeSearchMarks)?.spec.codeSearchMarks ??
    CodeDecoration.none
  );
}

export function richSearchPlugin() {
  return new Plugin({
    key: searchDecorations,
    state: {
      init: () => DecorationSet.empty,
      apply: (transaction, decorations: DecorationSet) =>
        transaction.getMeta(searchDecorations) ??
        decorations.map(transaction.mapping, transaction.doc),
    },
    props: {
      decorations: (state) => searchDecorations.getState(state),
    },
  });
}

type RichMatch = SearchMatch & { codeBlock?: { from: number; to: number } };

function indexDocument(doc: ProseNode) {
  const blocks: Array<{ text: SearchState; offset: number; codeBlock?: RichMatch['codeBlock'] }> =
    [];
  doc.descendants((block, pos) => {
    if (!block.isTextblock) return;
    let text = '';
    let offset = pos + 1;
    const codeBlock = block.type.spec.code ? { from: pos, to: pos + block.nodeSize } : undefined;
    block.forEach((node, index) => {
      if (node.isText) {
        text += node.text ?? '';
      } else {
        // A non-text inline node occupies document positions without text.
        if (text) blocks.push({ text: searchText(text), offset, codeBlock });
        text = '';
        offset = pos + 1 + index + node.nodeSize;
      }
    });
    if (text) blocks.push({ text: searchText(text), offset, codeBlock });
    return false;
  });
  return blocks;
}

function replacementText(query: SearchQuery, match?: RegExpExecArray): string {
  const text = query.replace.replace(/\\([nrt\\])/g, (_, ch) => {
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    return '\\';
  });
  if (!match) return text;
  return text.replace(/\$([$&]|\d{1,2})/g, (token, index: string) => {
    if (index === '$') return '$';
    if (index === '&') return match[0];
    const capture = Number(index);
    if (capture > 0 && capture < match.length) return match[capture] ?? '';
    const first = Number(index[0]);
    if (index.length === 2 && first > 0 && first < match.length) {
      return (match[first] ?? '') + index[1];
    }
    return token;
  });
}

export function installRichSearch(
  host: HTMLElement,
  scroller: HTMLElement,
  view: EditorView,
  onChange: (refresh: () => void) => () => void,
) {
  let indexedDoc: ProseNode | null = null;
  let blocks: ReturnType<typeof indexDocument> = [];
  let codeMountObserver: MutationObserver | undefined;
  const stopWaitingForCodeMount = () => {
    codeMountObserver?.disconnect();
    codeMountObserver = undefined;
  };
  const search = installIndexedSearch<RichMatch>(host, {
    focus: () => view.focus(),
    selectedText() {
      const activeCode = document.activeElement?.closest<HTMLElement>(
        '.milkdown-code-block .cm-editor',
      );
      if (activeCode && host.contains(activeCode)) {
        const editor = CodeEditorView.findFromDOM(activeCode);
        if (editor) {
          const { from, to } = editor.state.selection.main;
          return editor.state.sliceDoc(from, to);
        }
      }
      const domSelection = document.getSelection();
      if (
        domSelection &&
        !domSelection.isCollapsed &&
        domSelection.anchorNode &&
        domSelection.focusNode &&
        view.dom.contains(domSelection.anchorNode) &&
        view.dom.contains(domSelection.focusNode)
      ) {
        return domSelection.toString();
      }
      const { from, to } = view.state.selection;
      return view.state.doc.textBetween(from, to, '\n');
    },
    *matches(query) {
      if (indexedDoc !== view.state.doc) {
        indexedDoc = view.state.doc;
        blocks = indexDocument(indexedDoc);
      }
      for (const { text, offset, codeBlock } of blocks) {
        for (const result of searchMatches(query, text)) {
          if (result.from === result.to) continue;
          yield {
            ...result,
            from: offset + result.from,
            to: offset + result.to,
            codeBlock,
          };
        }
      }
    },
    highlight(matches, active) {
      stopWaitingForCodeMount();
      if (!matches.length && searchDecorations.getState(view.state) === DecorationSet.empty) return;
      const codeBlocks = new Map<number, { to: number; matches: RichMatch[] }>();
      const marks: Decoration[] = [];
      for (const match of matches) {
        if (match.codeBlock) {
          const { from, to } = match.codeBlock;
          let block = codeBlocks.get(from);
          if (!block) {
            block = { to, matches: [] };
            codeBlocks.set(from, block);
          }
          block.matches.push(match);
        } else {
          const cls = match === active ? 'rich-search-active' : 'rich-search-match';
          marks.push(Decoration.inline(match.from, match.to, { class: cls }));
        }
      }
      for (const [from, block] of codeBlocks) {
        const dom = view.nodeDOM(from);
        if (dom instanceof HTMLElement && dom.classList.contains('milkdown-code-block')) {
          const offset = from + 1;
          const ranges = block.matches.map((match) =>
            CodeDecoration.mark({
              class: match === active ? 'rich-search-active' : 'rich-search-match',
            }).range(match.from - offset, match.to - offset),
          );
          const cls =
            active && block.matches.includes(active)
              ? 'rich-search-code-active'
              : 'rich-search-code-match';
          marks.push(
            Decoration.node(
              from,
              block.to,
              { class: cls },
              {
                codeSearchMarks: CodeDecoration.set(ranges),
              },
            ),
          );
        } else {
          // Large documents use a plain ProseMirror code node with contentDOM.
          for (const match of block.matches) {
            const cls = match === active ? 'rich-search-active' : 'rich-search-match';
            marks.push(Decoration.inline(match.from, match.to, { class: cls }));
          }
        }
      }
      const decorations = DecorationSet.create(view.state.doc, marks);
      view.dispatch(view.state.tr.setMeta(searchDecorations, decorations));
    },
    reveal(match) {
      const block = match.codeBlock;
      const code = block ? view.nodeDOM(block.from) : null;
      if (block && code instanceof HTMLElement && code.classList.contains('milkdown-code-block')) {
        const from = match.from - block.from - 1;
        const revealInEditor = () => {
          const editorDOM = code.querySelector<HTMLElement>('.cm-editor');
          const editor = editorDOM && CodeEditorView.findFromDOM(editorDOM);
          if (!editor?.dom.getClientRects().length) return false;
          editor.dispatch({ effects: CodeEditorView.scrollIntoView(from, { y: 'nearest' }) });
          return true;
        };
        if (revealInEditor()) return;
        if (code.querySelector('.milkdown-code-block-placeholder')) {
          // Scrolling to the block triggers its lazy mount. Reveal the exact
          // offset once CodeMirror replaces the placeholder and can measure it.
          codeMountObserver = new MutationObserver(() => {
            if (revealInEditor()) stopWaitingForCodeMount();
          });
          codeMountObserver.observe(code, { childList: true, subtree: true });
        }
        scrollToMatch(code.getBoundingClientRect(), scroller);
        return;
      }
      scrollToMatch(view.coordsAtPos(match.from), scroller);
    },
    replace(matches, query) {
      const transaction = view.state.tr;
      for (const { from, to, match } of [...matches].reverse()) {
        transaction.insertText(replacementText(query, match), from, to);
      }
      if (transaction.docChanged) view.dispatch(transaction);
    },
  });
  const offChange = onChange(() => {
    // The change hook runs inside the ProseMirror view update. Defer dispatch
    // of the decoration transaction until the editor has finished updating.
    queueMicrotask(() => {
      if (!disposed && indexedDoc !== view.state.doc) search.refresh();
    });
  });
  let disposed = false;
  return () => {
    disposed = true;
    offChange();
    search.destroy();
  };
}
