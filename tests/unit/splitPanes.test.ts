import { beforeEach, describe, expect, it } from 'vitest';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE, type FileError, type FileIdentity } from '../../src/shared/types';
import {
  findDocPane,
  getActivePaneIndex,
  getPaneDocs,
  getPaneStates,
  useAppStore,
} from '../../src/documents/store';
import { fileKindForPath, isDirty } from '../../src/documents/model';
import { loadWorkspaceSession } from '../../src/documents/session';
import { sha256Hex } from '../helpers/hash';

const ident = (path: string, text: string): FileIdentity => ({
  path,
  displayName: path.split('/').pop() ?? path,
  kind: fileKindForPath(path) ?? 'markdown',
  fileToken: sha256Hex(text),
  sizeBytes: text.length,
  modifiedAtMs: 1,
});

function makeBackend(files: Map<string, string>): IpcBackend {
  return {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve([]),
    path_is_directory: ({ path }) => Promise.resolve(path === '/proj'),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) =>
      Promise.resolve(paths.filter((path) => path === '/proj' || files.has(path))),
    pick_open_files: () => Promise.resolve([]),
    pick_save_destination: () => Promise.resolve(null),
    open_document: ({ path }) => {
      const text = files.get(path);
      if (text === undefined) {
        const err: FileError = { code: 'NOT_FOUND', message: path, recoverable: false };
        return Promise.reject(err);
      }
      const kind = fileKindForPath(path) ?? 'markdown';
      return Promise.resolve({
        identity: ident(path, text),
        kind,
        eol: 'lf',
        hasBom: false,
        mixedEol: false,
        text,
        paged: false,
      });
    },
    read_file_page: () => Promise.reject(new Error('unused')),
    save_text_document: ({ path, text }) => {
      files.set(path, text);
      return Promise.resolve({ identity: ident(path, text) });
    },
    save_text_document_as: () => Promise.reject(new Error('unused')),
    sync_document_watches: () => Promise.resolve([]),
    stat_document: ({ path }) => {
      const text = files.get(path);
      if (text === undefined) {
        const err: FileError = { code: 'NOT_FOUND', message: path, recoverable: false };
        return Promise.reject(err);
      }
      return Promise.resolve(ident(path, text));
    },
    resolve_relative_target: () => Promise.resolve(null),
    bind_document_root: () => Promise.resolve(),
    register_asset: () => Promise.resolve({ assetId: 'asset-1', mime: 'image/png', sizeBytes: 1 }),
    release_document_assets: () => Promise.resolve(),
    open_external_url: () => Promise.resolve(),
    open_external_file: () => Promise.resolve(),
    take_pending_open_paths: () => Promise.resolve([]),
    confirm_close: () => Promise.resolve(),
    save_unsaved_session: () => Promise.resolve(),
    forget_unsaved_tab: () => Promise.resolve(),
    load_unsaved_session: () => Promise.resolve(null),
    pick_folder: () => Promise.resolve(null),
    list_directory: ({ path }) => Promise.resolve({ path, entries: [], truncated: false }),
    workspace_file_action: () => Promise.resolve(null),
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
  };
}

describe('per-pane split tab state', () => {
  let files: Map<string, string>;
  const store = () => useAppStore.getState();

  beforeEach(() => {
    localStorage.clear();
    files = new Map([
      ['/proj/a.md', '# A\n'],
      ['/proj/b.md', '# B\n'],
      ['/proj/c.md', '# C\n'],
      ['/proj/d.json', '{"ok":true}\n'],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({
      docs: [],
      activeId: null,
      split: null,
      welcomeTabOpen: false,
      workspaceDir: null,
      explorerReveal: null,
      modal: null,
      toasts: [],
    });
  });

  it('splits a tab right into a second pane with its own tab list and active tab', async () => {
    await store().openPaths(['/proj/a.md', '/proj/b.md']);
    const [a, b] = store().docs;
    expect(store().activeId).toBe(b!.id);

    store().splitTab(b!.id, 'right');

    expect(store().split?.direction).toBe('right');
    expect(getActivePaneIndex(store())).toBe(1);
    expect(store().activeId).toBe(b!.id);
    const panes = getPaneStates(store());
    expect(panes).toHaveLength(2);
    expect(panes[0]).toMatchObject({ docIds: [a!.id], activeId: a!.id });
    expect(panes[1]).toMatchObject({ docIds: [b!.id], activeId: b!.id });
    expect(findDocPane(store(), a!.id)).toBe(0);
    expect(findDocPane(store(), b!.id)).toBe(1);
  });

  it('opens new files in the currently focused pane and switches focus when opening an existing tab in the other pane', async () => {
    await store().openPaths(['/proj/a.md', '/proj/b.md']);
    const [a, b] = store().docs;
    store().splitTab(b!.id, 'right');

    // Pane 1 is focused: opening c.md adds it to pane 1.
    await store().openPaths(['/proj/c.md']);
    const c = store().docs.find((d) => d.file?.path === '/proj/c.md')!;
    expect(getPaneStates(store())[1]?.docIds).toEqual([b!.id, c.id]);
    expect(getPaneStates(store())[1]?.activeId).toBe(c.id);
    expect(store().activeId).toBe(c.id);

    // Focus pane 0 and open d.json: it opens in pane 0 without disturbing pane 1.
    store().focusPane(0);
    expect(store().activeId).toBe(a!.id);
    await store().openPaths(['/proj/d.json']);
    const d = store().docs.find((doc) => doc.file?.path === '/proj/d.json')!;
    expect(getPaneStates(store())[0]?.docIds).toEqual([a!.id, d.id]);
    expect(getPaneStates(store())[0]?.activeId).toBe(d.id);
    expect(getPaneStates(store())[1]?.activeId).toBe(c.id);

    // Re-opening c.md (already open in pane 1) focuses pane 1 without duplicating DocRecord.
    await store().openPaths(['/proj/c.md']);
    expect(store().docs).toHaveLength(4);
    expect(getActivePaneIndex(store())).toBe(1);
    expect(store().activeId).toBe(c.id);
  });

  it('keeps a single canonical document when splitting the only open tab and opens an empty target pane', async () => {
    await store().openPaths(['/proj/a.md']);
    const [a] = store().docs;

    store().splitTab(a!.id, 'down');

    expect(store().docs).toHaveLength(1);
    expect(store().split?.direction).toBe('down');
    expect(getActivePaneIndex(store())).toBe(1);
    expect(store().activeId).toBeNull();
    expect(getPaneStates(store())[0]).toMatchObject({ docIds: [a!.id], activeId: a!.id });
    expect(getPaneStates(store())[1]).toMatchObject({ docIds: [], activeId: null });

    await store().openFromExplorer('/proj/d.json', false);
    const d = store().docs.find((doc) => doc.file?.path === '/proj/d.json')!;
    expect(getPaneStates(store())[1]).toMatchObject({ docIds: [d.id], activeId: d.id });
    expect(store().activeId).toBe(d.id);
  });

  it('scopes preview tab replacement to the active pane and does not collapse the split on preview replace', async () => {
    await store().openFromExplorer('/proj/a.md', true);
    const [a] = store().docs;
    store().splitTab(a!.id, 'right');

    // Open preview b.md in pane 1.
    await store().openFromExplorer('/proj/b.md', false);
    const b = store().docs.find((doc) => doc.file?.path === '/proj/b.md')!;
    expect(b.preview).toBe(true);
    expect(getPaneStates(store())[1]?.docIds).toEqual([b.id]);

    // Open preview c.md in pane 1: replaces b.md in place without collapsing pane 1 or affecting pane 0.
    await store().openFromExplorer('/proj/c.md', false);
    const c = store().docs.find((doc) => doc.file?.path === '/proj/c.md')!;
    expect(store().split).not.toBeNull();
    expect(store().docs.some((doc) => doc.id === b.id)).toBe(false);
    expect(getPaneStates(store())[0]?.docIds).toEqual([a!.id]);
    expect(getPaneStates(store())[1]?.docIds).toEqual([c.id]);
    expect(getPaneStates(store())[1]?.activeId).toBe(c.id);

    // Focus pane 0 and open preview d.json: pane 1's preview c.md stays open.
    store().focusPane(0);
    await store().openFromExplorer('/proj/d.json', false);
    const d = store().docs.find((doc) => doc.file?.path === '/proj/d.json')!;
    expect(getPaneStates(store())[0]?.docIds).toEqual([a!.id, d.id]);
    expect(getPaneStates(store())[1]?.docIds).toEqual([c.id]);
  });

  it('closes a split pane automatically when its last tab is closed, preserving the other pane', async () => {
    await store().openPaths(['/proj/a.md', '/proj/b.md', '/proj/c.md']);
    const [a, b, c] = store().docs;
    store().splitTab(c!.id, 'right');

    // Close the only tab in pane 1 -> split collapses back to pane 0.
    store().requestClose(c!.id);
    expect(store().split).toBeNull();
    expect(store().docs.map((doc) => doc.id)).toEqual([a!.id, b!.id]);
    expect(store().activeId).toBe(b!.id);
  });

  it('prompts on unsaved changes when closing the last tab in a pane and collapses only after discard', async () => {
    await store().openPaths(['/proj/a.md', '/proj/b.md']);
    const [a, b] = store().docs;
    store().splitTab(b!.id, 'right');
    store().applyEdit(b!.id, '# Modified B\n');
    expect(isDirty(store().docs.find((doc) => doc.id === b!.id)!)).toBe(true);

    store().requestClose(b!.id);
    expect(store().modal?.kind).toBe('confirm-close');
    expect(store().split).not.toBeNull();

    // Cancel keeps split and edits intact.
    await store().resolveModal('cancel');
    expect(store().split).not.toBeNull();
    expect(store().docs.find((doc) => doc.id === b!.id)?.canonicalText).toBe('# Modified B\n');

    // Discard closes tab b and collapses back to pane 0.
    store().requestClose(b!.id);
    await store().resolveModal('discard');
    expect(store().split).toBeNull();
    expect(store().docs.map((doc) => doc.id)).toEqual([a!.id]);
    expect(store().activeId).toBe(a!.id);
  });

  it('merges tabs safely on closePane without losing unsaved edits and keeps pinned tabs first', async () => {
    await store().openPaths(['/proj/a.md', '/proj/b.md', '/proj/c.md']);
    const [a, b, c] = store().docs;
    store().splitTab(c!.id, 'right');
    store().togglePinned(c!.id);
    store().applyEdit(a!.id, '# Unsaved A\n');

    // Close pane 0 (which contains dirty a.md and b.md): merges into single pane with c.md active.
    store().closePane(0);
    expect(store().split).toBeNull();
    expect(store().activeId).toBe(c!.id);
    expect(store().docs.map((doc) => doc.id)).toEqual([c!.id, a!.id, b!.id]);
    expect(store().docs.find((doc) => doc.id === a!.id)?.canonicalText).toBe('# Unsaved A\n');
  });

  it('supports reordering within a pane and moving tabs across panes via moveTabToPane', async () => {
    await store().openPaths(['/proj/a.md', '/proj/b.md', '/proj/c.md']);
    const [a, b, c] = store().docs;
    store().splitTab(c!.id, 'right');
    // Pane 0: [a, b], Pane 1: [c]
    store().moveTab(b!.id, a!.id);
    expect(getPaneDocs(store(), 0).map((d) => d.id)).toEqual([b!.id, a!.id]);

    // Move a.md into pane 1 before c.md.
    store().moveTabToPane(a!.id, 1, c!.id, 'start');
    expect(getPaneDocs(store(), 0).map((d) => d.id)).toEqual([b!.id]);
    expect(getPaneDocs(store(), 1).map((d) => d.id)).toEqual([a!.id, c!.id]);
    expect(getActivePaneIndex(store())).toBe(1);
    expect(store().activeId).toBe(a!.id);

    // Move the last remaining tab b.md out of pane 0 -> collapses to single pane.
    store().moveTabToPane(b!.id, 1);
    expect(store().split).toBeNull();
    expect(store().docs.map((d) => d.id)).toEqual([a!.id, c!.id, b!.id]);
    expect(store().activeId).toBe(b!.id);
  });

  it('persists and restores split pane layout in workspace session', async () => {
    await store().switchFolder('/proj');
    await store().openPaths(['/proj/a.md', '/proj/b.md', '/proj/c.md']);
    const [, , c] = store().docs;
    store().splitTab(c!.id, 'right');
    await store().openPaths(['/proj/d.json']);

    const saved = loadWorkspaceSession('/proj');
    expect(saved?.split).toMatchObject({
      direction: 'right',
      activePane: 1,
      panes: [
        { paths: ['/proj/a.md', '/proj/b.md'], activePath: '/proj/b.md' },
        { paths: ['/proj/c.md', '/proj/d.json'], activePath: '/proj/d.json' },
      ],
    });

    // Simulate closing and reopening the workspace folder.
    store().closeFolder();
    useAppStore.setState({ docs: [], activeId: null, split: null, workspaceDir: null });
    await store().switchFolder('/proj');

    expect(store().split?.direction).toBe('right');
    expect(getActivePaneIndex(store())).toBe(1);
    expect(getPaneDocs(store(), 0).map((d) => d.file?.path)).toEqual(['/proj/a.md', '/proj/b.md']);
    expect(getPaneDocs(store(), 1).map((d) => d.file?.path)).toEqual([
      '/proj/c.md',
      '/proj/d.json',
    ]);
    expect(store().docs.find((d) => d.id === store().activeId)?.file?.path).toBe('/proj/d.json');
  });

  it('handles menu actions split-right, split-down, focus-other-pane, close-pane, and empty-pane close-tab', async () => {
    await store().openPaths(['/proj/a.md']);
    const [a] = store().docs;

    await store().runMenuAction('split-right');
    expect(store().split?.direction).toBe('right');
    expect(getActivePaneIndex(store())).toBe(1);
    expect(store().activeId).toBeNull();

    // close-tab on an empty split pane closes that pane cleanly.
    await store().runMenuAction('close-tab');
    expect(store().split).toBeNull();
    expect(store().activeId).toBe(a!.id);

    await store().openPaths(['/proj/b.md']);
    await store().runMenuAction('split-down');
    expect(store().split?.direction).toBe('down');
    expect(getActivePaneIndex(store())).toBe(1);

    await store().runMenuAction('focus-other-pane');
    expect(getActivePaneIndex(store())).toBe(0);
    expect(store().activeId).toBe(a!.id);

    await store().runMenuAction('close-pane');
    expect(store().split).toBeNull();
    expect(store().docs).toHaveLength(2);
  });
});
