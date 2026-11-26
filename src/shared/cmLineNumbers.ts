import { lineNumbers } from '@codemirror/view';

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
