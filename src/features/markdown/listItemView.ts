import { listItemSchema } from '@milkdown/kit/preset/commonmark';
import { $view } from '@milkdown/kit/utils';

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
    marker.replaceChildren();
    if (typeof node.attrs.checked === 'boolean') {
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
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = node.attrs.listType === 'ordered' ? String(node.attrs.label) : '•';
      marker.appendChild(label);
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
    ignoreMutation: (mutation) => mutation.type !== 'selection' && marker.contains(mutation.target),
    selectNode: () => item.classList.add('ProseMirror-selectednode'),
    deselectNode: () => item.classList.remove('ProseMirror-selectednode'),
  };
});
