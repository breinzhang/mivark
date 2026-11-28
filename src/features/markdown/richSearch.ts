import type { EditorState as SearchState } from '@codemirror/state';
import type { SearchQuery } from '@codemirror/search';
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
  const search = installIndexedSearch<RichMatch>(host, {
    focus: () => view.focus(),
    selectedText() {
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
      if (!matches.length && searchDecorations.getState(view.state) === DecorationSet.empty) return;
      const codeBlocks = new Map<number, { from: number; to: number; active: boolean }>();
      const marks: Decoration[] = [];
      for (const match of matches) {
        if (match.codeBlock) {
          const { from, to } = match.codeBlock;
          if (!codeBlocks.has(from) || match === active) {
            codeBlocks.set(from, { from, to, active: match === active });
          }
        } else {
          const cls = match === active ? 'rich-search-active' : 'rich-search-match';
          marks.push(Decoration.inline(match.from, match.to, { class: cls }));
        }
      }
      for (const { from, to, active } of codeBlocks.values()) {
        const cls = active ? 'rich-search-code-active' : 'rich-search-code-match';
        marks.push(Decoration.node(from, to, { class: cls }));
      }
      const decorations = DecorationSet.create(view.state.doc, marks);
      view.dispatch(view.state.tr.setMeta(searchDecorations, decorations));
    },
    reveal(match) {
      const code = match.codeBlock ? view.nodeDOM(match.codeBlock.from) : null;
      const rect =
        code instanceof Element ? code.getBoundingClientRect() : view.coordsAtPos(match.from);
      scrollToMatch(rect, scroller);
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
