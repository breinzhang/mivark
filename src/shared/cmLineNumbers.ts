import { lineNumbers } from '@codemirror/view';

export function alignTabNavigationWithGutter(host: HTMLElement): (() => void) | undefined {
  const column = host.closest<HTMLElement>('.app-column');
  const gutters = host.querySelector<HTMLElement>('.cm-gutters');
  if (!column || !gutters || typeof ResizeObserver === 'undefined') return;

  const syncWidth = () => {
    column.style.setProperty(
      '--active-editor-gutter-width',
      `${gutters.getBoundingClientRect().width}px`,
    );
  };
  syncWidth();
  const observer = new ResizeObserver(syncWidth);
  observer.observe(gutters, { box: 'border-box' });
  return () => {
    observer.disconnect();
    column.style.removeProperty('--active-editor-gutter-width');
  };
}

export const selectableLineNumbers = lineNumbers({
  domEventHandlers: {
    mousedown(view, block, event) {
      if (!(event instanceof MouseEvent) || event.button !== 0 || event.ctrlKey) return false;
      const { doc } = view.state;
      const line = doc.lineAt(block.from);
      view.dispatch({
        selection: { anchor: line.from, head: Math.min(line.to + 1, doc.length) },
        userEvent: 'select.pointer',
      });
      view.focus();
      return true;
    },
  },
});
