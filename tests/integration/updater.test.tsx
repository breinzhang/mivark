import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE, type UpdateState } from '../../src/shared/types';
import { useAppStore } from '../../src/documents/store';
import { registerFlush } from '../../src/documents/editorRegistry';
import { UpdateSettings } from '../../src/app/UpdateSettings';

const config = {
  schema: 1,
  source: 'npmMirror',
  customRegistry: null,
  autoCheck: true,
  revision: 1,
} as const;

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
    initialize_update_config: async ({ legacyAutoCheck }) => ({
      ...config,
      autoCheck: legacyAutoCheck,
    }),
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
      updateConfig: null,
      updateConfigError: null,
      settingsOpen: false,
    });
    useAppStore.setState((state) => ({
      prefs: { ...state.prefs, autoUpdate: true, autoSave: false },
    }));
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
      candidateId: 1,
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

  it('waits for backend preparation and reports session errors before installation', async () => {
    const order: string[] = [];
    let failSessionSave = true;
    let installId = 0;
    let state = {
      ...INITIAL_UPDATE_STATE,
      status: 'ready',
      candidateId: 2,
      version: '0.1.11',
      revision: 1,
    } as UpdateState;
    let finish: ((error?: string) => void) | undefined;

    const broadcast = (patch: Partial<UpdateState>) => {
      state = { ...state, ...patch, revision: (state.revision ?? 0) + 1 };
      useAppStore.getState().setAppUpdate(state);
    };

    setIpcBackend(
      createUpdaterBackend({
        get_update_state: async () => state,
        check_for_update: async () => state,
        save_unsaved_session: async ({ snapshot }) => {
          order.push('save');
          expect(snapshot.tabs[0]?.text).toBe('# Unsaved update draft');
          if (failSessionSave) throw new Error('draft storage unavailable');
        },
        install_update: (candidate) => {
          expect(candidate).toEqual({ version: '0.1.11', candidateId: 2 });
          order.push('prepare');
          return new Promise<void>((resolve, reject) => {
            finish = (error) => {
              if (error) {
                broadcast({ status: 'ready', error, installationId: null });
                reject(error);
              } else {
                order.push('install');
                broadcast({ status: 'installing' });
                resolve();
              }
            };
            broadcast({ status: 'preparing', installationId: ++installId, error: null });
          });
        },
        confirm_update_window: async ({ installationId, error }) => {
          expect(installationId).toBe(installId);
          expect(document.querySelector('.app-shell')).toHaveAttribute('inert');
          order.push('confirm');
          finish?.(error);
        },
      }),
    );

    render(<App />);
    const button = await screen.findByTestId('update-install-button');
    act(() => {
      const store = useAppStore.getState();
      store.openNewMarkdown();
      store.applyEdit(useAppStore.getState().activeId!, '# Unsaved update draft');
    });

    const user = userEvent.setup();
    await user.click(button);
    await waitFor(() =>
      expect(screen.getByTestId('toasts')).toHaveTextContent('draft storage unavailable'),
    );
    expect(order).toEqual(['prepare', 'save', 'confirm']);
    expect(screen.getByTestId('update-install-button')).toBeEnabled();
    expect(document.querySelector('.app-shell')).not.toHaveAttribute('inert');

    order.length = 0;
    failSessionSave = false;
    await user.click(screen.getByTestId('update-install-button'));
    await waitFor(() => expect(order).toEqual(['prepare', 'save', 'confirm', 'install']));
    expect(screen.getByTestId('update-install-button')).toBeDisabled();
  });

  it('settles an in-flight save before persisting the newer editor input and acknowledging', async () => {
    const identity = {
      path: '/docs/notes.txt',
      kind: 'text',
      displayName: 'notes.txt',
      fileToken: 'old',
      sizeBytes: 4,
      modifiedAtMs: 0,
    } as const;
    let finishWrite!: () => void;
    const write = vi.fn(
      () =>
        new Promise<{ identity: typeof identity }>((resolve) => {
          finishWrite = () => resolve({ identity });
        }),
    );
    const persist = vi.fn<NonNullable<IpcBackend['save_unsaved_session']>>(async () => {});
    const forget = vi.fn(async () => {});
    const acknowledge = vi.fn(async () => {});
    setIpcBackend(
      createUpdaterBackend({
        open_document: async () => ({
          identity,
          kind: 'text',
          text: 'disk',
          eol: 'lf',
          hasBom: false,
          mixedEol: false,
          paged: false,
        }),
        save_text_document: write,
        save_unsaved_session: persist,
        forget_unsaved_tab: forget,
        confirm_update_window: acknowledge,
      }),
    );

    await act(async () => {
      await useAppStore.getState().openPaths([identity.path]);
    });
    const id = useAppStore.getState().activeId!;
    await act(async () => {
      useAppStore.getState().applyEdit(id, 'older revision');
      await useAppStore.getState().requestWindowClose();
    });
    expect(persist.mock.calls[0]?.[0].snapshot.tabs[0]?.text).toBe('older revision');
    persist.mockClear();

    let saving!: Promise<boolean>;
    act(() => {
      saving = useAppStore.getState().save(id);
    });
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    let input = 'newer editor input';
    const unregister = registerFlush(id, () => {
      const flushed = input;
      input = '';
      return flushed || null;
    });
    try {
      act(() => {
        useAppStore.getState().setAppUpdate({
          ...INITIAL_UPDATE_STATE,
          status: 'preparing',
          installationId: 17,
        });
      });
      const state = useAppStore.getState();
      const preparation = state.prepareUpdateWindow(17);
      await expect(state.save(id)).resolves.toBe(false);
      await expect(state.save(id, { automatic: true })).resolves.toBe(false);
      await expect(state.saveAs(id, '/docs/copy.txt')).resolves.toBe(false);
      expect(persist).not.toHaveBeenCalled();
      expect(acknowledge).not.toHaveBeenCalled();
      await act(async () => {
        finishWrite();
        await saving;
        await preparation;
      });
      await waitFor(() => expect(acknowledge).toHaveBeenCalledWith({ installationId: 17 }));
      expect(write).toHaveBeenCalledTimes(1);
      expect(forget).not.toHaveBeenCalled();
      expect(persist.mock.calls[0]?.[0].snapshot.tabs[0]?.text).toBe('newer editor input');
      expect(persist.mock.invocationCallOrder[0]!).toBeLessThan(
        acknowledge.mock.invocationCallOrder[0]!,
      );
    } finally {
      unregister();
    }
  });

  it('offers a retry after initialization failure and retains the legacy disabled setting', async () => {
    const initialize = vi
      .fn<NonNullable<IpcBackend['initialize_update_config']>>()
      .mockRejectedValueOnce(new Error('settings directory unavailable'))
      .mockImplementation(async ({ legacyAutoCheck }) => ({
        ...config,
        autoCheck: legacyAutoCheck,
      }));
    const check = vi.fn(async () => INITIAL_UPDATE_STATE);
    const save = vi.fn(async () => config);
    setIpcBackend(
      createUpdaterBackend({
        initialize_update_config: initialize,
        check_for_update: check,
        set_update_config: save,
      }),
    );
    useAppStore.setState((state) => ({
      prefs: { ...state.prefs, autoUpdate: false },
    }));
    render(<UpdateSettings />);
    await act(async () => {
      await useAppStore.getState().initializeUpdateConfig(true);
    });
    expect(await screen.findByText(/settings directory unavailable/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '立即检查更新' })).not.toBeInTheDocument();
    const store = useAppStore.getState();
    await expect(store.saveUpdateConfig(config)).rejects.toThrow();
    await store.checkForUpdate(true);
    expect(save).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }));
    const toggle = await screen.findByRole('switch', { name: '自动检查并下载更新' });
    expect(toggle).not.toBeChecked();
    expect(initialize.mock.calls).toEqual([
      [{ legacyAutoCheck: false }],
      [{ legacyAutoCheck: false }],
    ]);
    expect(check).not.toHaveBeenCalled();
  });

  it('shows a failed check alongside the retained ready candidate', () => {
    useAppStore.setState({
      updateConfig: config,
      appUpdate: {
        ...INITIAL_UPDATE_STATE,
        status: 'ready',
        candidateId: 5,
        version: '0.1.11',
        result: 'failed',
        error: 'npm: invalid signature',
      },
    });
    render(<UpdateSettings />);
    expect(screen.getByRole('status')).toHaveTextContent('检查更新失败：npm: invalid signature');
  });

  it('uses native configuration at startup and discards stale source and task snapshots', async () => {
    let respond!: (state: UpdateState) => void;
    const nativeConfig = {
      schema: 1,
      source: 'npmMirror',
      customRegistry: null,
      autoCheck: false,
      revision: 2,
    } as const;
    const initialize = vi.fn(async () => nativeConfig);
    const check = vi.fn(
      () =>
        new Promise<UpdateState>((resolve) => {
          respond = resolve;
        }),
    );
    setIpcBackend(
      createUpdaterBackend({
        initialize_update_config: initialize,
        check_for_update: check,
      }),
    );
    useAppStore.setState((state) => ({ prefs: { ...state.prefs, autoUpdate: false } }));
    render(<App />);
    await waitFor(() => expect(useAppStore.getState().updateConfig).toEqual(nativeConfig));
    expect(initialize).toHaveBeenCalledWith({ legacyAutoCheck: false });
    expect(check).not.toHaveBeenCalled();

    let pending!: Promise<void>;
    act(() => {
      pending = useAppStore.getState().checkForUpdate(true);
    });
    act(() => {
      const store = useAppStore.getState();
      store.setUpdateConfigSnapshot({
        ...nativeConfig,
        revision: 4,
        source: 'custom',
        customRegistry: 'https://mirror.example/npm/',
      });
      store.setUpdateConfigSnapshot({ ...nativeConfig, revision: 3, source: 'github' });
      store.setAppUpdate({ ...INITIAL_UPDATE_STATE, revision: 5, status: 'idle' });
    });
    await act(async () => {
      respond({ ...INITIAL_UPDATE_STATE, revision: 3, status: 'ready' });
      await pending;
    });
    expect(useAppStore.getState().updateConfig?.source).toBe('custom');
    expect(useAppStore.getState().appUpdate.status).toBe('idle');
    expect(screen.queryByTestId('update-install-button')).not.toBeInTheDocument();
  });
});
