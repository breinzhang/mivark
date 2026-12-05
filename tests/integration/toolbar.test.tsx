import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE } from '../../src/shared/types';
import { useAppStore } from '../../src/documents/store';

// jsdom cannot host ProseMirror/CodeMirror: the mode switch still renders,
// which is enough to assert the icon-only buttons (goal 2026-11-04).

class FakeWorker {
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage(): void {}
  terminate(): void {}
}
vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);

const mdText = '# Hello\n\nA paragraph with **bold**.\n';

function markdownOnlyBackend(): IpcBackend {
  const open = () =>
    Promise.resolve({
      identity: {
        path: '/docs/readme.md',
        displayName: 'readme.md',
        kind: 'markdown' as const,
        fileToken: 'tok',
        sizeBytes: mdText.length,
        modifiedAtMs: 1,
      },
      kind: 'markdown' as const,
      text: mdText,
      eol: 'lf' as const,
      hasBom: false,
      mixedEol: false,
      paged: false,
    });
  return {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve(['Arial', 'Menlo']),
    path_is_directory: () => Promise.resolve(false),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve(['/docs/readme.md']),
    pick_save_destination: () => Promise.resolve(null),
    open_document: open,
    read_file_page: () => Promise.reject(new Error('unused')),
    save_text_document: () => Promise.reject(new Error('unused')),
    save_text_document_as: () => Promise.reject(new Error('unused')),
    sync_document_watches: () => Promise.resolve([]),
    stat_document: () => Promise.reject(new Error('unused')),
    resolve_relative_target: () => Promise.resolve(null),
    bind_document_root: () => Promise.resolve(),
    register_asset: () => Promise.resolve({ assetId: 'a', mime: 'image/png', sizeBytes: 1 }),
    release_document_assets: () => Promise.resolve(),
    open_external_url: () => Promise.resolve(),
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

beforeEach(() => {
  setIpcBackend(markdownOnlyBackend());
});

afterEach(() => {
  cleanup();
});

describe('mode switch icon buttons (goal 2026-11-04)', () => {
  it('renders icon-only buttons with title and aria-label tooltips', async () => {
    render(<App />);
    await useAppStore.getState().openPaths(['/docs/readme.md']);
    await waitFor(() => {
      expect(screen.getByTestId('mode-switch')).toBeInTheDocument();
    });

    const cases: Array<[string, string]> = [
      ['mode-wysiwyg', 'WYSIWYG 编辑'],
      ['mode-read', '阅读模式'],
      ['mode-source', '源码模式'],
    ];
    for (const [testid, label] of cases) {
      const btn = screen.getByTestId(testid);
      expect(btn).toHaveAttribute('title', label);
      expect(btn).toHaveAttribute('aria-label', label);
      expect(btn.querySelector('svg')).not.toBeNull();
      expect(btn.textContent).toBe('');
    }
  });

  it('icons still switch modes (read mode reachable)', async () => {
    const user = userEvent.setup();
    render(<App />);
    await useAppStore.getState().openPaths(['/docs/readme.md']);
    const read = await screen.findByTestId('mode-read');
    await user.click(read);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Hello' }, { timeout: 5000 }),
    ).toBeInTheDocument();
  });
});
