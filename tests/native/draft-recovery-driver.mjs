/* global document, fetch, window, URL, setTimeout */
import { useAppStore } from '../../src/documents/store.ts';
import { EditorView } from '@codemirror/view';
const store = useAppStore.getState;
const invoke = window.__TAURI_INTERNALS__.invoke;
const label = window.__TAURI_INTERNALS__.metadata.currentWindow.label;
const runId = new URL(import.meta.url).searchParams.get('smoke');
const url = `/__draft-smoke-${runId}/${label}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = test();
    if (value) return value;
    await sleep(20);
  }
  throw new Error('Timed out waiting for WebView state');
}
const active = () => store().docs.find((doc) => doc.id === store().activeId);
async function edit(text) {
  const doc = await until(active);
  if (doc.kind === 'markdown') store().setMode(doc.id, 'source');
  const editor = await until(() => {
    const node = document.querySelector('.content .cm-editor');
    const view = node && EditorView.findFromDOM(node);
    return view?.state.doc.toString() === doc.canonicalText && view;
  });
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } });
  await until(() => active()?.canonicalText === text);
}
async function recoveryRow(needle) {
  return until(() =>
    [...document.querySelectorAll('dialog[open] .draft-recovery-list li')].find((row) =>
      row.textContent.includes(needle),
    ),
  );
}
const summarize = (doc) => ({
  id: doc.id,
  path: doc.file?.path ?? null,
  token: doc.file?.fileToken ?? null,
  text: doc.canonicalText,
  dirty: doc.revision !== doc.savedRevision,
  conflict: doc.externalChanged?.kind ?? null,
  bom: doc.hasBom,
  eol: doc.eol,
});
const ops = {
  async open(file) {
    if (label !== 'main') await until(() => store().workspaceDir);
    const paths = await invoke('authorize_paths', { paths: [file] });
    await store().openPaths(paths);
    if (active()?.file?.path !== paths[0]) throw new Error('Open failed: ' + file);
  },
  async openFolderWindow(folder) {
    const [authorized] = await invoke('authorize_paths', { paths: [folder] });
    await invoke('open_folder_window', { path: authorized });
  },
  async edit(text) {
    await edit(text);
  },
  // This WebView has its own store and can be occluded by other windows.
  editInBackground(text) {
    store().applyEdit(active().id, text);
  },
  autoSave(autoSave) {
    store().updatePrefs({ autoSave, autoSaveDelay: 500 });
  },
  async setDrafts(enabled) {
    await store().runMenuAction('settings');
    const dialog = await until(() => document.querySelector('.settings'));
    const checkbox = [...dialog.querySelectorAll('.settings-checkbox')]
      .find((label) => label.textContent.includes('自动保留本地草稿'))
      .querySelector('input');
    if (checkbox.checked !== enabled) checkbox.click();
    await until(() => store().prefs.keepDrafts === enabled);
    dialog.querySelector('.modal-actions button').click();
  },
  async untitled(text) {
    store().openNewMarkdown();
    await edit(text);
  },
  async waitForTabs(texts) {
    return until(() => {
      const matches = store().docs.filter((doc) => texts.includes(doc.canonicalText));
      return matches.length === texts.length && matches.map(summarize);
    });
  },
  tabsForPath(path) {
    return store()
      .docs.filter((doc) => doc.file?.path === path)
      .map(summarize);
  },
  async verifyStartup(count) {
    await until(
      () => document.querySelectorAll('dialog[open] .draft-recovery-list li').length === count,
    );
    document.querySelector('.draft-recovery .modal-actions button:last-child').click();
  },
  async list() {
    const entries = await invoke('draft_list');
    return entries.map((entry) => ({
      id: entry.id,
      name: entry.document?.file?.displayName ?? null,
    }));
  },
  async restore(needle) {
    if (!store().recoveryOpen) {
      document.querySelector('.status-drafts:last-of-type').click();
    }
    const row = await recoveryRow(needle);
    row.querySelector('.btn-primary').click();
    await until(() => !store().recoveryOpen);
    return summarize(active());
  },
  async corrupt(needle) {
    await store().loadRecovery('always');
    const row = await recoveryRow(needle);
    row.querySelector('.btn-primary').click();
    await until(() => store().recoveryError?.includes('损坏'));
    if (!document.querySelector('dialog[open] .error-text').textContent.includes('损坏')) {
      throw new Error('Missing corruption error');
    }
  },
  async discard(needle) {
    if (!store().recoveryOpen) await store().loadRecovery('always');
    const row = await recoveryRow(needle);
    row.querySelector('.btn-danger').click();
    await until(() => !row.isConnected);
  },
  async review() {
    document.querySelector('.disk-change-banner button').click();
    await until(() => document.querySelector('dialog[open][data-testid="modal-conflict"]'));
    const dialog = document.querySelector('dialog[open][data-testid="modal-conflict"]');
    const result = {
      text: dialog.textContent,
      disk: dialog.querySelectorAll('textarea')[1]?.value ?? null,
    };
    dialog.querySelector('.modal-actions button:last-child').click();
    return result;
  },
  async discardTab() {
    store().requestClose(active().id);
    await store().resolveModal('discard');
  },
  quit() {},
  async save() {
    return store().save(active().id);
  },
  async saveWithConcurrentEdit(text) {
    let reached;
    let resume;
    const written = new Promise((resolve) => {
      reached = resolve;
    });
    const release = new Promise((resolve) => {
      resume = resolve;
    });
    window.mivarkSmokeReply = async (command, response) => {
      const result = await response;
      if (command === 'save_text_document') {
        reached();
        await release;
      }
      return result;
    };
    const save = store().save(active().id);
    try {
      await Promise.race([
        written,
        save.then(() => {
          throw new Error('The native save did not reach the barrier');
        }),
      ]);
      await edit(text);
    } finally {
      resume();
      delete window.mivarkSmokeReply;
    }
    if (!(await save)) throw new Error('Native save failed');
    return summarize(active());
  },
};
async function listen() {
  while (true) {
    const request = await fetch(url).then((response) => response.json());
    if (!request) continue;
    let result;
    try {
      result = { value: await ops[request.name](...request.args) };
    } catch (error) {
      result = { error: String(error) + ' | ' + (error.stack ?? '') };
    }
    if (request.name === 'quit') {
      await fetch(url, { method: 'POST', body: '{}' });
      await store().requestWindowClose();
      return;
    }
    await fetch(url, { method: 'POST', body: JSON.stringify(result) });
  }
}
void listen();
