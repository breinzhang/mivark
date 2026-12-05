import { lineNumbers } from '@codemirror/view';

export function alignTabNavigationWithGutter(host: HTMLElement): (() => void) | undefined {
  const column = host.closest<HTMLElement>('.app-column');
  const gutters = host.querySelector<HTMLElement>('.cm-gutters');
  if (!column || !gutters || typeof ResizeObserver === 'undefined') return;

  const syncWidth = (exclude?: HTMLElement) => {
    const active = column.querySelector<HTMLElement>('[data-active-pane="true"] .cm-gutters');
    if (active && active !== exclude) {
      column.style.setProperty(
        '--active-editor-gutter-width',
        `${active.getBoundingClientRect().width}px`,
      );
    } else {
      column.style.removeProperty('--active-editor-gutter-width');
    }
  };
  syncWidth();
  const observer = new ResizeObserver(() => syncWidth());
  observer.observe(gutters, { box: 'border-box' });
  return () => {
    observer.disconnect();
    syncWidth(gutters);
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
