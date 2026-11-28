import type { EditorState } from '@codemirror/state';
import type { SearchQuery } from '@codemirror/search';
import {
  installIndexedSearch,
  scrollToMatch,
  searchMatches,
  searchText,
  type SearchMatch,
} from './indexedSearch';

const BLOCK = 'p, h1, h2, h3, h4, h5, h6, li, td, th, pre, blockquote';
const EXCLUDED = 'svg, [hidden], .img-placeholder';

function indexText(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const chunks: Array<{ text: EditorState; nodes: Array<{ node: Text; offset: number }> }> = [];
  let previousBlock: Element | null = null;
  let text = '';
  let nodes: Array<{ node: Text; offset: number }> = [];
  const finishBlock = () => {
    if (text.trim()) chunks.push({ text: searchText(text), nodes });
    text = '';
    nodes = [];
  };
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (!parent || parent.closest(EXCLUDED) || !node.data) continue;
    const block = parent.closest(BLOCK) ?? root;
    if (block !== previousBlock) {
      finishBlock();
      previousBlock = block;
    }
    nodes.push({ node, offset: text.length });
    text += !block.matches('pre') ? node.data.replace(/\n/g, ' ') : node.data;
  }
  finishBlock();
  return chunks;
}

function makeRange(nodes: Array<{ node: Text; offset: number }>, match: SearchMatch): Range {
  const at = (position: number) => {
    let low = 0;
    let high = nodes.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (nodes[mid]!.offset <= position) low = mid;
      else high = mid;
    }
    return nodes[low]!;
  };
  const start = at(match.from);
  const end = at(match.to - 1);
  const range = document.createRange();
  range.setStart(start.node, match.from - start.offset);
  range.setEnd(end.node, match.to - end.offset);
  return range;
}

export function installRenderedSearch(host: HTMLElement, scroller: HTMLElement, root: HTMLElement) {
  const registry = globalThis.CSS?.highlights;
  let selected: Range | undefined;
  let chunks: ReturnType<typeof indexText> | null = null;
  const clearSelection = () => {
    const selection = document.getSelection();
    if (selected && selection?.rangeCount && selection.getRangeAt(0) === selected) {
      selection.removeAllRanges();
    }
    selected = undefined;
  };
  const search = installIndexedSearch(host, {
    focus: () => scroller.focus({ preventScroll: true }),
    selectedText() {
      const selection = document.getSelection();
      return root.contains(selection?.anchorNode ?? null) ? (selection?.toString() ?? '') : '';
    },
    *matches(query: SearchQuery) {
      chunks ??= indexText(root);
      for (const { text, nodes } of chunks) {
        for (const match of searchMatches(query, text)) {
          if (match.from !== match.to) yield makeRange(nodes, match);
        }
      }
    },
    highlight(matches, active) {
      if (registry) {
        registry.delete('mivark-find');
        registry.delete('mivark-find-active');
        if (matches.length) registry.set('mivark-find', new Highlight(...matches));
        if (active) {
          const highlight = new Highlight(active);
          highlight.priority = 1;
          registry.set('mivark-find-active', highlight);
        }
      } else {
        clearSelection();
        if (active) {
          const selection = document.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(active);
          selected = active;
        }
      }
    },
    reveal: (range) => scrollToMatch(range.getBoundingClientRect(), scroller),
  });
  const observer = new MutationObserver(() => {
    chunks = null;
    search.refresh();
  });
  observer.observe(root, { subtree: true, characterData: true, childList: true });

  return () => {
    observer.disconnect();
    clearSelection();
    search.destroy();
  };
}
