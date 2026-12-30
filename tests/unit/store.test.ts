import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { getLocale, setLocale } from '../../src/shared/i18n/locale';
import {
  INITIAL_UPDATE_STATE,
  type FileError,
  type FileIdentity,
  type OpenBatch,
  type OpenResult,
  type UnsavedSessionSnapshot,
} from '../../src/shared/types';
import { useAppStore } from '../../src/documents/store';
import { fileKindForPath, isDirty, newUntitledMarkdown } from '../../src/documents/model';
import { registerFlush } from '../../src/documents/editorRegistry';
import { sha256Hex } from '../helpers/hash';

const ident = (path: string, bytes: string, fileKey?: string): FileIdentity => ({
  path,
  displayName: path.split('/').pop() ?? path,
  kind: fileKindForPath(path) ?? 'markdown',
  fileToken: sha256Hex(bytes),
  ...(fileKey ? { fileKey } : {}),
  sizeBytes: bytes.length,
  modifiedAtMs: 1,
});

interface MockFile {
  bytes: string;
  eol: 'lf' | 'crlf';
  hasBom: boolean;
  fileKey?: string;
}

function makeBackend(files: Map<string, MockFile>): IpcBackend {
  let unsavedSession: UnsavedSessionSnapshot | null = null;
  const tokenOf = (f: MockFile) => sha256Hex(f.bytes);
  const open = (path: string) => {
    const f = files.get(path);
    if (!f) {
      const err: FileError = { code: 'NOT_FOUND', message: path, recoverable: false };
      throw err;
    }
    return Promise.resolve({
      identity: ident(path, f.bytes, f.fileKey),
      kind: fileKindForPath(path) ?? 'markdown',
      eol: f.eol,
      hasBom: f.hasBom,
      mixedEol: false,
      text: f.hasBom ? f.bytes.replace(/^\uFEFF/, '') : f.bytes,
      paged: false,
    });
  };
  return {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve(['Arial', 'Menlo']),
    path_is_directory: () => Promise.resolve(false),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve([...files.keys()]),
    pick_save_destination: ({ defaultName }) => Promise.resolve(`/dir/${defaultName}`),
    open_document: ({ path }) => open(path),
    read_file_page: () => Promise.reject({ code: 'UNKNOWN', message: 'n/a', recoverable: false }),
    save_text_document: ({ path, expectedToken, text, eol, hasBom }) => {
      const f = files.get(path);
      if (!f) throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      if (tokenOf(f) !== expectedToken) {
        throw {
          code: 'EXTERNAL_MODIFICATION',
          message: 'conflict',
          recoverable: true,
        } satisfies FileError;
      }
      const saved = text.replace(/\n/g, eol === 'crlf' ? '\r\n' : '\n');
      f.bytes = (hasBom ? '﻿' : '') + saved;
      return Promise.resolve({ identity: ident(path, f.bytes) });
    },
    save_text_document_as: ({ path, text, eol, hasBom, overwritePolicy }) => {
      const existing = files.get(path);
      const targetToken = existing ? tokenOf(existing) : null;
      if (
        overwritePolicy.kind === 'failIfExists'
          ? existing
          : overwritePolicy.expectedToken !== targetToken
      ) {
        return Promise.resolve({ kind: 'conflict', targetToken });
      }
      const saved = text.replace(/\n/g, eol === 'crlf' ? '\r\n' : '\n');
      const f: MockFile = { bytes: (hasBom ? '\uFEFF' : '') + saved, eol, hasBom };
      files.set(path, f);
      return Promise.resolve({ kind: 'saved', identity: ident(path, f.bytes) });
    },
    sync_document_watches: () => Promise.resolve([]),
    stat_document: ({ path }) => {
      const f = files.get(path);
      if (!f) throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      return Promise.resolve(ident(path, f.bytes, f.fileKey));
    },
    resolve_relative_target: ({ documentPath, reference }) => {
      // POSIX-flavored mirror of the Rust command (fragment/query strip +
      // percent-decode + parent-dir join).
      const clean = (reference.split('#')[0] ?? '').split('?')[0] ?? '';
      if (!clean) return Promise.resolve(null);
      const decoded = clean.replace(/%([0-9a-fA-F]{2})/g, (_, h) =>
        String.fromCharCode(parseInt(h, 16)),
      );
      if (decoded.startsWith('/')) return Promise.resolve(decoded);
      const stack = documentPath.split('/').slice(0, -1);
      for (const seg of decoded.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') stack.pop();
        else stack.push(seg);
      }
      return Promise.resolve(stack.join('/'));
    },
    bind_document_root: () => Promise.resolve(),
    register_asset: () => Promise.resolve({ assetId: 'a1', mime: 'image/png', sizeBytes: 1 }),
    release_document_assets: () => Promise.resolve(),
    open_external_url: () => Promise.resolve(),
    open_external_file: () => Promise.resolve(),
    take_pending_open_paths: () => Promise.resolve([]),
    confirm_close: () => Promise.resolve(),
    save_unsaved_session: ({ snapshot }) => {
      unsavedSession = snapshot.tabs.length > 0 ? snapshot : null;
      return Promise.resolve();
    },
    forget_unsaved_tab: ({ id }) => {
      if (unsavedSession) {
        const tabs = unsavedSession.tabs.filter((tab) => tab.tabId !== id);
        unsavedSession = tabs.length > 0 ? { ...unsavedSession, tabs } : null;
      }
      return Promise.resolve();
    },
    load_unsaved_session: () => Promise.resolve(unsavedSession),
    pick_folder: () => Promise.resolve(null),
    list_directory: () => Promise.resolve({ path: '/', entries: [], truncated: false }),
    workspace_file_action: () => Promise.resolve(null),
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
  };
}

async function setupDoc(
  content = '# hello\n\nworld\n',
): Promise<{ path: string; files: Map<string, MockFile> }> {
  const files = new Map<string, MockFile>([
    ['/dir/a.md', { bytes: content, eol: 'lf', hasBom: false }],
  ]);
  setIpcBackend(makeBackend(files));
  useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
  await useAppStore.getState().openPaths(['/dir/a.md']);
  return { path: '/dir/a.md', files };
}

describe('document watch lifecycle', () => {
  const source = '/workspace/a.md';
  const renamed = '/workspace/renamed.md';
  const copy = '/other/copy.md';
  const store = useAppStore.getState;

  function setup() {
    const files = new Map<string, MockFile>([
      [source, { bytes: '# base', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    const sync = vi.spyOn(backend, 'sync_document_watches');
    setIpcBackend(backend);
    return { backend, files, sync };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((accept) => {
      resolve = accept;
    });
    return { promise, resolve };
  }

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({ docs: [], activeId: null, workspaceDir: null, modal: null, toasts: [] });
  });

  it('moves the window subscription on rename and Save As, then drops it on close', async () => {
    const { backend, files, sync } = setup();
    backend.workspace_file_action = async () => {
      const file = files.get(source)!;
      files.delete(source);
      files.set(renamed, file);
      return renamed;
    };
    await store().switchFolder('/workspace');
    await store().openPaths([source]);
    const id = store().activeId!;
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [source] }));
    await store().workspaceAction('/workspace', {
      kind: 'rename',
      path: source,
      name: 'renamed.md',
    });
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [renamed] }));
    expect(await store().saveAs(id, copy)).toBe(true);
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [copy] }));
    store().closeDoc(id);
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [] }));
    await store().openPaths([renamed]);
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [renamed] }));
    await store().switchFolder('/other');
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [] }));
  });

  it('follows an external move on concurrent opens and preserves the pinned draft and disk conflict', async () => {
    const { files, sync } = setup();
    files.get(source)!.fileKey = 'original';
    await store().openPaths([source]);
    const id = store().activeId!;
    store().togglePinned(id);
    store().applyEdit(id, '# draft');
    const destination = '/workspace/another/a.md';
    files.set(destination, { ...files.get(source)!, bytes: '# external edit' });
    files.delete(source);
    await Promise.all([
      store().markExternalChange(source),
      store().openFromExplorer(destination, false),
      store().openFromExplorer(destination, true),
    ]);

    expect(store().docs).toHaveLength(1);
    expect(store().docs[0]).toMatchObject({
      id,
      pinned: true,
      canonicalText: '# draft',
      file: { path: destination },
      externalChanged: { kind: 'changed', disk: { text: '# external edit' } },
    });
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [destination] }));
  });

  it('keeps separate tabs for an existing hard link and an identical copy', async () => {
    const { files } = setup();
    const original = files.get(source)!;
    original.fileKey = 'original';
    await store().openPaths([source]);
    files.set(renamed, original);
    await store().openPaths([renamed]);
    files.delete(source);
    files.set(copy, { ...original, fileKey: 'copy' });
    await store().openPaths([copy]);
    expect(store().docs.map((doc) => doc.file?.path)).toEqual([source, renamed, copy]);
  });

  it('releases a tab after a late registration reply', async () => {
    const { backend, sync } = setup();
    const finish = deferred<string[]>();
    sync.mockImplementationOnce(() => finish.promise);
    const stat = vi.spyOn(backend, 'stat_document');
    await store().openPaths([source]);
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [source] }));
    store().closeDoc(store().activeId!);
    finish.resolve([source]);
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [] }));
    expect(stat).not.toHaveBeenCalled();
  });

  it('checks the disk after subscription and preserves edits made during registration', async () => {
    const { files, sync } = setup();
    const finish = deferred<string[]>();
    sync.mockImplementationOnce(() => finish.promise);
    await store().openPaths([source]);
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [source] }));
    store().applyEdit(store().activeId!, '# draft');
    files.get(source)!.bytes = '# external version';
    finish.resolve([source]);
    await vi.waitFor(() => expect(store().docs[0]?.externalChanged?.kind).toBe('changed'));
    expect(store().docs[0]?.canonicalText).toBe('# draft');
  });

  it.each(['workspace switch', 'window close'] as const)(
    'discards a read returning after %s',
    async (kind) => {
      const { backend, sync } = setup();
      const open = await backend.open_document({ path: source });
      const finish = deferred<OpenResult>();
      backend.open_document = () => finish.promise;
      await store().switchFolder('/workspace');
      const reading = store().openPaths([source]);
      if (kind === 'window close') {
        const confirmClose = vi.spyOn(backend, 'confirm_close');
        await store().requestWindowClose();
        expect(confirmClose).toHaveBeenCalledOnce();
      } else {
        await store().switchFolder('/other');
      }
      finish.resolve(open);
      await reading;
      expect(store().docs).toHaveLength(0);
      expect(sync).not.toHaveBeenCalledWith({ paths: [source] });
    },
  );
});

describe('document store save/conflict flows', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('open → edit → save updates token and clears dirty', async () => {
    const { path, files } = await setupDoc();
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    expect(doc().file?.fileToken).toBe(sha256Hex(files.get(path)?.bytes ?? ''));

    useAppStore.getState().applyEdit(doc().id, '# hello\n\nchanged\n');
    expect(useAppStore.getState().docs[0]?.revision).toBe(1);

    const ok = await useAppStore.getState().save(doc().id);
    expect(ok).toBe(true);
    expect(useAppStore.getState().docs[0]?.savedRevision).toBe(1);
    expect(files.get(path)?.bytes).toBe('# hello\n\nchanged\n');
  });

  it.each([
    { change: 'none', expectedWrites: 2 },
    { change: 'disabled', expectedWrites: 1 },
    { change: 'delay', expectedWrites: 1 },
    { change: 'modal', expectedWrites: 1 },
    { change: 'conflict', expectedWrites: 1 },
  ])(
    'rechecks a queued auto-save after the previous write ($change)',
    async ({ change, expectedWrites }) => {
      const { files, path } = await setupDoc('# original');
      const before = useAppStore.getState();
      const id = before.activeId!;
      const backend = makeBackend(files);
      const writeText = backend.save_text_document;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const write = vi.spyOn(backend, 'save_text_document').mockImplementationOnce(async (args) => {
        await held;
        return writeText(args);
      });
      setIpcBackend(backend);
      useAppStore.setState({ prefs: { ...before.prefs, autoSave: true } });
      before.applyEdit(id, '# first draft');
      const first = before.save(id, { automatic: true });
      try {
        await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
        before.applyEdit(id, '# latest draft');
        const queued = before.save(id, { automatic: true });
        expect(write).toHaveBeenCalledTimes(1);

        if (change === 'disabled') before.updatePrefs({ autoSave: false });
        if (change === 'delay') before.updatePrefs({ autoSaveDelay: 3000 });
        if (change === 'modal')
          useAppStore.setState({ modal: { kind: 'confirm-close', docId: id } });
        if (change === 'conflict') files.get(path)!.bytes = '# external';
        release();

        expect(await first).toBe(change !== 'conflict');
        expect(await queued).toBe(expectedWrites === 2);
        expect(write).toHaveBeenCalledTimes(expectedWrites);
        const { docs } = useAppStore.getState();
        expect(docs[0]?.canonicalText).toBe('# latest draft');
        expect(isDirty(docs[0]!)).toBe(expectedWrites === 1);
        if (change === 'conflict') {
          expect(docs[0]?.externalChanged).toMatchObject({
            kind: 'changed',
            disk: { text: '# external' },
          });
          expect(files.get(path)?.bytes).toBe('# external');
        } else {
          expect(files.get(path)?.bytes).toBe(
            expectedWrites === 2 ? '# latest draft' : '# first draft',
          );
        }
      } finally {
        release();
        await first;
        useAppStore.setState({ prefs: before.prefs, modal: null });
      }
    },
  );

  it('keeps both the draft and disk snapshot when a save conflicts', async () => {
    const { path, files } = await setupDoc();
    const id = useAppStore.getState().activeId!;
    useAppStore.getState().applyEdit(id, '# mine\n');
    files.get(path)!.bytes = '# external\n';

    expect(await useAppStore.getState().save(id)).toBe(false);

    const { docs, modal } = useAppStore.getState();
    expect(docs[0]?.canonicalText).toBe('# mine\n');
    expect(docs[0]?.externalChanged).toMatchObject({
      kind: 'changed',
      disk: { text: '# external\n' },
    });
    expect(isDirty(docs[0]!)).toBe(true);
    expect(modal).toMatchObject({ kind: 'conflict', docId: id });
    expect(files.get(path)?.bytes).toBe('# external\n');
  });

  it('requires the reviewed token again when overwriting, including a missed watcher event', async () => {
    const { path, files } = await setupDoc('# original');
    const store = () => useAppStore.getState();
    const doc = () => store().docs[0]!;
    const id = doc().id;
    store().applyEdit(id, '# draft');
    files.get(path)!.bytes = '# first external';
    expect(await store().save(id)).toBe(false);
    const first = doc().externalChanged!;
    files.get(path)!.bytes = '# latest external';

    await store().resolveDiskChange('overwrite', first);
    expect(files.get(path)?.bytes).toBe('# latest external');
    expect(doc().canonicalText).toBe('# draft');
    expect(doc().externalChanged).toMatchObject({
      kind: 'changed',
      disk: { text: '# latest external' },
    });
    expect(store().modal?.message).toBe('diskConflictSaveRetry');

    await store().resolveDiskChange('overwrite', doc().externalChanged!);
    expect(store().modal).toBeNull();
    expect(files.get(path)?.bytes).toBe('# draft');
    expect(isDirty(doc())).toBe(false);
  });

  it('preserves a draft after deletion and does not discard if the file reappears', async () => {
    const { path, files } = await setupDoc('# original');
    const store = () => useAppStore.getState();
    const doc = () => store().docs[0]!;
    store().applyEdit(doc().id, '# draft');
    files.delete(path);
    await store().markExternalChange(path);
    expect(doc().externalChanged).toEqual({ kind: 'missing' });
    expect(doc().canonicalText).toBe('# draft');
    store().reviewDiskChange(doc().id);
    const missing = doc().externalChanged!;
    files.set(path, { bytes: '# recreated', eol: 'lf', hasBom: false });

    await store().resolveDiskChange('discard', missing);
    expect(doc().canonicalText).toBe('# draft');
    expect(doc().externalChanged).toMatchObject({ kind: 'changed', disk: { text: '# recreated' } });
    await store().resolveDiskChange('discard', doc().externalChanged!);
    expect(doc().canonicalText).toBe('# recreated');
    expect(files.get(path)?.bytes).toBe('# recreated');
    expect(store().modal).toBeNull();
  });

  it.each(['inline', 'paged'] as const)(
    'persists a conflicted draft on quit and restores it against the %s disk version',
    async (diskMode) => {
      const { path, files } = await setupDoc('# original');
      const store = () => useAppStore.getState();
      const doc = () => store().docs[0]!;
      const backend = makeBackend(files);
      const persist = backend.save_unsaved_session;
      let release!: () => void;
      backend.save_unsaved_session = ({ snapshot }) =>
        new Promise<void>((resolve) => {
          release = () => {
            void persist({ snapshot }).then(resolve);
          };
        });
      backend.confirm_close = vi.fn(backend.confirm_close);
      setIpcBackend(backend);
      store().applyEdit(doc().id, '# draft');
      files.get(path)!.bytes = '# disk';
      expect(await store().save(doc().id)).toBe(false);
      expect(store().modal?.kind).toBe('conflict');

      const closing = store().requestWindowClose();
      expect(backend.confirm_close).not.toHaveBeenCalled();
      release();
      await closing;
      expect(backend.confirm_close).toHaveBeenCalledOnce();
      expect(files.get(path)?.bytes).toBe('# disk');

      files.get(path)!.bytes = '# newest disk';
      if (diskMode === 'paged') {
        const open = backend.open_document;
        backend.open_document = async (args) => ({
          ...(await open(args)),
          paged: true,
          text: null,
        });
      }
      useAppStore.setState({ docs: [], activeId: null, modal: null, workspaceDir: null });
      // A project may already have opened this tab while restoring its layout.
      if (diskMode === 'paged') await store().openPaths([path]);
      expect(await store().restoreUnsavedSession(() => true)).toBe(true);
      expect(doc()).toMatchObject({
        canonicalText: '# draft',
        paged: false,
        externalChanged: {
          kind: 'changed',
          disk: {
            identity: { fileToken: sha256Hex('# newest disk') },
            text: diskMode === 'paged' ? null : '# newest disk',
          },
        },
      });
      expect(isDirty(doc())).toBe(true);
      expect(await store().save(doc().id)).toBe(false);
      expect(files.get(path)?.bytes).toBe('# newest disk');
      expect(store().modal?.kind).toBe('conflict');
    },
  );

  it('closing dirty tab shows confirm; cancel keeps everything (T-007)', async () => {
    const { path, files } = await setupDoc();
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    useAppStore.getState().applyEdit(doc().id, '# edited\n');
    useAppStore.getState().requestClose(doc().id);
    expect(useAppStore.getState().modal?.kind).toBe('confirm-close');
    await useAppStore.getState().resolveModal('cancel');
    expect(useAppStore.getState().docs).toHaveLength(1);
    expect(useAppStore.getState().docs[0]?.canonicalText).toBe('# edited\n');
    expect(files.get(path)?.bytes).toBe('# hello\n\nworld\n'); // disk untouched
    expect(useAppStore.getState().modal).toBeNull();
  });

  it('closing dirty tab with discard drops edits without writing (T-007)', async () => {
    const { path, files } = await setupDoc();
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    useAppStore.getState().applyEdit(doc().id, '# edited\n');
    useAppStore.getState().requestClose(doc().id);
    await useAppStore.getState().resolveModal('discard');
    expect(useAppStore.getState().docs).toHaveLength(0);
    expect(files.get(path)?.bytes).toBe('# hello\n\nworld\n');
  });

  it('save failure keeps dirty and shows toast (T-009 shape)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# hello\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.save_text_document = () => {
      throw { code: 'DISK_FULL', message: 'no space', recoverable: true } satisfies FileError;
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/a.md']);
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    useAppStore.getState().applyEdit(doc().id, '# x\n');
    const ok = await useAppStore.getState().save(doc().id);
    expect(ok).toBe(false);
    expect(useAppStore.getState().docs[0]?.revision).toBe(1);
    expect(useAppStore.getState().docs[0]?.savedRevision).toBe(0);
    expect(useAppStore.getState().toasts.length).toBeGreaterThan(0);
  });

  it('open with invalid utf8 shows toast and no tab (T-020 shape)', async () => {
    const backend = makeBackend(new Map());
    backend.open_document = () => {
      throw { code: 'INVALID_UTF8', message: 'bad utf8', recoverable: false } satisfies FileError;
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/bad.md']);
    expect(useAppStore.getState().docs).toHaveLength(0);
    expect(useAppStore.getState().toasts.some((t) => t.text.includes('UTF-8'))).toBe(true);
  });

  it('same path focuses existing tab instead of duplicating (T-019 shape)', async () => {
    await setupDoc();
    await useAppStore.getState().openPaths(['/dir/a.md']);
    expect(useAppStore.getState().docs).toHaveLength(1);
  });

  it('wysiwyg allowed pre-mount for html docs; final verdict is the mounted round-trip (ADR-0002)', async () => {
    await setupDoc('# t\n\n<script>alert(1)</script>\n');
    void (await Promise.resolve());
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    useAppStore.getState().setMode(doc().id, 'source');
    expect(useAppStore.getState().docs[0]?.mode).toBe('source');
    const res = useAppStore.getState().setMode(doc().id, 'wysiwyg');
    expect(res.ok).toBe(true);
    expect(useAppStore.getState().docs[0]?.mode).toBe('wysiwyg');
    // The deny path itself (round-trip damage → banner + auto switch back to
    // source) runs in the real adapter and is covered by Playwright smoke
    // ("doc that fails round-trip denied wysiwyg with banner").
  });

  it('crlf file saves back as crlf (T-006 shape, via mock eol round-trip)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/crlf.md', { bytes: '# t\r\n\r\nbody\r\n', eol: 'crlf', hasBom: true }],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/crlf.md']);
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    expect(doc().eol).toBe('crlf');
    expect(doc().hasBom).toBe(true);
    useAppStore.getState().applyEdit(doc().id, '# t\n\nbody2\n');
    await useAppStore.getState().save(doc().id);
    expect(files.get('/dir/crlf.md')?.bytes).toBe('﻿# t\r\n\r\nbody2\r\n');
  });

  it('explorer preview semantics: single click previews+replaces, double click pins', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
      ['/dir/b.md', { bytes: '# b\n', eol: 'lf', hasBom: false }],
      ['/dir/c.md', { bytes: '# c\n', eol: 'lf', hasBom: false }],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [], workspaceDir: null });
    const st = () => useAppStore.getState();

    await st().openFromExplorer('/dir/a.md', false); // single click → preview
    expect(st().docs).toHaveLength(1);
    expect(st().docs[0]?.preview).toBe(true);
    await st().openFromExplorer('/dir/b.md', false); // replaces preview a
    expect(st().docs).toHaveLength(1);
    expect(st().docs.find((d) => d.file?.path === '/dir/a.md')).toBeUndefined();
    expect(st().docs.find((d) => d.file?.path === '/dir/b.md')?.preview).toBe(true);

    await st().openFromExplorer('/dir/b.md', true); // double click pins
    expect(st().docs.find((d) => d.file?.path === '/dir/b.md')?.preview).toBe(false);

    await st().openFromExplorer('/dir/c.md', false); // new preview, pinned b stays
    expect(st().docs).toHaveLength(2);
    expect(st().docs.find((d) => d.file?.path === '/dir/c.md')?.preview).toBe(true);

    // Dirty preview tab is NOT replaced (data safety).
    st().applyEdit(st().docs[1]?.id ?? '', '# c edited\n');
    await st().openFromExplorer('/dir/a.md', false);
    expect(st().docs).toHaveLength(3);
    expect(st().docs.find((d) => d.file?.path === '/dir/c.md')).toBeDefined();
    expect(st().docs.find((d) => d.file?.path === '/dir/b.md')).toBeDefined();
    expect(st().docs.find((d) => d.file?.path === '/dir/a.md')?.preview).toBe(true);
  });

  // H04: open requests racing the FIRST read of a file merge into one tab
  // (G02), and the merged pin intent must land on that tab — dedup must not
  // mean "drop the second operation's semantics".
  describe('merged open intents (H04)', () => {
    type Deferred = { promise: Promise<OpenResult>; resolve: (r: OpenResult) => void };

    const deferredOpen = (): Deferred => {
      let resolve!: (r: OpenResult) => void;
      const promise = new Promise<OpenResult>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const openResult = (path: string): OpenResult => ({
      identity: ident(path, '# a\n'),
      kind: 'markdown',
      eol: 'lf',
      hasBom: false,
      mixedEol: false,
      text: '# a\n',
      paged: false,
    });

    /** Backend whose open_document waits for manual resolution per request. */
    const deferredBackend = (map: (path: string) => Deferred): IpcBackend => {
      const backend = makeBackend(
        new Map([['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }]]),
      );
      return {
        ...backend,
        open_document: ({ path }) => map(path).promise,
      };
    };

    const resetStore = () =>
      useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });

    it('double-click racing the first read pins the merged tab (single click → double click)', async () => {
      const d = deferredOpen();
      setIpcBackend(deferredBackend(() => d));
      resetStore();
      const st = () => useAppStore.getState();
      const single = st().openFromExplorer('/dir/a.md', false); // preview first
      const dbl = st().openFromExplorer('/dir/a.md', true); // double-click pins
      d.resolve(openResult('/dir/a.md'));
      await Promise.all([single, dbl]);
      expect(st().docs).toHaveLength(1); // G02: one tab
      expect(st().docs[0]?.preview).toBe(false); // H04: pin intent merged in
      expect(st().activeId).toBe(st().docs[0]?.id);
    });

    it('equivalent path string returning the same canonical identity pins the tab', async () => {
      const direct = deferredOpen();
      const dotted = deferredOpen();
      setIpcBackend(deferredBackend((path) => (path === '/dir/a.md' ? direct : dotted)));
      resetStore();
      const st = () => useAppStore.getState();
      const single = st().openPaths(['/dir/a.md'], { preview: true });
      const dbl = st().openFromExplorer('/dir/./a.md', true);
      direct.resolve(openResult('/dir/a.md'));
      dotted.resolve(openResult('/dir/a.md')); // canonicalized to the same file
      await Promise.all([single, dbl]);
      expect(st().docs).toHaveLength(1);
      expect(st().docs[0]?.file?.path).toBe('/dir/a.md');
      expect(st().docs[0]?.preview).toBe(false);
    });

    it('a formal open of an existing preview tab pins it (pre-await branch)', async () => {
      const files = new Map<string, MockFile>([
        ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
      ]);
      setIpcBackend(makeBackend(files));
      resetStore();
      const st = () => useAppStore.getState();
      await st().openPaths(['/dir/a.md'], { preview: true });
      expect(st().docs[0]?.preview).toBe(true);
      await st().openPaths(['/dir/a.md']); // menu/OS open: non-preview
      expect(st().docs).toHaveLength(1);
      expect(st().docs[0]?.preview).toBe(false);
      expect(st().activeId).toBe(st().docs[0]?.id);
    });

    it('pin intent upgrades monotonically: a later preview never unpins', async () => {
      const files = new Map<string, MockFile>([
        ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
      ]);
      setIpcBackend(makeBackend(files));
      resetStore();
      const st = () => useAppStore.getState();
      await st().openFromExplorer('/dir/a.md', true); // double click → pinned
      await st().openFromExplorer('/dir/a.md', false); // later single click
      expect(st().docs).toHaveLength(1);
      expect(st().docs[0]?.preview).toBe(false); // stays pinned
    });
  });

  it('saveAll saves only dirty markdown docs and returns the count', async () => {
    await setupDoc('# one\n');
    const st = () => useAppStore.getState();
    const first = st().docs[0]?.id ?? '';
    st().applyEdit(first, '# one edited\n');
    // Second doc: new untitled markdown, edited too.
    st().openNewMarkdown();
    const second = st().docs[1]?.id ?? '';
    st().applyEdit(second, '# two\n');
    // Third doc: clean.
    st().openNewMarkdown();
    const saved = await st().saveAll();
    expect(saved).toBe(2);
    expect(st().docs[0]?.savedRevision).toBe(st().docs[0]?.revision);
    expect(st().docs[1]?.savedRevision).toBe(st().docs[1]?.revision);
  });

  it('openFolder sets workspaceDir; closeFolder clears it', async () => {
    const backend = makeBackend(new Map());
    backend.pick_folder = () => Promise.resolve('/dir');
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [], workspaceDir: null });
    await useAppStore.getState().openFolder();
    expect(useAppStore.getState().workspaceDir).toBe('/dir');
    useAppStore.getState().closeFolder();
    expect(useAppStore.getState().workspaceDir).toBeNull();
  });

  it('edits made while a save is in flight stay dirty (R02)', async () => {
    // Controlled in-flight save: resolve only after the second edit landed.
    let release!: (v: { identity: FileIdentity }) => void;
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# v1\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.save_text_document = ({ path, text }) => {
      const f = files.get(path);
      if (!f) throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      f.bytes = text; // disk gets the FIRST snapshot only
      return new Promise((resolvePromise) => {
        release = resolvePromise as typeof release;
      });
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/a.md']);
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    useAppStore.getState().applyEdit(doc().id, '# save-me\n'); // revision 1
    const saving = useAppStore.getState().save(doc().id);
    // serializeSave queues the task on a microtask chain: wait for the
    // backend call to actually start before editing again.
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    useAppStore.getState().applyEdit(doc().id, '# save-me\n\nplus late edit\n'); // revision 2 during flight
    release({ identity: ident('/dir/a.md', '# save-me\n') });
    await saving;
    expect(files.get('/dir/a.md')?.bytes).toBe('# save-me\n'); // disk = old text
    expect(useAppStore.getState().docs[0]?.savedRevision).toBe(1); // bound to request revision
    expect(useAppStore.getState().docs[0]?.revision).toBe(2); // stays dirty
  });

  it('saveAs overwrite confirm writes to the PICKED destination, not the original (R01)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# original\n', eol: 'lf', hasBom: false }],
      ['/dir/b.md', { bytes: '# existing b\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.pick_save_destination = () => Promise.resolve('/dir/b.md');
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/a.md']);
    const doc = () => {
      const d = useAppStore.getState().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    useAppStore.getState().applyEdit(doc().id, '# edited\n');
    // First attempt hits PATH_EXISTS for the picked target.
    const first = await useAppStore.getState().saveAs(doc().id);
    expect(first).toBe(false);
    const modal = useAppStore.getState().modal;
    expect(modal?.kind).toBe('overwrite');
    expect(modal?.targetPath).toBe('/dir/b.md');
    await useAppStore.getState().resolveModal('overwrite');
    expect(files.get('/dir/b.md')?.bytes).toBe('# edited\n'); // picked target overwritten
    expect(files.get('/dir/a.md')?.bytes).toBe('# original\n'); // original untouched
    expect(useAppStore.getState().modal).toBeNull();
  });

  it('blocks Save As to another tab both initially and after the dialog opens', async () => {
    const source = '/dir/source.md';
    const target = '/dir/target.md';
    const files = new Map<string, MockFile>([
      [source, { bytes: '# original\n', eol: 'lf', hasBom: false }],
      [target, { bytes: '# target\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    const write = vi.spyOn(backend, 'save_text_document_as');
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths([source, target]);
    const [sourceDoc, targetDoc] = st().docs;
    st().applyEdit(sourceDoc!.id, '# source draft\n');
    st().applyEdit(targetDoc!.id, '# target draft\n');

    expect(await st().saveAs(sourceDoc!.id, target)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(st().docs.map((doc) => doc.canonicalText)).toEqual([
      '# source draft\n',
      '# target draft\n',
    ]);
    expect(st().toasts.at(-1)?.text).toContain('另一个标签页');

    st().closeDoc(targetDoc!.id);
    expect(await st().saveAs(sourceDoc!.id, target)).toBe(false);
    expect(st().modal?.kind).toBe('overwrite');
    await st().openPaths([target]);
    await st().resolveModal('overwrite');
    expect(write).toHaveBeenCalledTimes(1);
    expect(files.get(target)?.bytes).toBe('# target\n');
    expect(st().docs.map((doc) => doc.file?.path)).toEqual([source, target]);
    expect(st().docs[0]?.canonicalText).toBe('# source draft\n');
    expect(isDirty(st().docs[0]!)).toBe(true);
  });

  it('keeps the source and its unsaved text when Save As fails with a permission error', async () => {
    const source = '/dir/source.md';
    const files = new Map<string, MockFile>([
      [source, { bytes: '# original\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.save_text_document_as = () =>
      Promise.reject({ code: 'PERMISSION_DENIED', message: 'denied', recoverable: false });
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths([source]);
    const id = st().activeId!;
    st().applyEdit(id, '# source draft\n');
    expect(await st().saveAs(id, '/readonly/copy.md')).toBe(false);
    const current = st().docs[0]!;
    expect(current.canonicalText).toBe('# source draft\n');
    expect(current.file?.path).toBe(source);
    expect(isDirty(current)).toBe(true);
    expect(files.get(source)?.bytes).toBe('# original\n');
    expect(st().toasts.at(-1)?.text).toContain('权限');
  });

  it('resumes the pending close only after an untitled draft is saved to the confirmed target', async () => {
    const target = '/dir/untitled.md';
    const files = new Map<string, MockFile>([
      [target, { bytes: '# existing\n', eol: 'lf', hasBom: false }],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    st().openNewMarkdown();
    const id = st().activeId!;
    st().applyEdit(id, '# untitled draft\n');
    st().requestClose(id);
    await st().resolveModal('save');
    expect(st().modal?.kind).toBe('overwrite');
    await st().resolveModal('cancel');
    expect(st().modal?.kind).toBe('confirm-close');
    expect(isDirty(st().docs[0]!)).toBe(true);

    await st().resolveModal('save');
    await st().resolveModal('overwrite');
    expect(st().modal).toBeNull();
    expect(st().docs).toHaveLength(0);
    expect(files.get(target)?.bytes).toBe('# untitled draft\n');
  });

  it('preview tab with unflushed edits is pinned, never silently deleted (R05)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
      ['/dir/b.md', { bytes: '# b\n', eol: 'lf', hasBom: false }],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md'], { preview: true });
    const previewId = st().docs[0]?.id ?? '';
    // Simulate a mounted editor whose debounced text has NOT reached the store.
    const unregister = registerFlush(previewId, () => '# a edited\n');
    await st().openPaths(['/dir/b.md'], { preview: true });
    expect(st().docs.some((d) => d.file?.path === '/dir/a.md')).toBe(true); // survived
    const a = st().docs.find((d) => d.file?.path === '/dir/a.md');
    expect(a?.preview).toBe(false); // pinned instead of replaced
    expect(a?.canonicalText).toBe('# a edited\n'); // flushed input preserved
    expect(a && a.revision > a.savedRevision).toBe(true);
    unregister();
  });

  it('mixed-EOL Markdown opens in Reader and rejects rich editing (N4)', async () => {
    const backend = makeBackend(
      new Map([['/dir/mixed.md', { bytes: '# t\n', eol: 'lf', hasBom: false }]]),
    );
    backend.open_document = ({ path }) => {
      if (path !== '/dir/mixed.md') {
        throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      }
      return Promise.resolve({
        identity: ident(path, '# t\n'),
        kind: 'markdown' as const,
        eol: 'crlf' as const,
        hasBom: false,
        mixedEol: true,
        text: '# t\n',
        paged: false,
      });
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const store = useAppStore.getState();
    await store.openPaths(['/dir/mixed.md']);
    const doc = useAppStore.getState().docs[0]!;
    expect(doc.mode).toBe('read');
    expect(store.setMode(doc.id, 'wysiwyg').ok).toBe(false);
  });

  it('markdown documents bind their directory as asset root (R09)', async () => {
    const captured: { bound?: { documentId: string; path: string } } = {};
    const backend = makeBackend(
      new Map([['/dir/pics.md', { bytes: '# p\n', eol: 'lf', hasBom: false }]]),
    );
    backend.bind_document_root = (args) => {
      captured.bound = args;
      return Promise.resolve();
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/pics.md']);
    // The bind runs through the release→bind async chain (RR09).
    await vi.waitFor(() => expect(captured.bound).toBeDefined());
    expect(captured.bound?.path).toBe('/dir/pics.md');
    expect(captured.bound?.documentId).toBe(useAppStore.getState().docs[0]?.id);
  });

  it('window close persists unsaved tabs without prompting and restores them on next launch', async () => {
    let confirmations = 0;
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.confirm_close = () => {
      confirmations++;
      return Promise.resolve();
    };
    backend.authorize_paths = ({ paths }) => Promise.resolve(paths);
    setIpcBackend(backend);
    useAppStore.setState({
      docs: [],
      activeId: null,
      modal: null,
      toasts: [],
      workspaceDir: null,
    });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md']);

    // Clean window closes immediately with empty unsaved snapshot.
    await st().requestWindowClose();
    expect(confirmations).toBe(1);
    expect(st().modal).toBeNull();
    expect(await backend.load_unsaved_session()).toBeNull();

    // Dirty named + untitled tabs close silently without modal and restore as dirty.
    const namedId = st().docs[0]!.id;
    st().togglePinned(namedId);
    st().setMode(namedId, 'source');
    st().applyEdit(namedId, '# a unsaved\n');
    st().openNewMarkdown();
    const untitledId = st().activeId!;
    st().applyEdit(untitledId, '# new draft\n');

    await st().requestWindowClose();
    expect(confirmations).toBe(2);
    expect(st().modal).toBeNull();
    expect(files.get('/dir/a.md')?.bytes).toBe('# a\n');

    // Simulate next launch.
    useAppStore.setState({ docs: [], activeId: null, modal: null, workspaceDir: null });
    await st().restoreLastSession(() => true);
    expect(st().docs).toHaveLength(2);
    const restoredNamed = st().docs.find((d) => d.file?.path === '/dir/a.md');
    const restoredUntitled = st().docs.find((d) => d.file === null);
    expect(restoredNamed?.canonicalText).toBe('# a unsaved\n');
    expect(restoredNamed?.pinned).toBe(true);
    expect(restoredNamed?.mode).toBe('source');
    expect(isDirty(restoredNamed!)).toBe(true);
    expect(restoredUntitled?.canonicalText).toBe('# new draft\n');
    expect(isDirty(restoredUntitled!)).toBe(true);
    expect(st().activeId).toBe(restoredUntitled?.id);
    expect(files.get('/dir/a.md')?.bytes).toBe('# a\n');

    // Individual tab close still prompts confirm-close.
    st().requestClose(restoredUntitled!.id);
    expect(st().modal?.kind).toBe('confirm-close');
    await st().resolveModal('discard');
    expect(st().docs).toHaveLength(1);

    // Saving the restored named doc writes to disk and clears dirty state.
    expect(await st().save(restoredNamed!.id)).toBe(true);
    expect(files.get('/dir/a.md')?.bytes).toBe('# a unsaved\n');
    expect(isDirty(st().docs[0]!)).toBe(false);

    // Clean close clears the persisted unsaved session.
    await st().requestWindowClose();
    expect(confirmations).toBe(3);
    expect(await backend.load_unsaved_session()).toBeNull();
  });

  it('Hot Exit restores the source draft without carrying over pending overwrite consent', async () => {
    const source = '/dir/source.md';
    const target = '/dir/target.md';
    const files = new Map<string, MockFile>([
      [source, { bytes: '# original\n', eol: 'lf', hasBom: false }],
      [target, { bytes: '# target\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    const confirmClose = vi.spyOn(backend, 'confirm_close');
    const sync = vi.spyOn(backend, 'sync_document_watches');
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [], workspaceDir: null });
    const st = () => useAppStore.getState();
    await st().openPaths([source]);
    const id = st().activeId!;
    st().applyEdit(id, '# source draft\n');
    expect(await st().saveAs(id, target)).toBe(false);
    expect(st().modal?.targetPath).toBe(target);

    await st().requestWindowClose();
    expect(confirmClose).toHaveBeenCalledOnce();
    const snapshot = await backend.load_unsaved_session();
    expect(snapshot?.tabs).toHaveLength(1);
    expect(files.get(target)?.bytes).toBe('# target\n');

    files.get(source)!.bytes = '# changed on disk\n';
    useAppStore.setState({ docs: [], activeId: null, modal: null, workspaceDir: null });
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [] }));
    const authorize = vi.spyOn(backend, 'authorize_paths');
    await st().restoreLastSession(() => true);
    expect(authorize).toHaveBeenCalledWith({ paths: [source] });
    await vi.waitFor(() => expect(sync).toHaveBeenLastCalledWith({ paths: [source] }));
    expect(st().docs[0]?.file?.path).toBe(source);
    expect(st().docs[0]?.canonicalText).toBe('# source draft\n');
    expect(st().docs[0]?.externalChanged?.kind).toBe('changed');
    expect(st().modal).toBeNull();
  });

  it('window close stays open with toast if saving unsaved session fails', async () => {
    let confirmations = 0;
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.confirm_close = () => {
      confirmations++;
      return Promise.resolve();
    };
    backend.save_unsaved_session = () =>
      Promise.reject({
        code: 'DISK_FULL',
        message: 'disk full',
        recoverable: true,
      } satisfies FileError);
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md']);
    st().applyEdit(st().docs[0]!.id, '# unsaved\n');
    await st().requestWindowClose();
    expect(confirmations).toBe(0);
    expect(st().toasts.length).toBeGreaterThan(0);
  });

  it('restores missing unsaved files as untitled dirty tabs without losing edits', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/gone.md', { bytes: '# original\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.authorize_paths = ({ paths }) => Promise.resolve(paths);
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/gone.md']);
    st().applyEdit(st().docs[0]!.id, '# still here\n');
    await st().requestWindowClose();

    files.delete('/dir/gone.md');
    useAppStore.setState({ docs: [], activeId: null, modal: null, workspaceDir: null });
    await st().restoreLastSession(() => true);
    expect(st().docs).toHaveLength(1);
    expect(st().docs[0]?.file).toBeNull();
    expect(st().docs[0]?.canonicalText).toBe('# still here\n');
    expect(isDirty(st().docs[0]!)).toBe(true);
  });

  it('saves arbitrary JSON text with its original line endings and BOM', async () => {
    const path = '/dir/a.json';
    const files = new Map<string, MockFile>([
      [path, { bytes: '\uFEFF{\r\n  "value": 1\r\n}\r\n', eol: 'crlf', hasBom: true }],
    ]);
    const backend = makeBackend(files);
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const store = useAppStore.getState();
    await store.openPaths([path]);
    const id = useAppStore.getState().activeId!;
    store.applyEdit(id, '{\n  "value": ');
    expect(await store.saveAll()).toBe(1);
    expect(files.get(path)?.bytes).toBe('\uFEFF{\r\n  "value": ');
    expect(useAppStore.getState().docs[0]?.file?.kind).toBe('json');

    const pick = vi.fn(() => Promise.resolve('/dir/copy.json'));
    backend.pick_save_destination = pick;
    expect(await store.saveAs(id)).toBe(true);
    expect(pick).toHaveBeenCalledWith({ defaultName: 'a.json', kind: 'json' });
    expect(files.get('/dir/copy.json')?.bytes).toBe('\uFEFF{\r\n  "value": ');
  });

  it('image documents cannot be saved as text', async () => {
    const backend = makeBackend(new Map());
    const saveText = vi.spyOn(backend, 'save_text_document');
    const saveCopy = vi.spyOn(backend, 'save_text_document_as');
    setIpcBackend(backend);
    useAppStore.setState({
      docs: [
        {
          ...newUntitledMarkdown('image'),
          kind: 'image',
          file: ident('/dir/a.png', 'image'),
        },
      ],
      activeId: 'image',
      modal: null,
      toasts: [],
    });
    const store = useAppStore.getState();
    expect(await store.save('image')).toBe(false);
    expect(await store.saveAs('image', '/dir/copy.png')).toBe(false);
    expect(saveText).not.toHaveBeenCalled();
    expect(saveCopy).not.toHaveBeenCalled();
  });

  // ---------- third-round review regressions (RR03–RR09) ----------

  async function setupPagedDoc() {
    const backend = makeBackend(new Map());
    backend.open_document = ({ path }) => {
      if (path !== '/dir/big.md') {
        throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      }
      return Promise.resolve({
        identity: ident('/dir/big.md', 'huge'),
        kind: 'markdown' as const,
        eol: null,
        hasBom: null,
        mixedEol: null,
        text: null, // paged: full text never reached the frontend
        paged: true,
      });
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/big.md']);
    return backend;
  }

  it('paged markdown rejects every write entry: no empty saveAs/save IPC (RR03)', async () => {
    const backend = await setupPagedDoc();
    const writeSpy = vi.fn();
    backend.save_text_document = () => {
      writeSpy();
      return Promise.resolve({ identity: ident('/dir/big.md', 'x') });
    };
    backend.save_text_document_as = () => {
      writeSpy();
      return Promise.resolve({ kind: 'saved', identity: ident('/dir/copy.md', 'x') });
    };
    const st = () => useAppStore.getState();
    const id = st().docs[0]?.id ?? '';
    expect(st().docs[0]?.paged).toBe(true);

    expect(await st().save(id)).toBe(false);
    expect(await st().saveAs(id)).toBe(false);
    // Overwrite entry is guarded too (unreachable in practice since the
    // dialog never opens, but the branch must not write).
    useAppStore.setState({
      modal: {
        kind: 'overwrite',
        docId: id,
        targetPath: '/dir/copy.md',
        targetToken: 'test-token',
      },
    });
    await st().resolveModal('overwrite');
    expect(writeSpy).not.toHaveBeenCalled();
    expect(st().toasts.some((t) => t.text.includes('只读'))).toBe(true);
  });

  it('save-and-close keeps the tab when an edit lands during the save (RR04)', async () => {
    let release!: (v: { identity: FileIdentity }) => void;
    let calls = 0;
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# v1\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.save_text_document = ({ path, text }) => {
      const f = files.get(path);
      if (!f) throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      f.bytes = text;
      calls++;
      if (calls === 1) {
        // First save hangs until the test releases it (edit lands mid-flight).
        return new Promise((resolvePromise) => {
          release = resolvePromise as typeof release;
        });
      }
      return Promise.resolve({ identity: ident(path, text) });
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md']);
    const doc = () => {
      const d = st().docs[0];
      if (!d) throw new Error('expected one doc');
      return d;
    };
    st().applyEdit(doc().id, '# save-me\n'); // v1, dirty → confirm-close
    st().requestClose(doc().id);
    expect(st().modal?.kind).toBe('confirm-close');
    const closing = st().resolveModal('save');
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    st().applyEdit(doc().id, '# save-me\n\nplus late edit\n'); // v2 during flight
    release({ identity: ident('/dir/a.md', '# save-me\n') });
    await closing;
    // v1 wrote successfully, but v2 is unsaved: the tab MUST stay open.
    expect(st().docs).toHaveLength(1);
    expect(doc().revision).toBe(2);
    expect(doc().savedRevision).toBe(1);
    expect(isDirty(doc())).toBe(true);
    expect(st().toasts.some((t) => t.text.includes('新的输入'))).toBe(true);
    // The kept tab is still closable after a clean second round.
    const ok = await st().save(doc().id);
    expect(ok).toBe(true);
    st().closeDoc(doc().id);
    expect(st().docs).toHaveLength(0);
  });

  it('saveAll flushes pending editor input of CLEAN docs before filtering (RR05)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/clean.md', { bytes: '# clean\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    const saveSpy = vi.fn();
    backend.save_text_document = ({ path, text }) => {
      saveSpy(text);
      const f = files.get(path);
      if (f) f.bytes = text;
      return Promise.resolve({ identity: ident(path, text) });
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/clean.md']);
    const id = st().docs[0]?.id ?? '';
    expect(isDirty(st().docs[0]!)).toBe(false); // store-clean…
    // …but a mounted editor has input the debounce has not applied yet.
    const unregister = registerFlush(id, () => '# clean typed\n');
    const saved = await st().saveAll();
    unregister();
    expect(saved).toBe(1);
    expect(saveSpy).toHaveBeenCalledWith('# clean typed\n'); // not skipped
    expect(files.get('/dir/clean.md')?.bytes).toBe('# clean typed\n');
  });

  it('save-and-close waits for conflict resolution and cancel preserves the draft', async () => {
    const { path, files } = await setupDoc();
    const st = () => useAppStore.getState();
    const doc = () => st().docs[0]!;
    const backend = makeBackend(files);
    backend.pick_save_destination = () => Promise.resolve('/dir/a-copy.md');
    setIpcBackend(backend);
    st().applyEdit(doc().id, '# mine\n');
    files.get(path)!.bytes = '# external\n';
    st().requestClose(doc().id);
    await st().resolveModal('save');
    expect(st().modal).toMatchObject({ kind: 'conflict', returnTo: { kind: 'confirm-close' } });
    expect(doc().canonicalText).toBe('# mine\n');

    await st().resolveModal('cancel');
    expect(st().modal?.kind).toBe('confirm-close');
    await st().resolveModal('cancel');
    expect(st().docs).toHaveLength(1);
    expect(files.get(path)?.bytes).toBe('# external\n');

    st().requestClose(doc().id);
    await st().resolveModal('save');
    await st().resolveDiskChange('save-as', doc().externalChanged!);
    expect(st().docs).toHaveLength(0);
    expect(st().modal).toBeNull();
    expect(files.get(path)?.bytes).toBe('# external\n');
    expect(files.get('/dir/a-copy.md')?.bytes).toBe('# mine\n');
  });

  it("an unrelated open modal is not clobbered by another doc's conflict (N13 kept)", async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
      ['/dir/b.md', { bytes: '# b\n', eol: 'lf', hasBom: false }],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md']);
    await st().openPaths(['/dir/b.md']);
    const a = st().docs[0]!;
    const b = st().docs[1]!;
    st().applyEdit(a.id, '# a dirty\n'); // a's close dialog is open…
    st().requestClose(a.id);
    expect(st().modal?.kind).toBe('confirm-close');
    // …when b (not part of that dialog) hits a conflict.
    st().applyEdit(b.id, '# b dirty\n');
    files.get('/dir/b.md')!.bytes = '# b external\n';
    const ok = await st().save(b.id);
    expect(ok).toBe(false);
    expect(st().modal?.kind).toBe('confirm-close'); // untouched
    expect(st().modal?.docId).toBe(a.id);
    expect(st().docs.find((d) => d.id === b.id)?.canonicalText).toBe('# b dirty\n');
  });

  // ---------- fourth-round review regressions (F02/F03) ----------

  it('window close flushes debounced editor input into the unsaved session snapshot (F02)', async () => {
    let confirmations = 0;
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# v1\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.confirm_close = () => {
      confirmations++;
      return Promise.resolve();
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md']);
    const id = st().docs[0]?.id ?? '';
    const unregister = registerFlush(id, () => '# v1\n\ndebounced input\n');
    await st().requestWindowClose();
    unregister();
    expect(confirmations).toBe(1);
    const saved = await backend.load_unsaved_session();
    expect(saved?.tabs).toHaveLength(1);
    expect(saved?.tabs[0]?.text).toBe('# v1\n\ndebounced input\n');
  });

  it('saveAs captures editor input that landed while the dialog was open (F03)', async () => {
    let releasePicker!: (p: string) => void;
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.pick_save_destination = () =>
      new Promise((resolve) => {
        releasePicker = resolve as typeof releasePicker;
      });
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/dir/a.md']);
    const id = st().docs[0]?.id ?? '';
    let editorText = '# a\n'; // matches the store: pre-dialog flush is a no-op
    const unregister = registerFlush(id, () => editorText);
    const saving = st().saveAs(id);
    await vi.waitFor(() => expect(typeof releasePicker).toBe('function')); // dialog pending
    editorText = '# a\n\ntyped while dialog open\n'; // still in debounce
    releasePicker('/dir/copy.md');
    const ok = await saving;
    expect(ok).toBe(true);
    // The copy must carry the LATEST buffer, not the pre-dialog snapshot.
    expect(files.get('/dir/copy.md')?.bytes).toBe('# a\n\ntyped while dialog open\n');
    unregister();
  });

  it('saveAs bumps assetRootRevision and rebinds the root after release (RR09)', async () => {
    const files = new Map<string, MockFile>([
      ['/a/doc.md', { bytes: '# with pic\n![p](pic.png)\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    const binds: Array<{ documentId: string; path: string }> = [];
    const releases: string[] = [];
    backend.bind_document_root = ({ documentId, path }) => {
      binds.push({ documentId, path });
      return Promise.resolve();
    };
    backend.release_document_assets = ({ documentId }) => {
      releases.push(documentId);
      return Promise.resolve();
    };
    backend.pick_save_destination = () => Promise.resolve('/b/doc.md');
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    const st = () => useAppStore.getState();
    await st().openPaths(['/a/doc.md']);
    const id = st().docs[0]?.id ?? '';
    await vi.waitFor(() => expect(st().docs[0]?.assetRootRevision).toBe(1));

    const ok = await st().saveAs(id);
    expect(ok).toBe(true);
    // Old assets released (open + saveAs each release before rebinding),
    // then the NEW directory bound, then the revision bump that invalidates
    // Reader/WYSIWYG resolution caches.
    expect(binds).toHaveLength(2);
    expect(binds[1]?.path).toBe('/b/doc.md');
    expect(releases).toEqual([id, id]);
    expect(st().docs[0]?.assetRootRevision).toBe(2);
    expect(files.get('/b/doc.md')?.bytes).toContain('pic.png');
  });
});

// ---------- fifth-round review regressions (G01/G02) ----------

const diskResult = (path: string, bytes: string) => ({
  identity: ident(path, bytes),
  kind: 'markdown' as const,
  eol: 'lf' as const,
  hasBom: false,
  mixedEol: false,
  text: bytes,
  paged: false,
});

describe('watcher reloads', () => {
  it('reloads a clean document in its selected mode and leaves unrelated dialogs open', async () => {
    const { path, files } = await setupDoc();
    const store = useAppStore.getState();
    const id = store.activeId!;
    store.setMode(id, 'split');
    store.togglePinned(id);
    const modal = { kind: 'about', docId: '' } as const;
    useAppStore.setState({ modal });

    files.get(path)!.bytes = '# external';
    await store.markExternalChange(path);

    expect(useAppStore.getState().docs[0]).toMatchObject({
      id,
      canonicalText: '# external',
      mode: 'split',
      pinned: true,
      generation: 1,
      revision: 0,
      savedRevision: 0,
    });
    expect(useAppStore.getState().modal).toBe(modal);
  });

  it('keeps input entered during a disk read even before editor debounce', async () => {
    const { path, files } = await setupDoc('# original');
    const backend = makeBackend(files);
    let release!: (result: OpenResult) => void;
    backend.open_document = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    setIpcBackend(backend);
    const store = useAppStore.getState();
    const id = store.activeId!;
    files.get(path)!.bytes = '# disk';
    const checking = store.markExternalChange(path);
    await vi.waitFor(() => expect(release).toBeDefined());
    const unregister = registerFlush(id, () => '# draft from editor');
    try {
      release(diskResult(path, '# disk'));
      await checking;
      expect(useAppStore.getState().docs[0]).toMatchObject({
        canonicalText: '# draft from editor',
        externalChanged: { kind: 'changed', disk: { text: '# disk' } },
        generation: 0,
      });
    } finally {
      unregister();
    }
  });

  it('keeps only the newest result when another watcher notification arrives during a read', async () => {
    const { path, files } = await setupDoc('# original');
    const backend = makeBackend(files);
    const open = backend.open_document;
    let release!: (result: OpenResult) => void;
    backend.open_document = vi.fn(open).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    setIpcBackend(backend);
    const store = useAppStore.getState();
    store.applyEdit(store.activeId!, '# draft');
    files.get(path)!.bytes = '# first';
    const first = store.markExternalChange(path);
    await vi.waitFor(() => expect(release).toBeDefined());
    files.get(path)!.bytes = '# latest';
    const second = store.markExternalChange(path);
    release(diskResult(path, '# first'));
    await Promise.all([first, second]);
    expect(useAppStore.getState().docs[0]).toMatchObject({
      canonicalText: '# draft',
      externalChanged: { kind: 'changed', disk: { text: '# latest' } },
      generation: 0,
    });
  });

  it('ignores a reload response after its tab was closed', async () => {
    const { path, files } = await setupDoc();
    const backend = makeBackend(files);
    let release: ((result: ReturnType<typeof diskResult>) => void) | undefined;
    backend.open_document = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    setIpcBackend(backend);
    const store = useAppStore.getState();
    const id = store.activeId!;
    files.get(path)!.bytes = '# external';
    const reloading = store.markExternalChange(path);
    await vi.waitFor(() => expect(release).toBeDefined());
    store.closeDoc(id);
    release!(diskResult(path, '# external'));
    await reloading;
    expect(useAppStore.getState().docs).toHaveLength(0);
  });
});

describe('concurrent opens of the same path (G02)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('Promise.all of the same path creates ONE tab and one root bind (G02)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    let opens = 0;
    const baseOpen = backend.open_document;
    backend.open_document = (args) => {
      opens++;
      return baseOpen(args);
    };
    const binds: string[] = [];
    backend.bind_document_root = ({ path }) => {
      binds.push(path);
      return Promise.resolve();
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await Promise.all([
      useAppStore.getState().openPaths(['/dir/a.md']),
      useAppStore.getState().openPaths(['/dir/a.md']),
    ]);
    const st = useAppStore.getState();
    expect(st.docs).toHaveLength(1);
    expect(st.docs.filter((d) => d.file?.path === '/dir/a.md')).toHaveLength(1);
    expect(st.activeId).toBe(st.docs[0]?.id); // focused, not duplicated
    expect(opens).toBe(1); // the two requests shared ONE IPC call
    await vi.waitFor(() => expect(binds).toHaveLength(1)); // one resource lifecycle
  });

  it('equivalent paths merge through the canonical identity (G02)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    // '/dir/./a.md' canonicalizes to '/dir/a' + identity.path is the key.
    backend.open_document = ({ path }) => {
      const key = path.replace('/./', '/');
      const f = files.get(key);
      if (!f) throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      return Promise.resolve(diskResult(key, f.bytes));
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await Promise.all([
      useAppStore.getState().openPaths(['/dir/a.md']),
      useAppStore.getState().openPaths(['/dir/./a.md']),
    ]);
    const st = useAppStore.getState();
    expect(st.docs).toHaveLength(1); // one canonical buffer
    expect(st.docs[0]?.file?.path).toBe('/dir/a.md');
    expect(st.docs.filter((d) => d.canonicalText === '# a\n')).toHaveLength(1);
  });

  it('re-opening an existing dirty doc keeps ONE buffer with its edits (G02)', async () => {
    const files = new Map<string, MockFile>([
      ['/dir/a.md', { bytes: '# a\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await useAppStore.getState().openPaths(['/dir/a.md']);
    const id = useAppStore.getState().docs[0]?.id ?? '';
    useAppStore.getState().applyEdit(id, '# a dirty\n');
    // A repeat OS open request races the already-open dirty document.
    await Promise.all([
      useAppStore.getState().openPaths(['/dir/a.md']),
      useAppStore.getState().openPaths(['/dir/a.md']),
    ]);
    const st = useAppStore.getState();
    expect(st.docs).toHaveLength(1);
    expect(st.docs[0]?.canonicalText).toBe('# a dirty\n'); // edits preserved
    expect(st.docs[0]?.id).toBe(id);
    expect(st.docs[0] && isDirty(st.docs[0])).toBe(true);
  });

  it('concurrent image opens register the asset exactly once (G02)', async () => {
    const backend = makeBackend(new Map());
    backend.open_document = ({ path }) => {
      if (path !== '/dir/pic.png') {
        throw { code: 'NOT_FOUND', message: path, recoverable: false } satisfies FileError;
      }
      return Promise.resolve({
        identity: { ...ident('/dir/pic.png', 'png'), kind: 'image' as const },
        kind: 'image' as const,
        eol: null,
        hasBom: null,
        mixedEol: null,
        text: null,
        paged: false,
      });
    };
    const binds: string[] = [];
    backend.bind_document_root = ({ documentId }) => {
      binds.push(documentId);
      return Promise.resolve();
    };
    let registrations = 0;
    backend.register_asset = () => {
      registrations++;
      return Promise.resolve({ assetId: 'a1', mime: 'image/png', sizeBytes: 1 });
    };
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, toasts: [] });
    await Promise.all([
      useAppStore.getState().openPaths(['/dir/pic.png']),
      useAppStore.getState().openPaths(['/dir/pic.png']),
    ]);
    const st = useAppStore.getState();
    expect(st.docs).toHaveLength(1);
    expect(registrations).toBe(1);
    await vi.waitFor(() => expect(binds).toHaveLength(1));
  });
});

describe('prefs', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('updatePrefs persists theme; syncPrefsFromStorage adopts another window write', () => {
    useAppStore.setState({
      prefs: {
        theme: 'light',
        maxReadingWidth: 800,
        fontFamily: '',
        fontSize: 16,
        vimMode: false,
        autoSave: false,
        autoSaveDelay: 1500,
        showHiddenFiles: false,
        showSelectionToolbar: false,
        showBlockEditButtons: false,
        showLineNumbers: true,
        recentFilesEnabled: true,
        autoUpdate: false,
      },
    });
    useAppStore.getState().updatePrefs({ theme: 'dark', vimMode: true });
    expect(useAppStore.getState().prefs.theme).toBe('dark');
    expect(localStorage.getItem('mivark.prefs')).toContain('"theme":"dark"');

    expect(localStorage.getItem('mivark.prefs')).toContain('"vimMode":true');

    // Another window of the same origin writes prefs straight to localStorage;
    // the storage-event handler routes that through syncPrefsFromStorage.
    localStorage.setItem(
      'mivark.prefs',
      JSON.stringify({
        theme: 'light',
        maxReadingWidth: 800,
        fontFamily: '',
        fontSize: 16,
        autoSave: false,
        autoSaveDelay: 1500,
        showLineNumbers: true,
        recentFilesEnabled: true,
      }),
    );
    useAppStore.getState().syncPrefsFromStorage();
    expect(useAppStore.getState().prefs).toMatchObject({
      theme: 'light',
      vimMode: false,
      showHiddenFiles: true,
      showSelectionToolbar: true,
      showBlockEditButtons: true,
      autoUpdate: true,
    });
    useAppStore
      .getState()
      .updatePrefs({ showSelectionToolbar: false, showBlockEditButtons: false });
    useAppStore.getState().syncPrefsFromStorage();
    expect(useAppStore.getState().prefs).toMatchObject({
      showSelectionToolbar: false,
      showBlockEditButtons: false,
    });
  });

  it('restores the selected system font on Windows', () => {
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    try {
      useAppStore.getState().updatePrefs({ fontFamily: 'Segoe UI' });
      useAppStore.setState((state) => ({ prefs: { ...state.prefs, fontFamily: '' } }));
      useAppStore.getState().syncPrefsFromStorage();
      expect(useAppStore.getState().prefs.fontFamily).toBe('Segoe UI');
    } finally {
      userAgent.mockRestore();
    }
  });
});

describe('manual B04 watcher echoes', () => {
  it('does not flag unchanged disk content as an external change', async () => {
    const files = new Map([
      ['/dir/echo.md', { bytes: '# original', eol: 'lf' as const, hasBom: false }],
    ]);
    setIpcBackend(makeBackend(files));
    useAppStore.setState({ docs: [], activeId: null, modal: null });
    await useAppStore.getState().openPaths(['/dir/echo.md']);
    const id = useAppStore.getState().activeId!;
    useAppStore.getState().applyEdit(id, '# edited');
    await useAppStore.getState().save(id);
    await useAppStore.getState().markExternalChange('/dir/echo.md');
    expect(useAppStore.getState().docs[0]?.externalChanged).toBeNull();
  });
});

describe('remembered project sessions', () => {
  it('restores the last project with its pinned tab across restarts', async () => {
    localStorage.clear();
    const state = () => useAppStore.getState();
    const root = '/project-a';
    const pinnedPath = `${root}/pinned.md`;
    const missingPath = `${root}/missing.md`;
    const files = new Map([
      [pinnedPath, { bytes: '# Saved', eol: 'lf' as const, hasBom: false }],
      [missingPath, { bytes: '# Old', eol: 'lf' as const, hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.path_is_directory = ({ path }) => Promise.resolve(path === root);
    backend.authorize_paths = vi.fn(({ paths }) => Promise.resolve(paths));
    setIpcBackend(backend);
    useAppStore.setState({ docs: [], activeId: null, modal: null, workspaceDir: null });

    await state().switchFolder(root);
    await state().openPaths([pinnedPath, missingPath]);
    const pinnedId = state().docs[0]!.id;
    state().togglePinned(pinnedId);
    await state().requestWindowClose();
    useAppStore.setState({ docs: [], activeId: null, workspaceDir: null });
    expect(state().docs).toHaveLength(0);

    files.delete(missingPath);
    await state().restoreLastSession(() => true);
    expect(state().workspaceDir).toBe(root);
    expect(state().docs).toMatchObject([
      { file: { path: pinnedPath }, pinned: true, canonicalText: '# Saved' },
    ]);
    expect(state().activeId).toBe(state().docs[0]?.id);
    expect(backend.authorize_paths).toHaveBeenCalledWith({ paths: [pinnedPath] });

    await state().switchFolder('/project-b');
    expect(state().docs).toHaveLength(0);
    await state().switchFolder(root);
    expect(state().docs).toMatchObject([{ file: { path: pinnedPath }, pinned: true }]);

    state().closeDoc(state().activeId!);
    await state().switchFolder('/project-b');
    await state().switchFolder(root);
    expect(state().docs).toHaveLength(0);
  });
});

describe('manual workspace and watcher safety', () => {
  beforeEach(() => {
    useAppStore.setState({ docs: [], activeId: null, modal: null, workspaceDir: null });
  });
  it('drops an old folder read that completes after switching folders', async () => {
    const files = new Map([['/dir/a.md', { bytes: '# old', eol: 'lf' as const, hasBom: false }]]);
    const backend = makeBackend(files);
    const original = backend.open_document;
    let release!: (value: OpenResult) => void;
    const result = await original({ path: '/dir/a.md' });
    backend.open_document = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    setIpcBackend(backend);
    const pending = useAppStore.getState().openPaths(['/dir/a.md']);
    await useAppStore.getState().switchFolder('/new');
    release(result);
    await pending;
    expect(useAppStore.getState().docs).toHaveLength(0);
    expect(useAppStore.getState().workspaceDir).toBe('/new');
  });
  const state = useAppStore.getState;
  const openDrop = (...items: OpenBatch['items']) =>
    state().openNativeBatches([{ source: 'drop', items }]);
  const waitForDropChoice = () =>
    vi.waitFor(() => expect(state().modal?.kind).toBe('open-folder-window'));

  it('opens a dropped folder directly in an empty window', async () => {
    const backend = makeBackend(new Map());
    backend.path_is_directory = () => Promise.resolve(true);
    setIpcBackend(backend);
    await openDrop({ kind: 'folder', path: '/first' });
    expect(state().workspaceDir).toBe('/first');
  });

  it.each([
    { position: 0, choice: 'cancel', workspace: '/old' },
    { position: 1, choice: 'currentWindow', workspace: '/new' },
    { position: 2, choice: 'newWindow', workspace: '/old' },
  ] as const)(
    'opens every file with a folder at index $position and choice $choice',
    async ({ position, choice, workspace }) => {
      const first = '/a.md';
      const last = '/b.md';
      const backend = makeBackend(
        new Map(
          [first, last].map((path) => [path, { bytes: '# content', eol: 'lf', hasBom: false }]),
        ),
      );
      backend.path_is_directory = async () => true;
      const newWindow = vi.spyOn(backend, 'open_folder_window');
      const authorize = vi.spyOn(backend, 'authorize_paths');
      setIpcBackend(backend);
      useAppStore.setState({ workspaceDir: '/old', toasts: [] });
      const items: OpenBatch['items'] = [
        { kind: 'file', path: first },
        { kind: 'file', path: last },
      ];
      items.splice(position, 0, { kind: 'folder', path: '/new' });
      items.splice(1, 0, {
        kind: 'error',
        path: '/missing.md',
        error: { code: 'NOT_FOUND', message: '', recoverable: false },
      });

      const opening = openDrop(...items);
      await waitForDropChoice();
      expect(state().docs).toHaveLength(0);
      await state().resolveModal(choice);
      await opening;

      expect(state().docs.map((doc) => doc.file?.path)).toEqual([first, last]);
      expect(state().workspaceDir).toBe(workspace);
      expect(state().toasts.map((toast) => toast.text)).toEqual([
        '打开「/missing.md」失败：文件不存在或已被移动。',
      ]);
      expect(authorize).not.toHaveBeenCalled();
      if (choice === 'newWindow') expect(newWindow).toHaveBeenCalledWith({ path: '/new' });
      else expect(newWindow).not.toHaveBeenCalled();
    },
  );

  it('current-window drop preserves unsaved edits and keeps the batch paused for the folder guard', async () => {
    const file = '/tail.md';
    const backend = makeBackend(new Map([[file, { bytes: '# tail', eol: 'lf', hasBom: false }]]));
    backend.path_is_directory = async () => true;
    setIpcBackend(backend);
    useAppStore.setState({ workspaceDir: '/old' });
    const id = state().openTextDoc('draft.md', '# original');
    state().applyEdit(id, '# draft');
    const pending = openDrop({ kind: 'folder', path: '/new' }, { kind: 'file', path: file });
    await waitForDropChoice();
    await state().resolveModal('currentWindow');
    expect(state().modal?.kind).toBe('confirm-folder');
    expect(state().workspaceDir).toBe('/old');
    expect(state().docs).toHaveLength(1);
    await state().resolveModal('cancel');
    await pending;
    expect(state().docs[0]?.canonicalText).toBe('# draft');
    expect(state().docs[1]?.file?.path).toBe(file);

    const switching = openDrop({ kind: 'folder', path: '/new' }, { kind: 'file', path: file });
    await waitForDropChoice();
    await state().resolveModal('currentWindow');
    await state().resolveModal('discard');
    await switching;
    expect(state().workspaceDir).toBe('/new');
    expect(state().docs.map((doc) => doc.file?.path)).toEqual([file]);
  });

  it('resumes the batch after resolving a deleted source during a workspace switch', async () => {
    const original = '/old/draft.md';
    const tail = '/tail.md';
    const files = new Map(
      [original, tail].map((path) => [
        path,
        { bytes: '# original', eol: 'lf' as const, hasBom: false },
      ]),
    );
    const backend = makeBackend(files);
    backend.path_is_directory = async () => true;
    setIpcBackend(backend);
    useAppStore.setState({ workspaceDir: '/old' });
    await state().openPaths([original]);
    const id = state().activeId!;
    state().applyEdit(id, '# draft');
    files.delete(original);
    await state().markExternalChange(original);

    const pending = openDrop({ kind: 'folder', path: '/new' }, { kind: 'file', path: tail });
    await waitForDropChoice();
    await state().resolveModal('currentWindow');
    await state().resolveModal('save');
    expect(state().modal).toMatchObject({ kind: 'conflict', returnTo: { kind: 'confirm-folder' } });
    expect(state().docs.map((doc) => doc.file?.path)).toEqual([original]);
    await state().resolveDiskChange('discard', state().docs[0]!.externalChanged!);
    await pending;

    expect(state().workspaceDir).toBe('/new');
    expect(state().docs.map((doc) => doc.file?.path)).toEqual([tail]);
  });

  it('localizes a dropped folder error and continues the batch', async () => {
    const file = '/tail.md';
    const backend = makeBackend(new Map([[file, { bytes: '# tail', eol: 'lf', hasBom: false }]]));
    backend.path_is_directory = async () => true;
    backend.open_folder_window = async () => {
      throw { code: 'NOT_FOUND', message: '', recoverable: false } satisfies FileError;
    };
    setIpcBackend(backend);
    useAppStore.setState({ workspaceDir: '/old', toasts: [] });
    const locale = getLocale();
    setLocale('en');
    try {
      const pending = openDrop({ kind: 'folder', path: '/removed' }, { kind: 'file', path: file });
      await waitForDropChoice();
      await state().resolveModal('newWindow');
      await pending;
      expect(state().docs[0]?.file?.path).toBe(file);
      expect(state().toasts[0]?.text).toBe(
        'Could not open “/removed”: The file does not exist or was moved.',
      );
      expect(state().modal).toBeNull();
    } finally {
      setLocale(locale);
    }
  });
  it('waits for conflict resolution before switching the workspace', async () => {
    const files = new Map([
      ['/dir/a.md', { bytes: '# original', eol: 'lf' as const, hasBom: false }],
    ]);
    setIpcBackend(makeBackend(files));
    await useAppStore.getState().openPaths(['/dir/a.md']);
    useAppStore.setState({ workspaceDir: '/dir' });
    const id = useAppStore.getState().activeId!;
    useAppStore.getState().applyEdit(id, '# draft');
    files.get('/dir/a.md')!.bytes = '# external';
    await useAppStore.getState().switchFolder('/next');
    await useAppStore.getState().resolveModal('save');
    const st = () => useAppStore.getState();
    expect(st().workspaceDir).toBe('/dir');
    expect(st().modal).toMatchObject({ kind: 'conflict', returnTo: { kind: 'confirm-folder' } });
    expect(st().docs[0]?.canonicalText).toBe('# draft');

    await st().resolveDiskChange('discard', st().docs[0]!.externalChanged!);
    expect(st().workspaceDir).toBe('/next');
    expect(st().docs).toHaveLength(0);
    expect(files.get('/dir/a.md')?.bytes).toBe('# external');
  });
  it('ignores an obsolete stat response that predates a completed save', async () => {
    const files = new Map([
      ['/dir/a.md', { bytes: '# original', eol: 'lf' as const, hasBom: false }],
    ]);
    const backend = makeBackend(files);
    let release!: (value: FileIdentity) => void;
    backend.stat_document = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    setIpcBackend(backend);
    await useAppStore.getState().openPaths(['/dir/a.md']);
    const id = useAppStore.getState().activeId!;
    const check = useAppStore.getState().markExternalChange('/dir/a.md');
    await vi.waitFor(() => expect(release).toBeDefined());
    useAppStore.getState().applyEdit(id, '# saved');
    await useAppStore.getState().save(id);
    release(ident('/dir/a.md', '# original'));
    await check;
    expect(useAppStore.getState().docs[0]?.externalChanged).toBeNull();
  });
});

describe('2026-11-06 review regressions', () => {
  it('R02 evaluates rich mode limits using the flushed text', async () => {
    await setupDoc();
    const id = useAppStore.getState().docs[0]!.id;
    useAppStore.getState().setMode(id, 'source');
    const pending = 'x'.repeat(1024 * 1024 + 1);
    const off = registerFlush(id, () => pending);
    try {
      expect(useAppStore.getState().setMode(id, 'wysiwyg').ok).toBe(false);
      expect(useAppStore.getState().docs[0]!.canonicalText).toBe(pending);
      expect(useAppStore.getState().docs[0]!.mode).toBe('source');
    } finally {
      off();
    }
  });

  it('R03 ignores a stale stat failure after a newer successful check', async () => {
    const { files, path } = await setupDoc();
    const backend = makeBackend(files);
    let rejectOld!: (reason: unknown) => void;
    const old = new Promise<FileIdentity>((_, reject) => {
      rejectOld = reject;
    });
    backend.stat_document = vi
      .fn()
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce(ident(path, files.get(path)!.bytes));
    setIpcBackend(backend);
    const first = useAppStore.getState().markExternalChange(path);
    await Promise.resolve();
    await useAppStore.getState().markExternalChange(path);
    rejectOld(new Error('old request failed'));
    await first;
    expect(useAppStore.getState().docs[0]!.externalChanged).toBeNull();
  });

  it('R04 flushes the outgoing tab synchronously before activating another', async () => {
    await setupDoc();
    const outgoing = useAppStore.getState().docs[0]!.id;
    useAppStore.getState().openNewMarkdown();
    const incoming = useAppStore.getState().activeId!;
    useAppStore.getState().activate(outgoing);
    const off = registerFlush(outgoing, () => '# pending input');
    try {
      useAppStore.getState().activate(incoming);
      const previous = useAppStore.getState().docs.find((d) => d.id === outgoing)!;
      expect(previous.canonicalText).toBe('# pending input');
      expect(isDirty(previous)).toBe(true);
      expect(useAppStore.getState().activeId).toBe(incoming);
    } finally {
      off();
    }
  });
});

describe('dense Markdown source fallback', () => {
  it('opens over-budget documents in Reader and blocks rich editing', async () => {
    const original = '# heading\n\n'.repeat(4001);
    await setupDoc(original);
    const doc = useAppStore.getState().docs[0]!;
    expect(doc.mode).toBe('read');
    expect(doc.richEligibility.reasons.map((reason) => reason.key)).toContain(
      'richGuardComplexity',
    );
    expect(doc.canonicalText).toBe(original);
    expect(isDirty(doc)).toBe(false);
    expect(useAppStore.getState().setMode(doc.id, 'wysiwyg').ok).toBe(false);
  });
  it('preserves a real edit crossing the resource limit and permits re-entry after reducing it', async () => {
    await setupDoc('# small');
    const store = useAppStore.getState();
    const id = store.activeId!;
    const dense = '# heading\n\n'.repeat(4001);
    expect(store.setMode(id, 'wysiwyg').ok).toBe(true);
    store.applyEdit(id, dense);
    const doc = useAppStore.getState().docs[0]!;
    expect(doc.mode).toBe('source');
    expect(doc.canonicalText).toBe(dense);
    expect(isDirty(doc)).toBe(true);
    expect(doc.revision).toBe(1);
    store.applyEdit(id, '# reduced');
    expect(store.setMode(id, 'wysiwyg').ok).toBe(true);
    expect(useAppStore.getState().docs[0]?.canonicalText).toBe('# reduced');
  });
});

describe('extensionless and unknown-extension text files', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({ docs: [], activeId: null, workspaceDir: null, modal: null, toasts: [] });
  });

  it('opens, edits, saves, and renames extensionless text files without closing the tab', async () => {
    const source = '/workspace/notes';
    const renamed = '/workspace/notes_renamed';
    const files = new Map<string, MockFile>([
      [source, { bytes: 'initial note\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.open_document = ({ path }) => {
      const f = files.get(path);
      if (!f) {
        return Promise.reject({ code: 'NOT_FOUND', message: path, recoverable: false });
      }
      return Promise.resolve({
        identity: { ...ident(path, f.bytes), kind: 'text' },
        kind: 'text',
        eol: f.eol,
        hasBom: f.hasBom,
        mixedEol: false,
        text: f.bytes,
        paged: false,
      });
    };
    backend.workspace_file_action = async ({ action }) => {
      if (action.kind === 'rename' && action.path === source) {
        const entry = files.get(source)!;
        files.delete(source);
        files.set(renamed, entry);
        return renamed;
      }
      return null;
    };
    setIpcBackend(backend);

    const store = useAppStore.getState;
    await store().switchFolder('/workspace');
    await store().openPaths([source]);
    const doc = store().docs[0]!;
    expect(doc.kind).toBe('text');
    expect(doc.canonicalText).toBe('initial note\n');

    store().applyEdit(doc.id, 'edited note\n');
    await store().workspaceAction('/workspace', {
      kind: 'rename',
      path: source,
      name: 'notes_renamed',
    });
    expect(store().docs).toHaveLength(1);
    expect(store().docs[0]?.file?.path).toBe(renamed);
    expect(store().docs[0]?.canonicalText).toBe('edited note\n');
    expect(store().recentFiles.some((entry) => entry.path === renamed)).toBe(true);

    expect(await store().save(doc.id)).toBe(true);
    expect(files.get(renamed)?.bytes).toBe('edited note\n');
  });

  it('keeps newly created untitled file open when renamed to markdown, json, or plain text', async () => {
    const initial = '/workspace/untitle';
    const files = new Map<string, MockFile>([[initial, { bytes: '', eol: 'lf', hasBom: false }]]);
    const backend = makeBackend(files);
    backend.open_document = ({ path }) => {
      const f = files.get(path);
      if (!f) return Promise.reject({ code: 'NOT_FOUND', message: path, recoverable: false });
      const kind = fileKindForPath(path) ?? 'text';
      return Promise.resolve({
        identity: { ...ident(path, f.bytes), kind },
        kind,
        eol: f.eol,
        hasBom: f.hasBom,
        mixedEol: false,
        text: f.bytes,
        paged: false,
      });
    };
    backend.workspace_file_action = async ({ action }) => {
      if (action.kind === 'rename') {
        const entry = files.get(action.path)!;
        const next = `${action.path.slice(0, action.path.lastIndexOf('/'))}/${action.name}`;
        files.delete(action.path);
        files.set(next, entry);
        return next;
      }
      return null;
    };
    setIpcBackend(backend);

    const store = useAppStore.getState;
    await store().switchFolder('/workspace');
    await store().openPaths([initial]);
    expect(store().docs).toHaveLength(1);
    expect(store().docs[0]?.kind).toBe('text');

    await store().workspaceAction('/workspace', {
      kind: 'rename',
      path: initial,
      name: 'draft.md',
    });
    expect(store().docs).toHaveLength(1);
    expect(store().docs[0]?.kind).toBe('markdown');
    expect(store().docs[0]?.mode).toBe('wysiwyg');
    expect(store().docs[0]?.file?.displayName).toBe('draft.md');

    await store().workspaceAction('/workspace', {
      kind: 'rename',
      path: '/workspace/draft.md',
      name: 'config.json',
    });
    expect(store().docs).toHaveLength(1);
    expect(store().docs[0]?.kind).toBe('json');
    expect(store().docs[0]?.jsonMode).toBe('raw');
    expect(store().docs[0]?.file?.displayName).toBe('config.json');

    await store().workspaceAction('/workspace', {
      kind: 'rename',
      path: '/workspace/config.json',
      name: 'notes.txt',
    });
    expect(store().docs).toHaveLength(1);
    expect(store().docs[0]?.kind).toBe('text');
    expect(store().docs[0]?.file?.displayName).toBe('notes.txt');
  });

  it('syncs open clean documents on replaceInFolder and blocks replacing dirty open documents', async () => {
    const filePath = '/workspace/notes.md';
    const files = new Map<string, MockFile>([
      [filePath, { bytes: 'hello old world\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    backend.replace_folder_search = async () => {
      const updated = 'hello new world\n';
      files.set(filePath, { bytes: updated, eol: 'lf', hasBom: false });
      return {
        replacedCount: 1,
        fileCount: 1,
        files: [
          {
            path: filePath,
            identity: { ...ident(filePath, updated), kind: 'markdown' },
            text: updated,
            eol: 'lf',
            hasBom: false,
            mixedEol: false,
            replacements: 1,
          },
        ],
      };
    };
    setIpcBackend(backend);

    const store = useAppStore.getState;
    await store().switchFolder('/workspace');
    await store().openPaths([filePath]);
    const doc = store().docs[0]!;
    expect(doc.canonicalText).toBe('hello old world\n');

    const summary = await store().replaceInFolder({
      root: '/workspace',
      query: 'old',
      replacement: 'new',
      useRegex: false,
      include: '',
      exclude: '',
      candidatePaths: [filePath],
    });
    expect(summary.replacedCount).toBe(1);
    expect(store().docs[0]?.canonicalText).toBe('hello new world\n');
    expect(store().docs[0]?.externalChanged).toBeNull();
    expect(isDirty(store().docs[0]!)).toBe(false);

    store().applyEdit(doc.id, 'unsaved edit\n');
    await expect(
      store().replaceInFolder({
        root: '/workspace',
        query: 'new',
        replacement: 'latest',
        useRegex: false,
        include: '',
        exclude: '',
        candidatePaths: [filePath],
      }),
    ).rejects.toThrow();
    expect(store().docs[0]?.canonicalText).toBe('unsaved edit\n');
  });

  it('preserves edits typed while replaceInFolder IPC is in flight instead of clobbering them', async () => {
    const filePath = '/workspace/notes.md';
    const files = new Map<string, MockFile>([
      [filePath, { bytes: 'hello old world\n', eol: 'lf', hasBom: false }],
    ]);
    const backend = makeBackend(files);
    let pendingText = 'hello old world\n';
    backend.replace_folder_search = async () => {
      // Simulate user typing into the editor while the IPC replace is running.
      pendingText = 'typed during ipc\n';
      const updated = 'hello new world\n';
      files.set(filePath, { bytes: updated, eol: 'lf', hasBom: false });
      return {
        replacedCount: 1,
        fileCount: 1,
        files: [
          {
            path: filePath,
            identity: { ...ident(filePath, updated), kind: 'markdown' },
            text: updated,
            eol: 'lf',
            hasBom: false,
            mixedEol: false,
            replacements: 1,
          },
        ],
      };
    };
    setIpcBackend(backend);

    const store = useAppStore.getState;
    await store().switchFolder('/workspace');
    await store().openPaths([filePath]);
    const doc = store().docs[0]!;
    const unregister = registerFlush(doc.id, () => pendingText);
    try {
      await store().replaceInFolder({
        root: '/workspace',
        query: 'old',
        replacement: 'new',
        useRegex: false,
        include: '',
        exclude: '',
        candidatePaths: [filePath],
      });
      expect(store().docs[0]?.canonicalText).toBe('typed during ipc\n');
      expect(isDirty(store().docs[0]!)).toBe(true);
    } finally {
      unregister();
    }
  });
});
