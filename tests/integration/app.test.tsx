import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { useAppStore } from '../../src/documents/store';
import {
  INITIAL_UPDATE_STATE,
  type JsonWorkerRequest,
  type JsonWorkerResponse,
} from '../../src/shared/types';

// jsdom has no Worker: bridge the real worker module handlers synchronously so
// VisualViewer↔workerLogic integration is exercised for real.
class FakeWorker {
  onmessage: ((e: { data: JsonWorkerResponse }) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  private handlers: ((req: JsonWorkerRequest) => JsonWorkerResponse) | null = null;
  constructor(url: URL | string) {
    if (String(url).includes('json.worker')) {
      void import('../../src/features/json/workerLogic').then(
        ({ getChildren, parseJsonDocument, formatJson, tryParseJson }) => {
          let current:
            Extract<ReturnType<typeof parseJsonDocument>, { ok: true }>['document'] | undefined;
          this.handlers = (req) => {
            switch (req.type) {
              case 'parse': {
                const r = parseJsonDocument(req.text);
                if (r.ok) {
                  current = r.document;
                  return { type: 'parsed', requestId: req.requestId, ok: true };
                }
                return {
                  type: 'parsed',
                  requestId: req.requestId,
                  ok: false,
                  diagnostic: r.diagnostic,
                };
              }
              case 'validate': {
                const result = tryParseJson(req.text);
                return {
                  type: 'validated',
                  requestId: req.requestId,
                  diagnostic: result.ok ? null : result.diagnostic,
                };
              }
              case 'children': {
                const page = getChildren(current!, req.branch, req.offset, req.limit);
                return { type: 'children', requestId: req.requestId, ...page };
              }
              case 'format':
                return { type: 'format', requestId: req.requestId, text: formatJson(req.text) };
              case 'dispose':
                current = undefined;
                return { type: 'error', requestId: req.requestId, message: 'disposed' };
            }
          };
        },
      );
    }
  }
  postMessage(req: JsonWorkerRequest): void {
    // Wait for the async module import, then answer synchronously.
    void import('../../src/features/json/workerLogic').then(() => {
      const handler = this.handlers;
      if (!handler) return;
      this.onmessage?.({ data: handler(req) });
    });
  }
  terminate(): void {}
}
vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);

const mdText = '# Hello\n\nA paragraph with **bold**.\n';
const jsonText = JSON.stringify({ items: [1, 2, 3], nested: { deep: true } }, null, 2);

function backendWith(
  files: Record<string, { kind: 'markdown' | 'json' | 'image'; text: string }>,
): IpcBackend {
  return {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve(['Arial', 'Menlo']),
    path_is_directory: () => Promise.resolve(false),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve(Object.keys(files)),
    pick_save_destination: ({ defaultName }) => Promise.resolve(`/tmp/${defaultName}`),
    open_document: ({ path }) => {
      const f = files[path];
      if (!f) throw { code: 'NOT_FOUND', message: path, recoverable: false };
      return Promise.resolve({
        identity: {
          path,
          displayName: path.split('/').pop() ?? path,
          kind: f.kind,
          fileToken: 'tok-' + path,
          sizeBytes: f.text.length,
          modifiedAtMs: 1,
        },
        kind: f.kind,
        eol: f.kind === 'markdown' ? 'lf' : null,
        hasBom: f.kind === 'markdown' ? false : null,
        mixedEol: f.kind === 'markdown' ? false : null,
        text: f.text,
        paged: false,
      });
    },
    read_file_page: () =>
      Promise.reject({ code: 'UNKNOWN', message: 'unused', recoverable: false }),
    save_text_document: ({ path, text }) => {
      files[path] = { kind: 'markdown', text };
      return Promise.resolve({
        identity: {
          path,
          displayName: path.split('/').pop() ?? path,
          kind: 'markdown',
          fileToken: 'tok2-' + path,
          sizeBytes: text.length,
          modifiedAtMs: 2,
        },
      });
    },
    save_text_document_as: ({ path, kind, text }) => {
      files[path] = { kind, text };
      return Promise.resolve({
        kind: 'saved',
        identity: {
          path,
          displayName: path.split('/').pop() ?? path,
          kind,
          fileToken: 'tok3-' + path,
          sizeBytes: text.length,
          modifiedAtMs: 2,
        },
      });
    },
    sync_document_watches: () => Promise.resolve([]),
    stat_document: ({ path }) =>
      Promise.resolve({
        path,
        displayName: path.split('/').pop() ?? path,
        kind: 'markdown',
        fileToken: 'tok-' + path,
        sizeBytes: 1,
        modifiedAtMs: 1,
      }),
    resolve_relative_target: ({ documentPath, reference }) => {
      const clean = (reference.split('#')[0] ?? '').split('?')[0] ?? '';
      if (!clean) return Promise.resolve(null);
      const stack = documentPath.split('/').slice(0, -1);
      for (const seg of clean.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') stack.pop();
        else stack.push(seg);
      }
      return Promise.resolve(stack.join('/'));
    },
    bind_document_root: () => Promise.resolve(),
    register_asset: () => Promise.resolve({ assetId: 'asset1', mime: 'image/png', sizeBytes: 8 }),
    release_document_assets: () => Promise.resolve(),
    open_external_url: ({ url }) => {
      (window as unknown as Record<string, unknown[]>).__openedUrls?.push(url);
      return Promise.resolve();
    },
    open_external_file: () => Promise.resolve(),
    take_pending_open_paths: () => Promise.resolve([]),
    confirm_close: () => Promise.resolve(),
    save_unsaved_session: () => Promise.resolve(),
    forget_unsaved_tab: () => Promise.resolve(),
    load_unsaved_session: () => Promise.resolve(null),
    pick_folder: () => Promise.resolve(null),
    list_directory: () => Promise.resolve({ path: '/', entries: [], truncated: false }),
    workspace_file_action: () => Promise.resolve(null),
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
  };
}

describe('App shell integration', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      docs: [],
      activeId: null,
      welcomeTabOpen: true,
      modal: null,
      toasts: [],
    });
  });
  afterEach(() => {
    cleanup();
  });

  it('shows empty state, then opens a markdown tab and renders reader', async () => {
    setIpcBackend(backendWith({ '/tmp/readme.md': { kind: 'markdown', text: mdText } }));
    render(<App />);
    expect(screen.getByTestId('empty-state')).toBeInTheDocument();
    await useAppStore.getState().openPaths(['/tmp/readme.md']);
    expect(await screen.findByTestId('tab')).toBeInTheDocument();
    // Switch to read mode and assert the react-markdown output.
    const user = userEvent.setup();
    await user.click(screen.getByTestId('mode-read'));
    expect(await screen.findByRole('heading', { level: 1 }, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText(/A paragraph with/)).toBeInTheDocument();
  });

  it('read mode never shows an editable area; switching modes keeps content', async () => {
    const user = userEvent.setup();
    setIpcBackend(backendWith({ '/tmp/readme.md': { kind: 'markdown', text: mdText } }));
    render(<App />);
    await useAppStore.getState().openPaths(['/tmp/readme.md']);
    const tab = await screen.findByTestId('tab');
    await user.click(tab);

    await user.click(screen.getByTestId('mode-read'));
    expect(await screen.findByRole('heading', { level: 1 }, { timeout: 5000 })).toBeInTheDocument();
    // dirty must NOT change from mode switching
    expect(screen.queryByTestId('rich-editor') ?? screen.queryByTestId('json-raw')).toBeNull();
    const state = useAppStore.getState();
    expect(state.docs[0]?.revision).toBe(0);
    expect(state.docs[0]?.savedRevision).toBe(0);
  });

  it('switches from JSON raw to visual mode without changing the document', async () => {
    const user = userEvent.setup();
    setIpcBackend(backendWith({ '/tmp/data.json': { kind: 'json', text: jsonText } }));
    render(<App />);
    await useAppStore.getState().openPaths(['/tmp/data.json']);
    expect(await screen.findByTestId('json-raw', {}, { timeout: 5000 })).toBeInTheDocument();
    await user.click(screen.getByTestId('json-mode-visual'));
    expect(await screen.findByText('对象 · 2 个字段')).toBeVisible();
    expect(useAppStore.getState().docs[0]?.jsonMode).toBe('visual');
    await user.click(screen.getByTestId('json-mode-raw'));
    expect(useAppStore.getState().docs[0]?.canonicalText).toBe(jsonText);
    expect(useAppStore.getState().docs[0]?.revision).toBe(0);
  });

  it('invalid json shows error and keeps raw view usable', async () => {
    const user = userEvent.setup();
    setIpcBackend(backendWith({ '/tmp/bad.json': { kind: 'json', text: '{"a": }' } }));
    render(<App />);
    await useAppStore.getState().openPaths(['/tmp/bad.json']);
    await user.click(await screen.findByTestId('json-mode-visual'));
    await waitFor(() => expect(screen.getByTestId('json-visual-error')).toBeInTheDocument(), {
      timeout: 3000,
    });
    // original text still available by switching back
    await user.click(screen.getByTestId('json-mode-raw'));
    expect(screen.getByTestId('json-raw')).toBeInTheDocument();
  });

  it('blocked links are not opened through IPC', async () => {
    const user = userEvent.setup();
    const win = window as unknown as Record<string, unknown[]>;
    win.__openedUrls = win.__openedUrls ?? [];
    const md = '[js](javascript:alert(1)) [ok](https://example.com)';
    setIpcBackend(backendWith({ '/tmp/links.md': { kind: 'markdown', text: md } }));
    render(<App />);
    await useAppStore.getState().openPaths(['/tmp/links.md']);
    const user0 = userEvent.setup();
    await user0.click(await screen.findByTestId('mode-read'));
    // react-markdown strips javascript: hrefs entirely (defense in depth on
    // top of SafeLink); only the https link remains a real link.
    await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(1));
    const safe = screen.getByRole('link');
    expect(safe.textContent).toContain('ok');
    // The blocked one renders without an href and with a visible marker.
    const blocked = screen.getByText(/js/).closest('a');
    expect(blocked?.getAttribute('href')).toBeNull();
    expect(blocked?.textContent).toContain('⛔');
    await user.click(blocked as HTMLElement);
    expect(win.__openedUrls).toHaveLength(0);
    await user.click(safe);
    expect(win.__openedUrls).toEqual(['https://example.com']);
  });

  it('save with ⌘S/Ctrl+S exactly once per keypress', async () => {
    const user = userEvent.setup();
    const files: Record<string, { kind: 'markdown' | 'json' | 'image'; text: string }> = {
      '/tmp/readme.md': { kind: 'markdown', text: mdText },
    };
    const backend = backendWith(files);
    let saveCalls = 0;
    backend.save_text_document = async ({ path, text }) => {
      saveCalls++;
      files[path] = { kind: 'markdown', text };
      return {
        identity: {
          path,
          displayName: 'readme.md',
          kind: 'markdown',
          fileToken: 't2',
          sizeBytes: 1,
          modifiedAtMs: 2,
        },
      };
    };
    setIpcBackend(backend);
    render(<App />);
    await useAppStore.getState().openPaths(['/tmp/readme.md']);
    await screen.findByTestId('tab');
    // Make the document dirty first: a clean doc short-circuits saving.
    useAppStore.getState().applyEdit(useAppStore.getState().docs[0]!.id, '# edited\n');
    await user.keyboard('{Control>}s{/Control}');
    await waitFor(() => expect(saveCalls).toBe(1));
    // A second Cmd+S on the now-clean document must be a no-op (no IPC):
    // double-fire from menu accelerators stays harmless by construction.
    await user.keyboard('{Meta>}s{/Meta}');
    await new Promise((r) => setTimeout(r, 200));
    expect(saveCalls).toBe(1);
  });

  it('applies and persists a theme selected from the status bar', async () => {
    const user = userEvent.setup();
    setIpcBackend(backendWith({}));
    render(<App />);
    const trigger = screen.getByRole('button', { name: '切换主题' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.documentElement.dataset.theme).toBe('light');

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const dracula = screen.getByRole('radio', { name: 'Dracula' });
    expect(dracula).toBeInTheDocument();
    await user.click(dracula);
    expect(document.documentElement.dataset.theme).toBe('dracula');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(localStorage.getItem('mivark.prefs')).toContain('"theme":"dracula"');

    await user.click(trigger);
    await user.click(screen.getByRole('radio', { name: 'Mivark 浅色' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('mivark.prefs')).toContain('"theme":"light"');
  });

  it('closes the start tab and reopens it via the menu action', async () => {
    const user = userEvent.setup();
    setIpcBackend(backendWith({}));
    render(<App />);
    await user.click(screen.getByRole('button', { name: '关闭起始页' }));
    expect(screen.queryByRole('tab', { name: '起始页' })).not.toBeInTheDocument();
    await act(() => useAppStore.getState().runMenuAction('open-welcome'));
    expect(screen.getByRole('tab', { name: '起始页' })).toHaveAttribute('aria-selected', 'true');
  });
});
