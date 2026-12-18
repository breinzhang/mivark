import { t } from '../../shared/i18n/locale';
import { listItemSchema, orderedListSchema } from '@milkdown/kit/preset/commonmark';
import { extendListItemSchemaForTask } from '@milkdown/kit/preset/gfm';
import { Plugin, TextSelection, type EditorState } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { $view } from '@milkdown/kit/utils';

/**
 * CommonMark allows list items to start with nested lists or other blocks
 * (e.g. `- 1) foo`, `1. 1) foo`) and also allows empty list items (e.g. `1)`).
 * Using `block+` avoids ProseMirror injecting a synthetic leading empty
 * paragraph that Milkdown would serialize as `<br />` and corrupt nested blocks.
 */
export const mivarkListItemSchema = extendListItemSchemaForTask.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    content: 'block+',
    attrs: {
      ...base.attrs,
      empty: {
        default: false,
        validate: 'boolean',
      },
    },
    parseMarkdown: {
      ...base.parseMarkdown,
      runner: (state, node, type) => {
        const empty = !node.children || node.children.length === 0;
        if (!empty) {
          base.parseMarkdown.runner(state, node, type);
          return;
        }
        const hasLabel = node.label !== null && node.label !== undefined;
        const label = hasLabel ? `${String(node.label)}.` : '•';
        const listType = hasLabel ? 'ordered' : 'bullet';
        const spread = node.spread ?? true;
        const checked =
          node.checked !== null && node.checked !== undefined ? Boolean(node.checked) : null;
        state.openNode(type, { label, listType, spread, checked, empty: true });
        state.closeNode();
      },
    },
    toMarkdown: {
      ...base.toMarkdown,
      runner: (state, node) => {
        const isSyntheticEmpty =
          node.attrs.empty &&
          node.childCount === 1 &&
          node.firstChild?.type.name === 'paragraph' &&
          node.firstChild.content.size === 0;
        if (isSyntheticEmpty) {
          state.addNode('listItem', [], undefined, {
            spread: node.attrs.spread,
            ...(node.attrs.checked !== null && node.attrs.checked !== undefined
              ? { checked: node.attrs.checked }
              : {}),
          });
          return;
        }
        base.toMarkdown.runner(state, node);
      },
    },
  };
});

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

const listParagraph = '.milkdown-list-item-block .content-dom > p';

function listGutterAnchor(view: EditorView, event: PointerEvent): number | null {
  if (
    !event.isPrimary ||
    event.pointerType !== 'mouse' ||
    event.button !== 0 ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    !(event.target instanceof HTMLElement) ||
    event.target.closest('[contenteditable="false"]')
  )
    return null;
  let paragraph = event.target.closest(listParagraph);
  if (!paragraph && (event.target === view.dom || event.target.closest('ul, ol'))) {
    paragraph =
      Array.from(view.dom.querySelectorAll(listParagraph)).find((candidate) => {
        const bounds = candidate.getBoundingClientRect();
        return (
          event.clientX < bounds.left &&
          event.clientY >= bounds.top &&
          event.clientY < bounds.bottom
        );
      }) ?? null;
  }
  if (!paragraph) return null;
  const start = view.state.doc.resolve(view.posAtDOM(paragraph, 0));
  if (event.clientX < paragraph.getBoundingClientRect().left) return start.start();
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return null;
  if (hit.pos < start.start() || hit.pos > start.end()) return null;
  const caret = view.coordsAtPos(hit.pos, -1);
  return event.clientX >= caret.right + 8 ? hit.pos : null;
}

export function listGutterSelectionPlugin(): Plugin {
  return new Plugin({
    view(view) {
      let gutterDrag: { pointer: number; anchor: number; doc: EditorState['doc'] } | null = null;
      // Handle margin gestures before the browser can drag previously selected text.
      const startDrag = (event: PointerEvent) => {
        if (!view.editable) return;
        const anchor = listGutterAnchor(view, event);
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
      view.dom.addEventListener('pointerdown', startDrag, true);
      view.dom.addEventListener('pointermove', moveDrag);
      view.dom.addEventListener('lostpointercapture', endDrag);
      return {
        destroy() {
          view.dom.removeEventListener('pointerdown', startDrag, true);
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
      input.setAttribute('aria-label', node.textContent || t('task'));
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
