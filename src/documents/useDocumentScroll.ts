import { useLayoutEffect, type RefObject } from 'react';
import { loadScrollPosition, saveScrollPosition, type ScrollPane } from './editorRegistry';
import { useAppStore } from './store';

export type ScrollTopHandoff = RefObject<((scroller: HTMLElement) => number) | null>;

function applyScrollOffset(target: HTMLElement, top: number, left: number): void {
  target.scrollTop = top;
  target.scrollLeft = left;
}

export function useDocumentScroll(
  docId: string,
  pane: ScrollPane,
  scroller: RefObject<HTMLElement | null>,
  ready = true,
  content?: RefObject<HTMLElement | null>,
  handoffRef?: ScrollTopHandoff,
): void {
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !ready) return;
    const generation = useAppStore.getState().docs.find((doc) => doc.id === docId)?.generation;
    if (generation === undefined) return;

    const resolveTop = handoffRef?.current;
    if (handoffRef) handoffRef.current = null;
    const saved = resolveTop
      ? { top: resolveTop(element), left: 0 }
      : loadScrollPosition(docId, pane);
    const inner =
      content?.current ??
      (element.firstElementChild instanceof HTMLElement ? element.firstElementChild : null);
    let observer: ResizeObserver | undefined;
    let appliedTop = element.scrollTop;
    let appliedLeft = element.scrollLeft;
    const stopRestoring = () => {
      observer?.disconnect();
      observer = undefined;
      element.removeEventListener('scroll', onScroll);
    };
    const onScroll = () => {
      if (element.scrollTop !== appliedTop || element.scrollLeft !== appliedLeft) stopRestoring();
    };
    if (saved) {
      const restore = () => {
        applyScrollOffset(element, saved.top, saved.left);
        appliedTop = element.scrollTop;
        appliedLeft = element.scrollLeft;
        return Math.abs(appliedTop - saved.top) < 1 && Math.abs(appliedLeft - saved.left) < 1;
      };
      // A virtual list or an inline image can expand after the first layout.
      // Retry a clamped position until it fits or the user scrolls elsewhere.
      if (!restore() && inner && typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(() => {
          if (restore()) stopRestoring();
        });
        observer.observe(inner);
        element.addEventListener('scroll', onScroll);
      }
    }

    return () => {
      const restoring = observer !== undefined;
      stopRestoring();
      const current = useAppStore.getState().docs.find((doc) => doc.id === docId);
      if (!restoring && current?.generation === generation) {
        saveScrollPosition(docId, pane, { top: element.scrollTop, left: element.scrollLeft });
      }
    };
  }, [content, docId, handoffRef, pane, ready, scroller]);
}
