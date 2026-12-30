import { expect, it } from 'vitest';
import { EditorView } from '@codemirror/view';
import { getCM, Vim, type CodeMirrorV } from '@replit/codemirror-vim';
import { SourceMarkdownAdapter } from '../../src/features/markdown/sourceAdapter';

it('routes :w to the editor that received the command and preserves pending edits across toggles', () => {
  const editors = ['alpha', 'beta'].map((text) => {
    const host = document.createElement('div');
    const adapter = new SourceMarkdownAdapter(true);
    adapter.mount(host, text);
    const view = EditorView.findFromDOM(host.querySelector('.cm-content')!)!;
    return { adapter, view };
  });
  const saved: string[] = [];
  try {
    for (const { adapter } of editors) {
      adapter.setVim(true, () => saved.push(adapter.flush()));
    }
    const { view, adapter } = editors[0]!;
    view.dispatch({ changes: { from: 0, insert: 'new ' }, selection: { anchor: 4 } });
    adapter.setVim(false, () => {});
    expect(getCM(view)).toBeNull();
    expect(view.state.selection.main.head).toBe(4);
    expect(saved).toEqual([]);
    adapter.setVim(true, () => saved.push(adapter.flush()));
    for (const editor of editors) {
      const cm = getCM(editor.view);
      expect(cm?.state.vim).toBeTruthy();
      Vim.handleEx(cm as CodeMirrorV, 'w');
    }
    expect(saved).toEqual(['new alpha', 'beta']);
  } finally {
    for (const { adapter } of editors) adapter.dispose();
  }
});
