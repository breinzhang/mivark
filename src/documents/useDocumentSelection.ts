import { useLayoutEffect, type RefObject } from 'react';
import {
  dismissEditorSelection,
  documentSelectionCache,
  type SelectionPoint,
} from './editorRegistry';
import { useAppStore } from './store';
import { staysInSearchScope } from '../features/search/searchRouting';

const ROOTS = ['.reader', '.ProseMirror', '.pdf-text-layer', '.json-visual-scroll'];
const TEXT_ROOT = ROOTS.join(', ');

function elementAt(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

function capturePoint(node: Node, offset: number, view: HTMLElement): SelectionPoint | undefined {
  const root = elementAt(node)?.closest(TEXT_ROOT);
  if (!root || !view.contains(root)) return;
  const page = root.closest<HTMLElement>('[data-pdf-page]')?.dataset.pdfPage;
  const selector = page
    ? `[data-pdf-page="${CSS.escape(page)}"] .pdf-text-layer`
    : ROOTS.find((selector) => root.matches(selector))!;
  const path: number[] = [];
  for (let child = node; child !== root;) {
    const parent = child.parentNode!;
    path.push(Array.prototype.indexOf.call(parent.childNodes, child));
    child = parent;
  }
  return { root: selector, path: path.reverse(), offset };
}

function resolvePoint(view: HTMLElement, point: SelectionPoint): Node | undefined {
  let node: Node | null = view.querySelector(point.root);
  for (const index of point.path) node = node?.childNodes.item(index) ?? null;
  if (!node || point.offset > (node instanceof Text ? node.length : node.childNodes.length)) return;
  return node;
}

export function useDocumentSelection(
  ref: RefObject<HTMLElement | null>,
  id: string,
  generation: number,
  scope?: string,
) {
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !scope) return;
    const cache = documentSelectionCache(id, scope);
    let pending = cache.load();
    let observer: MutationObserver | undefined;
    const stopRestoring = () => {
      pending = undefined;
      observer?.disconnect();
    };
    const isActive = () => useAppStore.getState().activeId === id;
    const ownedSelection = () => {
      const selection = document.getSelection();
      if (
        selection?.anchorNode &&
        selection.focusNode &&
        view.contains(selection.anchorNode) &&
        view.contains(selection.focusNode)
      ) {
        return selection;
      }
    };
    const remember = () => {
      const selection = ownedSelection();
      if (!selection || selection.isCollapsed) return;
      const anchor = capturePoint(selection.anchorNode!, selection.anchorOffset, view);
      const focus = capturePoint(selection.focusNode!, selection.focusOffset, view);
      if (anchor && focus && staysInSearchScope(id, generation, scope)) {
        const text = selection.getRangeAt(0).toString();
        if (text) cache.save({ anchor, focus, text });
      }
    };
    const restore = () => {
      if (!pending || !isActive()) return;
      const anchor = resolvePoint(view, pending.anchor);
      const focus = resolvePoint(view, pending.focus);
      if (!anchor || !focus) return;
      const range = document.createRange();
      range.setStart(anchor, pending.anchor.offset);
      range.setEnd(focus, pending.focus.offset);
      if (range.collapsed) {
        range.setStart(focus, pending.focus.offset);
        range.setEnd(anchor, pending.anchor.offset);
      }
      if (range.toString() !== pending.text) return;
      document
        .getSelection()
        ?.setBaseAndExtent(anchor, pending.anchor.offset, focus, pending.focus.offset);
      stopRestoring();
    };
    if (pending) {
      observer = new MutationObserver(restore);
      observer.observe(view, { subtree: true, childList: true, characterData: true });
      queueMicrotask(restore);
    }

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !view.contains(target)) {
        // Capture the outgoing selection before the tab button takes focus.
        remember();
        return;
      }
      if (
        event.button !== 0 ||
        event.shiftKey ||
        event.ctrlKey ||
        target.closest('.milkdown-toolbar')
      ) {
        return;
      }
      stopRestoring();
      cache.clear();
      dismissEditorSelection(view, target);
      const selection = ownedSelection();
      const anchor = selection?.anchorNode && elementAt(selection.anchorNode);
      if (
        selection &&
        !selection.isCollapsed &&
        anchor?.closest(TEXT_ROOT) &&
        !anchor.closest('[contenteditable="true"]')
      ) {
        const inside = Array.from(selection.getRangeAt(0).getClientRects()).some(
          ({ left, right, top, bottom }) =>
            event.clientX >= left &&
            event.clientX <= right &&
            event.clientY >= top &&
            event.clientY <= bottom,
        );
        if (!inside) selection.removeAllRanges();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isActive() || event.defaultPrevented || event.isComposing) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target !== document.body &&
        !target.matches('main.content') &&
        !view.closest('.document-pane')?.contains(target)
      )
        return;
      if (
        ['Control', 'Meta', 'Alt', 'Shift', 'ContextMenu'].includes(event.key) ||
        (event.shiftKey && event.key === 'F10') ||
        (event.ctrlKey && event.key === 'Tab') ||
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') ||
        (target instanceof Element &&
          target.closest('[role="tablist"]') &&
          ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' '].includes(event.key))
      )
        return;
      stopRestoring();
      cache.clear();
      dismissEditorSelection(view, target, event.key === 'Escape');
      const selection = ownedSelection();
      const anchor = selection?.anchorNode && elementAt(selection.anchorNode);
      if (!selection || selection.isCollapsed || !anchor?.closest(TEXT_ROOT)) return;
      const editor = anchor.closest('[contenteditable="true"]');
      // Native editing handles its own selection during typing and navigation.
      if (event.key === 'Escape' && editor && selection?.focusNode) {
        selection.collapse(selection.focusNode, selection.focusOffset);
      } else if (!editor || !(target instanceof Node) || !editor.contains(target)) {
        selection?.removeAllRanges();
      }
    };
    document.addEventListener('selectionchange', remember);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      remember();
      stopRestoring();
      document.removeEventListener('selectionchange', remember);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [ref, id, generation, scope]);
}
