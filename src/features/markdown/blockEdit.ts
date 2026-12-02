import { subscribeLocale, t } from '../../shared/i18n/locale';
import { Plugin, TextSelection } from '@milkdown/kit/prose/state';
import type { Node as MarkdownNode } from '@milkdown/kit/prose/model';
import type { EditorView } from '@milkdown/kit/prose/view';

interface Block {
  pos: number;
  node: MarkdownNode;
  element: HTMLElement;
}

function hoveredBlock(view: EditorView, target: EventTarget | null): Block | null {
  if (!(target instanceof Element)) return null;
  const element = target.closest('p, h1, h2, h3, h4, h5, h6');
  if (!(element instanceof HTMLElement) || element.parentElement !== view.dom) return null;
  const position = view.state.doc.resolve(view.posAtDOM(element, 0));
  const pos = position.depth ? position.before(1) : position.pos;
  const node = view.state.doc.nodeAt(pos);
  return node?.isTextblock ? { pos, node, element } : null;
}

function dropTarget(view: EditorView, y: number) {
  const editor = view.dom.getBoundingClientRect();
  const hit = view.posAtCoords({ left: editor.left + editor.width / 2, top: y });
  if (!hit) return null;
  const { doc } = view.state;
  const position = doc.resolve(hit.pos);
  const pos = position.depth ? position.before(1) : position.pos;
  const node = doc.nodeAt(pos);
  const element = view.nodeDOM(pos);
  if (!node || !(element instanceof HTMLElement)) {
    return { pos: doc.content.size, rect: editor, y: editor.bottom };
  }
  const rect = element.getBoundingClientRect();
  const after = y > (rect.top + rect.bottom) / 2;
  return { pos: after ? pos + node.nodeSize : pos, rect, y: after ? rect.bottom : rect.top };
}

export function blockEditPlugin(
  host: HTMLElement,
  isEnabled: () => boolean,
  openCommands: () => void,
): Plugin {
  return new Plugin({
    view(view) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mivark-block-edit icon-button';
      const translateButton = () => {
        button.title = t('editParagraphDrag');
        button.setAttribute('aria-label', t('editParagraph'));
      };
      translateButton();
      const offLocale = subscribeLocale(translateButton);
      button.textContent = '⋮';
      button.hidden = true;
      const guide = document.createElement('div');
      guide.className = 'mivark-block-drop';
      guide.hidden = true;
      host.append(button, guide);

      let active: Block | null = null;
      let gesture: { pointer: number; x: number; y: number; started: boolean } | null = null;
      let suppressClick = false;
      const canEdit = () => isEnabled() && view.editable;
      const hide = () => {
        button.hidden = true;
        guide.hidden = true;
      };
      const endGesture = () => {
        gesture = null;
        delete button.dataset.dragging;
        hide();
      };
      const move = (event: PointerEvent) => {
        if (!canEdit()) {
          endGesture();
          return;
        }
        const origin = host.getBoundingClientRect();
        if (gesture?.pointer === event.pointerId && active) {
          if (
            !gesture.started &&
            Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5
          )
            return;
          gesture.started = true;
          suppressClick = true;
          button.dataset.dragging = '';
          const target = dropTarget(view, event.clientY);
          guide.hidden =
            !target ||
            (target.pos >= active.pos && target.pos <= active.pos + active.node.nodeSize);
          if (target) {
            guide.style.top = `${target.y - origin.top}px`;
            guide.style.left = `${target.rect.left - origin.left}px`;
            guide.style.width = `${target.rect.width}px`;
          }
          return;
        }
        if (event.buttons || event.target === button) return;
        const block = hoveredBlock(view, event.target);
        if (!block) {
          const previous = active?.element.getBoundingClientRect();
          if (!previous || event.clientY < previous.top || event.clientY > previous.bottom) hide();
          return;
        }
        const rect = block.element.getBoundingClientRect();
        button.style.left = `${rect.left - origin.left - 30}px`;
        button.style.top = `${rect.top - origin.top}px`;
        active = block;
        button.hidden = false;
      };
      const leave = () => {
        if (!gesture) hide();
      };
      button.addEventListener('pointerdown', (event) => {
        if (!event.isPrimary || event.button !== 0 || !active || !canEdit()) return;
        event.preventDefault();
        suppressClick = false;
        gesture = { pointer: event.pointerId, x: event.clientX, y: event.clientY, started: false };
        button.setPointerCapture(event.pointerId);
      });
      button.addEventListener('pointerup', (event) => {
        if (gesture?.pointer !== event.pointerId) return;
        const started = gesture.started;
        gesture = null;
        if (!started) return;
        endGesture();
        if (!active || !canEdit() || view.state.doc.nodeAt(active.pos) !== active.node) return;
        const scroller = host.parentElement?.getBoundingClientRect();
        if (scroller && (event.clientY < scroller.top || event.clientY > scroller.bottom)) return;
        const target = dropTarget(view, event.clientY);
        const end = active.pos + active.node.nodeSize;
        if (!target || (target.pos >= active.pos && target.pos <= end)) return;
        const transaction = view.state.tr.delete(active.pos, end);
        const position = transaction.mapping.map(target.pos);
        transaction.insert(position, active.node);
        transaction.setSelection(TextSelection.near(transaction.doc.resolve(position + 1)));
        view.dispatch(transaction);
        view.focus();
      });
      button.addEventListener('lostpointercapture', () => {
        if (gesture) endGesture();
      });
      button.addEventListener('click', (event) => {
        if (suppressClick && event.detail > 0) return;
        if (!active || !canEdit() || view.state.doc.nodeAt(active.pos) !== active.node) return;
        const { doc } = view.state;
        view.focus();
        view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, active.pos + 1)));
        hide();
        openCommands();
      });
      host.addEventListener('pointermove', move);
      host.addEventListener('pointerleave', leave);
      return {
        update(next, previous) {
          if (next.state.doc !== previous.doc && active) {
            active = null;
            endGesture();
          }
        },
        destroy() {
          offLocale();
          host.removeEventListener('pointermove', move);
          host.removeEventListener('pointerleave', leave);
          button.remove();
          guide.remove();
        },
      };
    },
  });
}
