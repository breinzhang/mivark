import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { TitleBar } from '../../src/app/TitleBar';
import { useAppStore } from '../../src/documents/store';
import { setLocale } from '../../src/shared/i18n/locale';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE } from '../../src/shared/types';

const windowApiMocks = vi.hoisted(() => ({
  startDragging: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  minimize: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  toggleMaximize: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  close: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    label: 'main',
    startDragging: windowApiMocks.startDragging,
    minimize: windowApiMocks.minimize,
    toggleMaximize: windowApiMocks.toggleMaximize,
    close: windowApiMocks.close,
    isMaximized: vi.fn(() => Promise.resolve(false)),
    isFullscreen: vi.fn(() => Promise.resolve(false)),
    setFullscreen: vi.fn(() => Promise.resolve()),
    setTitle: vi.fn(() => Promise.resolve()),
    setTheme: vi.fn(() => Promise.resolve()),
    onResized: vi.fn(() => Promise.resolve(() => undefined)),
  }),
}));

const winWithTauri = window as unknown as {
  __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
};

class FakeWorker {
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage(): void {}
  terminate(): void {}
}
vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);

function makeBackend(
  overrides: Partial<IpcBackend> = {},
  files: Record<string, { kind: 'markdown' | 'json'; text: string }> = {
    '/work/a/notes.md': { kind: 'markdown', text: '# A\n' },
    '/work/b/notes.md': { kind: 'markdown', text: '# B\n' },
  },
): IpcBackend {
  return {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve(['Arial']),
    path_is_directory: () => Promise.resolve(false),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve([]),
    pick_save_destination: () => Promise.resolve(null),
    open_document: ({ path }) => {
      const f = files[path];
      if (!f) return Promise.reject({ code: 'NOT_FOUND', message: path, recoverable: false });
      return Promise.resolve({
        identity: {
          path,
          displayName: path.split('/').pop() ?? path,
          kind: f.kind,
          fileToken: `tok-${path}`,
          sizeBytes: f.text.length,
          modifiedAtMs: 1,
        },
        kind: f.kind,
        eol: 'lf',
        hasBom: false,
        mixedEol: false,
        text: f.text,
        paged: false,
      });
    },
    read_file_page: () => Promise.reject(new Error('unused')),
    save_text_document: ({ path, kind, text }) =>
      Promise.resolve({
        identity: {
          path,
          displayName: path.split('/').pop() ?? path,
          kind,
          fileToken: `tok2-${path}`,
          sizeBytes: text.length,
          modifiedAtMs: 2,
        },
      }),
    save_text_document_as: () => Promise.reject(new Error('unused')),
    sync_document_watches: () => Promise.resolve([]),
    stat_document: ({ path }) =>
      Promise.resolve({
        path,
        displayName: path.split('/').pop() ?? path,
        kind: 'markdown',
        fileToken: `tok-${path}`,
        sizeBytes: 1,
        modifiedAtMs: 1,
      }),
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
    list_directory: ({ path }) => Promise.resolve({ path, entries: [], truncated: false }),
    workspace_file_action: () => Promise.resolve(null),
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
    ...overrides,
  };
}

let initialStoreState: ReturnType<typeof useAppStore.getState>;

beforeEach(() => {
  initialStoreState = useAppStore.getState();
  setLocale('zh-CN');
  delete document.documentElement.dataset.chromeOverride;
  delete document.documentElement.dataset.chrome;
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.open = true;
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.open = false;
    };
  }
  setIpcBackend(makeBackend());
});

afterEach(() => {
  cleanup();
  setLocale('zh-CN');
  delete document.documentElement.dataset.chromeOverride;
  delete document.documentElement.dataset.chrome;
  delete winWithTauri.__TAURI_INTERNALS__;
  windowApiMocks.startDragging.mockClear();
  windowApiMocks.minimize.mockClear();
  windowApiMocks.toggleMaximize.mockClear();
  windowApiMocks.close.mockClear();
  useAppStore.setState(initialStoreState);
});

describe('TitleBar and MenuBar integration', () => {
  it('omits custom titlebar when chrome mode is none', () => {
    render(<App />);
    expect(screen.queryByTestId('titlebar')).toBeNull();
    expect(document.documentElement.dataset.chrome).toBeUndefined();
  });

  it('renders macOS overlay titlebar without embedded menubar and tracks active document title', async () => {
    document.documentElement.dataset.chromeOverride = 'macos';
    render(<App />);

    const titlebar = screen.getByTestId('titlebar');
    expect(titlebar).toHaveClass('titlebar-mac');
    expect(document.documentElement.dataset.chrome).toBe('macos');
    expect(within(titlebar).queryByRole('menubar')).toBeNull();
    expect(within(titlebar).getByText('Mivark')).toBeInTheDocument();

    await act(async () => {
      await useAppStore.getState().openPaths(['/work/a/notes.md']);
    });
    expect(within(titlebar).getByText('notes.md — Mivark')).toBeInTheDocument();
  });

  it('renders Windows titlebar with 4 menus, window controls, and executes file/app actions', async () => {
    document.documentElement.dataset.chromeOverride = 'windows';
    const user = userEvent.setup();
    render(<App />);

    const titlebar = screen.getByTestId('titlebar');
    expect(titlebar).toHaveClass('titlebar-windows');
    expect(document.documentElement.dataset.chrome).toBe('windows');

    const menubar = within(titlebar).getByRole('menubar', { name: '应用菜单' });
    expect(within(menubar).getByRole('menuitem', { name: 'Mivark' })).toBeInTheDocument();
    expect(within(menubar).getByRole('menuitem', { name: '文件' })).toBeInTheDocument();
    expect(within(menubar).getByRole('menuitem', { name: '编辑' })).toBeInTheDocument();
    expect(within(menubar).getByRole('menuitem', { name: '显示' })).toBeInTheDocument();

    const controls = within(titlebar).getByRole('group', { name: '窗口控制' });
    expect(within(controls).getByRole('button', { name: '最小化' })).toBeInTheDocument();
    expect(within(controls).getByRole('button', { name: '最大化' })).toBeInTheDocument();
    expect(within(controls).getByRole('button', { name: '关闭窗口' })).toBeInTheDocument();

    // No open document yet: save actions are disabled, close-tab is enabled because welcome tab is open.
    await user.click(within(menubar).getByRole('menuitem', { name: '文件' }));
    expect(within(menubar).getByRole('menuitem', { name: '保存' })).toBeDisabled();
    expect(within(menubar).getByRole('menuitem', { name: '另存为…' })).toBeDisabled();
    expect(within(menubar).getByRole('menuitem', { name: '全部保存' })).toBeDisabled();
    expect(within(menubar).getByRole('menuitem', { name: '关闭文件夹' })).toBeDisabled();

    // New JSON updates title and enables save actions.
    await user.click(within(menubar).getByRole('menuitem', { name: '新建 JSON' }));
    await waitFor(() => {
      expect(within(titlebar).getByText('未命名.json')).toBeInTheDocument();
    });

    await user.click(within(menubar).getByRole('menuitem', { name: '文件' }));
    expect(within(menubar).getByRole('menuitem', { name: '保存' })).toBeEnabled();

    // Open Settings & About via Mivark menu.
    await user.click(within(menubar).getByRole('menuitem', { name: 'Mivark' }));
    await user.click(within(menubar).getByRole('menuitem', { name: '设置…' }));
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(screen.getByRole('dialog', { name: '设置' })).toBeInTheDocument();
    act(() => useAppStore.setState({ settingsOpen: false }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull());

    await user.click(within(menubar).getByRole('menuitem', { name: 'Mivark' }));
    await user.click(within(menubar).getByRole('menuitem', { name: '关于 Mivark' }));
    expect(useAppStore.getState().modal?.kind).toBe('about');
    expect(screen.getByRole('dialog', { name: '关于 Mivark' })).toBeInTheDocument();
  });

  it('populates recent files/folders/projects submenus with duplicate-name disambiguation and empty fallback', async () => {
    document.documentElement.dataset.chromeOverride = 'windows';
    const user = userEvent.setup();
    render(<App />);

    const titlebar = screen.getByTestId('titlebar');
    const menubar = within(titlebar).getByRole('menubar', { name: '应用菜单' });

    // Empty history state.
    await user.click(within(menubar).getByRole('menuitem', { name: '文件' }));
    await user.click(within(menubar).getByRole('menuitem', { name: '最近打开的文件' }));
    expect(within(menubar).getByRole('menuitem', { name: '无记录' })).toBeDisabled();
    await user.click(within(menubar).getByRole('menuitem', { name: '项目' }));
    expect(within(menubar).getByRole('menuitem', { name: '暂无项目' })).toBeDisabled();

    // Populate duplicate filenames and open one via submenu.
    act(() => {
      useAppStore.setState({
        recentFiles: [
          { path: '/work/a/notes.md', directory: false },
          { path: '/work/b/notes.md', directory: false },
          { path: '/work/docs', directory: true },
        ],
        projects: ['/work/proj-1'],
      });
    });

    await user.click(within(menubar).getByRole('menuitem', { name: '最近打开的文件' }));
    const dupA = within(menubar).getByRole('menuitem', { name: '/work/a/notes.md' });
    expect(within(menubar).getByRole('menuitem', { name: '/work/b/notes.md' })).toBeInTheDocument();
    await user.click(dupA);

    await waitFor(() => {
      expect(titlebar.querySelector('.titlebar-title-text')).toHaveTextContent('notes.md');
    });

    await user.click(within(menubar).getByRole('menuitem', { name: '文件' }));
    await user.click(within(menubar).getByRole('menuitem', { name: '项目' }));
    expect(within(menubar).getByRole('menuitem', { name: 'proj-1' })).toBeEnabled();
  });

  it('updates labels across locales and handles Ctrl+Alt+O / Ctrl+Shift+N / Ctrl+Alt+S shortcuts', async () => {
    document.documentElement.dataset.chromeOverride = 'windows';
    const pickFolder = vi.fn(() => Promise.resolve(null));
    setIpcBackend(makeBackend({ pick_folder: pickFolder }));
    render(<App />);

    const titlebar = screen.getByTestId('titlebar');
    expect(within(titlebar).getByRole('menuitem', { name: '文件' })).toBeInTheDocument();

    act(() => setLocale('en'));
    expect(within(titlebar).getByRole('menuitem', { name: 'File' })).toBeInTheDocument();
    expect(within(titlebar).getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
    expect(within(titlebar).getByRole('menuitem', { name: 'View' })).toBeInTheDocument();

    act(() => setLocale('ja'));
    expect(within(titlebar).getByRole('menuitem', { name: 'ファイル' })).toBeInTheDocument();
    expect(within(titlebar).getByRole('menuitem', { name: '編集' })).toBeInTheDocument();
    expect(within(titlebar).getByRole('menuitem', { name: '表示' })).toBeInTheDocument();

    const runMenuActionSpy = vi.spyOn(useAppStore.getState(), 'runMenuAction');
    fireEvent.keyDown(window, { key: 'o', ctrlKey: true, altKey: true });
    await waitFor(() => expect(runMenuActionSpy).toHaveBeenCalledWith('open-folder'));

    fireEvent.keyDown(window, { key: 'n', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(runMenuActionSpy).toHaveBeenCalledWith('new-window'));

    fireEvent.keyDown(window, { key: 's', ctrlKey: true, altKey: true });
    await waitFor(() => expect(runMenuActionSpy).toHaveBeenCalledWith('save-all'));
  });

  it('starts macOS window drag on single primary mousedown outside the traffic-light region without interfering with double-click', async () => {
    document.documentElement.dataset.chromeOverride = 'macos';
    winWithTauri.__TAURI_INTERNALS__ = { invoke: vi.fn(() => Promise.resolve()) };
    const startWindowDrag = vi.fn(() => Promise.resolve());
    setIpcBackend(makeBackend({ start_window_drag: startWindowDrag }));

    render(<TitleBar />);
    const titlebar = screen.getByTestId('titlebar');
    expect(titlebar).toHaveAttribute('data-tauri-drag-region', 'deep');

    const trafficSpace = titlebar.querySelector<HTMLElement>('.titlebar-mac-traffic-space')!;
    const titleArea = titlebar.querySelector<HTMLElement>('.titlebar-title')!;
    const titleText = titlebar.querySelector<HTMLElement>('.titlebar-title-text')!;
    const trailing = titlebar.querySelector<HTMLElement>('.titlebar-mac-trailing')!;
    expect(trafficSpace).toHaveAttribute('data-tauri-drag-region', 'false');

    const documentMouseDown = vi.fn();
    document.addEventListener('mousedown', documentMouseDown);
    try {
      // Single primary press on drag regions initiates dragging and prevents duplicate document drag listeners.
      fireEvent.mouseDown(titleArea, { button: 0, buttons: 1, detail: 1 });
      fireEvent.mouseDown(titleText, { button: 0, buttons: 1, detail: 1 });
      fireEvent.mouseDown(trailing, { button: 0, buttons: 1, detail: 1 });

      await waitFor(() => {
        const totalCalls =
          startWindowDrag.mock.calls.length + windowApiMocks.startDragging.mock.calls.length;
        expect(totalCalls).toBe(3);
      });
      expect(documentMouseDown).not.toHaveBeenCalled();

      // Traffic-light area, non-primary buttons, chorded presses, and double-click presses do not start drag.
      fireEvent.mouseDown(trafficSpace, { button: 0, buttons: 1, detail: 1 });
      fireEvent.mouseDown(titleArea, { button: 2, buttons: 2, detail: 1 });
      fireEvent.mouseDown(titleArea, { button: 1, buttons: 4, detail: 1 });
      fireEvent.mouseDown(titleArea, { button: 0, buttons: 3, detail: 1 });
      fireEvent.mouseDown(titleArea, { button: 0, buttons: 1, detail: 2 });

      expect(
        startWindowDrag.mock.calls.length + windowApiMocks.startDragging.mock.calls.length,
      ).toBe(3);
      // Double-click mousedown still bubbles untouched for double-click handling.
      expect(documentMouseDown).toHaveBeenCalled();
    } finally {
      document.removeEventListener('mousedown', documentMouseDown);
    }
  });

  it('starts Windows window drag on non-interactive titlebar areas while keeping MenuBar and window controls clickable', async () => {
    document.documentElement.dataset.chromeOverride = 'windows';
    winWithTauri.__TAURI_INTERNALS__ = { invoke: vi.fn(() => Promise.resolve()) };
    const startWindowDrag = vi.fn(() => Promise.resolve());
    setIpcBackend(makeBackend({ start_window_drag: startWindowDrag }));
    const user = userEvent.setup();

    render(<TitleBar />);
    const titlebar = screen.getByTestId('titlebar');
    expect(titlebar).toHaveAttribute('data-tauri-drag-region', 'deep');

    const menubar = within(titlebar).getByRole('menubar', { name: '应用菜单' });
    const controls = within(titlebar).getByRole('group', { name: '窗口控制' });
    expect(menubar).toHaveAttribute('data-tauri-drag-region', 'false');
    expect(controls).toHaveAttribute('data-tauri-drag-region', 'false');

    const dragSpacers = titlebar.querySelectorAll<HTMLElement>('.titlebar-drag');
    const titleLeft = titlebar.querySelector<HTMLElement>('.titlebar-left')!;
    const titleCenter = titlebar.querySelector<HTMLElement>('.titlebar-title')!;

    fireEvent.mouseDown(dragSpacers[0]!, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(dragSpacers[1]!, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(titleLeft, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(titleCenter, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(titlebar, { button: 0, buttons: 1, detail: 1 });

    await waitFor(() => {
      const totalCalls =
        startWindowDrag.mock.calls.length + windowApiMocks.startDragging.mock.calls.length;
      expect(totalCalls).toBe(5);
    });

    // Interactive controls never trigger dragging and remain clickable.
    const fileMenuButton = within(menubar).getByRole('menuitem', { name: '文件' });
    const minimizeBtn = within(controls).getByRole('button', { name: '最小化' });
    const maximizeBtn = within(controls).getByRole('button', { name: '最大化' });
    const closeBtn = within(controls).getByRole('button', { name: '关闭窗口' });

    fireEvent.mouseDown(fileMenuButton, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(minimizeBtn, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(maximizeBtn, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(closeBtn, { button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseDown(dragSpacers[0]!, { button: 2, buttons: 2, detail: 1 });
    fireEvent.mouseDown(dragSpacers[0]!, { button: 0, buttons: 1, detail: 2 });

    expect(startWindowDrag.mock.calls.length + windowApiMocks.startDragging.mock.calls.length).toBe(
      5,
    );

    await user.click(fileMenuButton);
    expect(within(menubar).getByRole('menuitem', { name: '新建 JSON' })).toBeInTheDocument();

    await user.click(minimizeBtn);
    expect(windowApiMocks.minimize).toHaveBeenCalledTimes(1);
    await user.click(maximizeBtn);
    expect(windowApiMocks.toggleMaximize).toHaveBeenCalledTimes(1);
    await user.click(closeBtn);
    expect(windowApiMocks.close).toHaveBeenCalledTimes(1);
  });
});
