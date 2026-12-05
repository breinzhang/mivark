import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { useAppStore } from '../../src/documents/store';
import { setLocale } from '../../src/shared/i18n/locale';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE } from '../../src/shared/types';

const mockWindowApi = vi.hoisted(() => ({
  minimize: vi.fn(() => Promise.resolve()),
  toggleMaximize: vi.fn(() => Promise.resolve()),
  close: vi.fn(() => Promise.resolve()),
  isMaximized: vi.fn(() => Promise.resolve(false)),
  isFullscreen: vi.fn(() => Promise.resolve(false)),
  setFullscreen: vi.fn(() => Promise.resolve()),
  onResized: vi.fn(() => Promise.resolve(() => undefined)),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => mockWindowApi,
}));

const TAURI_DRAG_REGION_ATTR = 'data-tauri-drag-region';
const CLICKABLE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'tab',
  'checkbox',
  'radio',
  'switch',
  'option',
]);

function isTauriDragRegion(composedPath: EventTarget[]): boolean {
  for (const el of composedPath) {
    if (!(el instanceof HTMLElement)) continue;
    const attr = el.getAttribute(TAURI_DRAG_REGION_ATTR);
    const clickable =
      CLICKABLE_TAGS.has(el.tagName) ||
      (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') ||
      (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') ||
      INTERACTIVE_ROLES.has(el.getAttribute('role') ?? '');
    if (clickable && attr === null) return false;
    if (attr === null) continue;
    if (attr === 'false') return false;
    if (attr === 'deep') return true;
    if (attr === '' || attr === 'true') return el === composedPath[0];
  }
  return false;
}

/**
 * Mirrors Tauri 2's injected `src/window/scripts/drag.js` so tests exercise
 * both Tauri's native drag-region listener and React's event handlers together.
 */
function installTauriDragRegionHarness(
  osName: 'macos' | 'windows',
  invoke: (cmd: string) => void,
): () => void {
  let initialX = 0;
  let initialY = 0;

  const onMouseDown = (e: MouseEvent) => {
    if (
      e.button === 0 &&
      (e.detail === 1 || e.detail === 2) &&
      isTauriDragRegion(e.composedPath())
    ) {
      if (osName === 'macos' && e.detail === 2) {
        initialX = e.clientX;
        initialY = e.clientY;
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      const cmd = e.detail === 2 ? 'internal_toggle_maximize' : 'start_dragging';
      invoke(`plugin:window|${cmd}`);
    }
  };

  const onMouseUp = (e: MouseEvent) => {
    if (
      e.button === 0 &&
      e.detail === 2 &&
      e.clientX === initialX &&
      e.clientY === initialY &&
      isTauriDragRegion(e.composedPath())
    ) {
      invoke('plugin:window|internal_toggle_maximize');
    }
  };

  document.addEventListener('mousedown', onMouseDown);
  if (osName === 'macos') {
    document.addEventListener('mouseup', onMouseUp);
  }
  return () => {
    document.removeEventListener('mousedown', onMouseDown);
    if (osName === 'macos') {
      document.removeEventListener('mouseup', onMouseUp);
    }
  };
}

function dispatchDoubleClickSequence(target: Element): void {
  const init = {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: 1,
    clientX: 120,
    clientY: 18,
  };
  fireEvent(target, new MouseEvent('mousedown', { ...init, detail: 1 }));
  fireEvent(target, new MouseEvent('mouseup', { ...init, buttons: 0, detail: 1 }));
  fireEvent(target, new MouseEvent('click', { ...init, buttons: 0, detail: 1 }));
  fireEvent(target, new MouseEvent('mousedown', { ...init, detail: 2 }));
  fireEvent(target, new MouseEvent('mouseup', { ...init, buttons: 0, detail: 2 }));
  fireEvent(target, new MouseEvent('click', { ...init, buttons: 0, detail: 2 }));
  fireEvent(target, new MouseEvent('dblclick', { ...init, buttons: 0, detail: 2 }));
}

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
  vi.clearAllMocks();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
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
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  setLocale('zh-CN');
  delete document.documentElement.dataset.chromeOverride;
  delete document.documentElement.dataset.chrome;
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

  it('triggers exactly one maximize toggle on macOS titlebar double-click without bounce-back while preserving drag', async () => {
    const tauriInvoke = vi.fn();
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: tauriInvoke };
    document.documentElement.dataset.chromeOverride = 'macos';
    const uninstall = installTauriDragRegionHarness('macos', tauriInvoke);

    try {
      render(<App />);
      const titlebar = screen.getByTestId('titlebar');
      const trafficSpace = titlebar.querySelector('.titlebar-mac-traffic-space')!;
      const titleArea = titlebar.querySelector('.titlebar-title')!;
      const trailingSpace = titlebar.querySelector('.titlebar-mac-trailing')!;

      for (const region of [titlebar, trafficSpace, titleArea, trailingSpace]) {
        expect(region).toHaveAttribute('data-tauri-drag-region');
      }

      // Single press initiates native window dragging.
      fireEvent(
        titleArea,
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 1 }),
      );
      expect(tauriInvoke).toHaveBeenCalledWith('plugin:window|start_dragging');

      // Double-clicking any non-interactive macOS titlebar area fires only Tauri's single
      // internal_toggle_maximize and never a duplicate React toggleMaximize().
      for (const region of [titlebar, trafficSpace, titleArea, trailingSpace]) {
        tauriInvoke.mockClear();
        mockWindowApi.toggleMaximize.mockClear();

        dispatchDoubleClickSequence(region);
        await act(async () => {
          await Promise.resolve();
        });

        const internalToggles = tauriInvoke.mock.calls.filter(
          ([cmd]) => cmd === 'plugin:window|internal_toggle_maximize',
        );
        expect(internalToggles).toHaveLength(1);
        expect(mockWindowApi.toggleMaximize).not.toHaveBeenCalled();
      }
    } finally {
      uninstall();
    }
  });

  it('triggers exactly one maximize toggle on Windows titlebar drag regions and ignores interactive controls', async () => {
    const tauriInvoke = vi.fn();
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: tauriInvoke };
    document.documentElement.dataset.chromeOverride = 'windows';
    const uninstall = installTauriDragRegionHarness('windows', tauriInvoke);

    try {
      render(<App />);
      const titlebar = screen.getByTestId('titlebar');
      const dragSpacers = [...titlebar.querySelectorAll('.titlebar-drag')];
      const titleArea = titlebar.querySelector('.titlebar-title')!;
      expect(dragSpacers).toHaveLength(2);

      // Single press on drag spacers or title initiates native window dragging.
      for (const region of [...dragSpacers, titleArea]) {
        expect(region).toHaveAttribute('data-tauri-drag-region');
        tauriInvoke.mockClear();
        fireEvent(
          region,
          new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 1 }),
        );
        expect(tauriInvoke).toHaveBeenCalledWith('plugin:window|start_dragging');
      }

      // Double-clicking drag spacers or title toggles maximize strictly once (no bounce-back).
      for (const region of [...dragSpacers, titleArea]) {
        tauriInvoke.mockClear();
        mockWindowApi.toggleMaximize.mockClear();

        dispatchDoubleClickSequence(region);
        await act(async () => {
          await Promise.resolve();
        });

        const internalToggles = tauriInvoke.mock.calls.filter(
          ([cmd]) => cmd === 'plugin:window|internal_toggle_maximize',
        );
        expect(internalToggles).toHaveLength(1);
        expect(mockWindowApi.toggleMaximize).not.toHaveBeenCalled();
      }

      // Interactive controls (MenuBar triggers and minimize/close buttons) must not trigger
      // drag or titlebar maximize when double-clicked.
      const fileMenuTrigger = within(titlebar).getByRole('menuitem', { name: '文件' });
      const minimizeBtn = within(titlebar).getByRole('button', { name: '最小化' });
      const closeBtn = within(titlebar).getByRole('button', { name: '关闭窗口' });
      const maximizeBtn = within(titlebar).getByRole('button', { name: '最大化' });

      for (const control of [fileMenuTrigger, minimizeBtn, closeBtn]) {
        expect(control.closest('[data-tauri-drag-region]')).toBeNull();
        tauriInvoke.mockClear();
        mockWindowApi.toggleMaximize.mockClear();

        dispatchDoubleClickSequence(control);
        await act(async () => {
          await Promise.resolve();
        });

        expect(tauriInvoke).not.toHaveBeenCalled();
        expect(mockWindowApi.toggleMaximize).not.toHaveBeenCalled();
      }

      // Clicking the maximize/restore control button triggers toggleMaximize() once without
      // invoking Tauri's drag-region handler.
      expect(maximizeBtn.closest('[data-tauri-drag-region]')).toBeNull();
      tauriInvoke.mockClear();
      mockWindowApi.toggleMaximize.mockClear();
      fireEvent.click(maximizeBtn);
      await waitFor(() => expect(mockWindowApi.toggleMaximize).toHaveBeenCalledTimes(1));
      expect(tauriInvoke).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });
});
