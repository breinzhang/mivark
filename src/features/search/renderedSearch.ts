import type { EditorState } from '@codemirror/state';
import type { SearchQuery } from '@codemirror/search';
import {
  installIndexedSearch,
  scrollToMatch,
  searchMatches,
  searchText,
  type SearchMatch,
} from './indexedSearch';

const BLOCK = 'p, h1, h2, h3, h4, h5, h6, li, td, th, pre, blockquote, dt, dd';
const EXCLUDED = 'svg, [hidden], .img-placeholder';

type PaintMatches = (matches: Range[], active?: Range) => void;

function nativePainter(registry: HighlightRegistry): PaintMatches {
  const getHighlight = (name: string, priority: number) => {
    const existing = registry.get(name);
    if (existing) return existing;
    const highlight = new Highlight();
    highlight.priority = priority;
    registry.set(name, highlight);
    return highlight;
  };
  const all = getHighlight('mivark-find', 0);
  const current = getHighlight('mivark-find-active', 1);
  let previous: Range[] = [];
  let previousActive: Range | undefined;
  return (matches, active) => {
    // The registry is shared by every reader in the window.
    if (previousActive) current.delete(previousActive);
    if (previous !== matches) {
      for (const range of previous) all.delete(range);
      for (const range of matches) if (range !== active) all.add(range);
    } else if (previousActive) {
      all.add(previousActive);
    }
    if (active) {
      all.delete(active);
      current.add(active);
    }
    previous = matches;
    previousActive = active;
  };
}

function fallbackPainter(host: HTMLElement, scroller: HTMLElement, root: HTMLElement) {
  const layer = document.createElement('div');
  layer.className = 'reader-search-layer';
  layer.setAttribute('aria-hidden', 'true');
  host.append(layer);

  let matches: Range[] = [];
  let active: Range | undefined;
  let frame = 0;
  const schedulePaint = () => {
    if (frame || !matches.length) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const bounds = layer.getBoundingClientRect();
      const { left: scrollLeft, top: scrollTop } = scroller.getBoundingClientRect();
      const leftEdge = scrollLeft + scroller.clientLeft;
      const topEdge = scrollTop + scroller.clientTop;
      const rightEdge = leftEdge + scroller.clientWidth;
      const bottomEdge = topEdge + scroller.clientHeight;
      const fragment = document.createDocumentFragment();
      for (const range of matches) {
        const scrollBox = range.startContainer.parentElement?.closest('pre, .table-scroll');
        const clip = scrollBox?.getBoundingClientRect();
        for (const rect of range.getClientRects()) {
          const left = Math.max(rect.left, clip?.left ?? leftEdge, leftEdge);
          const right = Math.min(rect.right, clip?.right ?? rightEdge, rightEdge);
          const top = Math.max(rect.top, clip?.top ?? topEdge, topEdge);
          const bottom = Math.min(rect.bottom, clip?.bottom ?? bottomEdge, bottomEdge);
          if (right <= left || bottom <= top) continue;
          const mark = document.createElement('span');
          mark.className = range === active ? 'rich-search-active' : 'rich-search-match';
          mark.style.left = `${left - bounds.left}px`;
          mark.style.top = `${top - bounds.top}px`;
          mark.style.width = `${right - left}px`;
          mark.style.height = `${bottom - top}px`;
          fragment.append(mark);
        }
      }
      layer.replaceChildren(fragment);
    });
  };
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePaint) : null;
  resize?.observe(root);
  resize?.observe(scroller);
  scroller.addEventListener('scroll', schedulePaint, { capture: true, passive: true });
  return {
    paint(next: Range[], nextActive?: Range) {
      matches = next;
      active = nextActive;
      if (matches.length) schedulePaint();
      else layer.replaceChildren();
    },
    destroy() {
      cancelAnimationFrame(frame);
      resize?.disconnect();
      scroller.removeEventListener('scroll', schedulePaint, true);
      layer.remove();
    },
  };
}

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
  // Windows WebViews can expose the registry without painting Markdown reader matches.
  const native =
    registry && typeof Highlight === 'function' && !/Windows/i.test(navigator.userAgent)
      ? nativePainter(registry)
      : null;
  const fallback = native ? null : fallbackPainter(host, scroller, root);
  let chunks: ReturnType<typeof indexText> | null = null;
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
      (native ?? fallback?.paint)?.(matches, active);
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
    search.destroy();
    fallback?.destroy();
  };
}
