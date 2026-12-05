import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE, type UpdateState } from '../../src/shared/types';
import { useAppStore } from '../../src/documents/store';

class FakeWorker {
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage(): void {}
  terminate(): void {}
}
vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);

function createUpdaterBackend(overrides?: Partial<IpcBackend>): IpcBackend {
  return {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve([]),
    path_is_directory: () => Promise.resolve(false),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve([]),
    pick_save_destination: () => Promise.resolve(null),
    open_document: () => Promise.reject(new Error('unused')),
    read_file_page: () => Promise.reject(new Error('unused')),
    save_text_document: () => Promise.reject(new Error('unused')),
    save_text_document_as: () => Promise.reject(new Error('unused')),
    sync_document_watches: () => Promise.resolve([]),
    stat_document: () => Promise.reject(new Error('unused')),
    resolve_relative_target: () => Promise.resolve(null),
    bind_document_root: () => Promise.resolve(),
    register_asset: () => Promise.resolve({ assetId: 'a1', mime: 'image/png', sizeBytes: 1 }),
    release_document_assets: () => Promise.resolve(),
    open_external_url: () => Promise.resolve(),
    open_external_file: () => Promise.resolve(),
    take_pending_open_paths: () => Promise.resolve([]),
    confirm_close: () => Promise.resolve(),
    save_unsaved_session: () => Promise.resolve(),
    load_unsaved_session: () => Promise.resolve(null),
    forget_unsaved_tab: () => Promise.resolve(),
    pick_folder: () => Promise.resolve(null),
    list_directory: () => Promise.resolve({ path: '/', entries: [], truncated: false }),
    workspace_file_action: () => Promise.resolve(null),
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
    ...overrides,
  };
}

describe('Auto updater status bar integration', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      docs: [],
      activeId: null,
      welcomeTabOpen: true,
      modal: null,
      toasts: [],
      workspaceDir: null,
      appUpdate: INITIAL_UPDATE_STATE,
    });
  });

  afterEach(() => {
    cleanup();
    setIpcBackend(null);
  });

  it('checks for updates on startup and stays hidden when idle or checking', async () => {
    const checkForUpdate = vi.fn(async () => INITIAL_UPDATE_STATE);
    setIpcBackend(createUpdaterBackend({ check_for_update: checkForUpdate }));
    render(<App />);

    await waitFor(() => expect(checkForUpdate).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('update-downloading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('update-install-button')).not.toBeInTheDocument();

    act(() => {
      useAppStore.getState().setAppUpdate({
        ...INITIAL_UPDATE_STATE,
        status: 'checking',
      });
    });
    expect(screen.queryByTestId('update-downloading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('update-install-button')).not.toBeInTheDocument();
  });

  it('shows indeterminate then determinate progress, then removes progress and renders update button on ready', async () => {
    setIpcBackend(createUpdaterBackend());
    render(<App />);

    act(() => {
      useAppStore.getState().setAppUpdate({
        status: 'downloading',
        version: '0.1.7',
        downloadedBytes: 512,
        totalBytes: null,
        percent: null,
        notes: null,
        error: null,
      });
    });

    const downloading = screen.getByTestId('update-downloading');
    expect(downloading).toHaveTextContent('正在下载 v0.1.7');
    const progress = screen.getByTestId('update-progress');
    expect(progress.tagName).toBe('PROGRESS');
    expect(progress).not.toHaveAttribute('value');
    expect(screen.queryByTestId('update-percent')).not.toBeInTheDocument();

    act(() => {
      useAppStore.getState().setAppUpdate({
        status: 'downloading',
        version: '0.1.7',
        downloadedBytes: 420,
        totalBytes: 1000,
        percent: 42,
        notes: null,
        error: null,
      });
    });

    expect(screen.getByTestId('update-progress')).toHaveAttribute('value', '42');
    expect(screen.getByTestId('update-progress')).toHaveAttribute('max', '100');
    expect(screen.getByTestId('update-percent')).toHaveTextContent('42%');

    const ready: UpdateState = {
      status: 'ready',
      version: '0.1.7',
      downloadedBytes: 1000,
      totalBytes: 1000,
      percent: 100,
      notes: 'Performance improvements',
      error: null,
    };
    act(() => {
      useAppStore.getState().setAppUpdate(ready);
    });

    expect(screen.queryByTestId('update-downloading')).not.toBeInTheDocument();
    expect(screen.queryByTestId('update-progress')).not.toBeInTheDocument();

    const button = screen.getByTestId('update-install-button');
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent('更新到 v0.1.7');
    expect(screen.getByTestId('update-status-announce')).toHaveTextContent(
      '新版本 v0.1.7 已下载完成，可点击状态栏更新按钮完成更新。',
    );
  });

  it('persists unsaved session before install_update and recovers on failure', async () => {
    const order: string[] = [];
    let failSessionSave = true;
    let failInstall = true;
    let resolveInstall!: () => void;

    setIpcBackend(
      createUpdaterBackend({
        save_unsaved_session: async () => {
          order.push('save_unsaved_session');
          if (failSessionSave) throw new Error('draft storage unavailable');
        },
        install_update: () => {
          order.push('install_update');
          if (failInstall) return Promise.reject(new Error('cancelled by user'));
          return new Promise<void>((resolve) => {
            resolveInstall = resolve;
          });
        },
      }),
    );

    render(<App />);
    act(() => {
      const store = useAppStore.getState();
      store.openNewMarkdown();
      const docId = useAppStore.getState().activeId!;
      store.applyEdit(docId, '# Unsaved update draft');
      store.setAppUpdate({
        status: 'ready',
        version: '0.1.7',
        downloadedBytes: 1000,
        totalBytes: 1000,
        percent: 100,
        notes: null,
        error: null,
      });
    });

    const user = userEvent.setup();
    await user.click(screen.getByTestId('update-install-button'));

    await waitFor(() =>
      expect(screen.getByTestId('toasts')).toHaveTextContent('更新失败：draft storage unavailable'),
    );
    expect(order).toEqual(['save_unsaved_session']);
    expect(screen.getByTestId('update-install-button')).toBeEnabled();

    order.length = 0;
    failSessionSave = false;
    await user.click(screen.getByTestId('update-install-button'));
    await waitFor(() => expect(order).toEqual(['save_unsaved_session', 'install_update']));
    await waitFor(() =>
      expect(screen.getByTestId('toasts')).toHaveTextContent('更新失败：cancelled by user'),
    );
    const recoveredButton = screen.getByTestId('update-install-button');
    expect(recoveredButton).toBeEnabled();
    expect(recoveredButton).toHaveTextContent('更新到 v0.1.7');

    failInstall = false;
    await user.click(recoveredButton);
    await waitFor(() => expect(screen.getByTestId('update-install-button')).toBeDisabled());
    expect(screen.getByTestId('update-install-button')).toHaveTextContent('正在更新…');
    await act(async () => {
      resolveInstall();
    });
  });
});
