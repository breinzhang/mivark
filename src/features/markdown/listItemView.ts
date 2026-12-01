import { listItemSchema, orderedListSchema } from '@milkdown/kit/preset/commonmark';
import { Plugin, TextSelection, type EditorState } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { $view } from '@milkdown/kit/utils';

export const mivarkOrderedListView = $view(orderedListSchema.node, () => (initial) => {
  const dom = document.createElement('ol');
  const render = (list: typeof initial) => {
    dom.start = list.attrs.order;
    dom.dataset.spread = String(list.attrs.spread);
    const markerLength = String(dom.start + list.childCount - 1).length + 1;
    dom.style.setProperty('--list-marker-chars', String(markerLength));
  };
  render(initial);
  return {
    dom,
    contentDOM: dom,
    update(next) {
      if (next.type !== initial.type) return false;
      render(next);
      return true;
    },
    ignoreMutation: (mutation) => mutation.type === 'attributes' && mutation.target === dom,
  };
});

function rightGutterAnchor(view: EditorView, event: PointerEvent): number | null {
  if (
    !event.isPrimary ||
    event.pointerType !== 'mouse' ||
    event.button !== 0 ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    !(event.target instanceof HTMLElement)
  )
    return null;
  const paragraph = event.target.closest('.milkdown-list-item-block .content-dom p');
  if (!paragraph) return null;
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return null;
  const start = view.state.doc.resolve(view.posAtDOM(paragraph, 0));
  if (hit.pos < start.start() || hit.pos > start.end()) return null;
  const caret = view.coordsAtPos(hit.pos, -1);
  return event.clientX >= caret.right + 8 ? hit.pos : null;
}

export function listMarkerSelectionPlugin(): Plugin {
  return new Plugin({
    view(view) {
      let selected = new Set<Element>();
      let gutterDrag: { pointer: number; anchor: number; doc: EditorState['doc'] } | null = null;
      // A click in a list paragraph's trailing whitespace can place a caret
      // without starting a native drag. Anchor that gesture at the same caret
      // and extend the text selection as the pointer reaches the next items.
      const startDrag = (event: PointerEvent) => {
        if (!view.editable) return;
        const anchor = rightGutterAnchor(view, event);
        if (anchor === null) return;
        event.preventDefault();
        view.dom.setPointerCapture(event.pointerId);
        const { doc } = view.state;
        gutterDrag = { pointer: event.pointerId, anchor, doc };
        view.focus();
        view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, anchor)));
      };
      const moveDrag = (event: PointerEvent) => {
        if (gutterDrag?.pointer !== event.pointerId || gutterDrag.doc !== view.state.doc) return;
        const { doc, selection } = view.state;
        const bounds = view.dom.getBoundingClientRect();
        const hit = view.posAtCoords({
          left: Math.min(bounds.right - 1, Math.max(bounds.left + 1, event.clientX)),
          top: event.clientY,
        });
        if (!hit) return;
        const next = TextSelection.between(doc.resolve(gutterDrag.anchor), doc.resolve(hit.pos));
        if (!selection.eq(next)) view.dispatch(view.state.tr.setSelection(next));
      };
      const endDrag = (event: PointerEvent) => {
        if (gutterDrag?.pointer === event.pointerId) gutterDrag = null;
      };
      view.dom.addEventListener('pointerdown', startDrag);
      view.dom.addEventListener('pointermove', moveDrag);
      view.dom.addEventListener('lostpointercapture', endDrag);
      const paint = () => {
        const { doc, selection } = view.state;
        const markers = new Set<Element>();
        if (selection instanceof TextSelection && !selection.empty) {
          const { from, to } = selection;
          doc.nodesBetween(from, to, (node, pos) => {
            if (node.type.name !== 'list_item' || !node.firstChild) return;
            const firstBlockEnd = pos + 1 + node.firstChild.nodeSize;
            if (from >= firstBlockEnd || (from > pos + 2 && to < firstBlockEnd)) return;
            const container = view.nodeDOM(pos);
            if (container instanceof HTMLElement && container.firstElementChild)
              markers.add(container.firstElementChild);
          });
        }
        for (const item of selected) {
          if (!markers.has(item)) item.classList.remove('mivark-list-marker-selected');
        }
        for (const item of markers) {
          if (!selected.has(item)) item.classList.add('mivark-list-marker-selected');
        }
        selected = markers;
      };
      return {
        update(next, previous) {
          if (previous.doc !== next.state.doc || !previous.selection.eq(next.state.selection))
            paint();
        },
        destroy() {
          view.dom.removeEventListener('pointerdown', startDrag);
          view.dom.removeEventListener('pointermove', moveDrag);
          view.dom.removeEventListener('lostpointercapture', endDrag);
        },
      };
    },
  });
}

/** Native task controls and lightweight markers, without one Vue app per item. */
export const mivarkListItemView = $view(listItemSchema.node, () => (initial, view, getPos) => {
  let node = initial;
  const dom = document.createElement('div');
  dom.className = 'milkdown-list-item-block';
  const item = document.createElement('li');
  item.className = 'list-item';
  const marker = document.createElement('div');
  marker.className = 'label-wrapper';
  marker.contentEditable = 'false';
  const children = document.createElement('div');
  children.className = 'children';
  const contentDOM = document.createElement('div');
  contentDOM.className = 'content-dom';
  contentDOM.dataset.contentDom = 'true';
  children.appendChild(contentDOM);
  item.append(marker, children);
  dom.appendChild(item);
  const render = () => {
    dom.dataset.spread = String(node.attrs.spread);
    const orderedLabel = node.attrs.listType === 'ordered' ? String(node.attrs.label) : '';
    marker.replaceChildren();
    if (typeof node.attrs.checked === 'boolean') {
      delete item.dataset.label;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = node.attrs.checked;
      input.disabled = !view.editable;
      input.setAttribute('aria-label', node.textContent || '任务');
      input.addEventListener('change', () => {
        const pos = getPos();
        if (pos === undefined || !view.editable) return;
        view.dispatch(view.state.tr.setNodeAttribute(pos, 'checked', input.checked));
      });
      marker.appendChild(input);
    } else {
      item.dataset.label = orderedLabel || '•';
    }
  };
  render();
  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type) return false;
      const changed = !next.sameMarkup(node) || next.textContent !== node.textContent;
      node = next;
      if (changed) render();
      return true;
    },
    stopEvent: (event) => marker.contains(event.target as Node),
    ignoreMutation: (mutation) =>
      mutation.type !== 'selection' &&
      (marker.contains(mutation.target) ||
        (mutation.type === 'attributes' && mutation.target === item)),
    selectNode: () => item.classList.add('ProseMirror-selectednode'),
    deselectNode: () => item.classList.remove('ProseMirror-selectednode'),
  };
});
