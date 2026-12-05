import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/app/App';
import { getActivePaneIndex, useAppStore } from '../../src/documents/store';
import { setLocale } from '../../src/shared/i18n/locale';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE } from '../../src/shared/types';

class FakeWorker {
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage(): void {}
  terminate(): void {}
}
vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);

function makeBackend(
  files: Record<string, { kind: 'markdown' | 'json'; text: string }>,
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
  };
}

describe('Per-pane tab bars in split view', () => {
  beforeEach(() => {
    localStorage.clear();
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
    setIpcBackend(
      makeBackend({
        '/docs/alpha.md': { kind: 'markdown', text: '# Alpha\n\nFirst doc.\n' },
        '/docs/beta.md': { kind: 'markdown', text: '# Beta\n\nSecond doc.\n' },
        '/docs/gamma.md': { kind: 'markdown', text: '# Gamma\n\nThird doc.\n' },
        '/docs/data.json': { kind: 'json', text: '{"hello": 1}\n' },
      }),
    );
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

  afterEach(() => {
    cleanup();
    setLocale('zh-CN');
    delete document.documentElement.dataset.chromeOverride;
    delete document.documentElement.dataset.chrome;
  });

  it('renders an independent tab bar and toolbar per split pane with no redundant pane header', async () => {
    const user = userEvent.setup();
    render(<App />);
    await act(async () => {
      await useAppStore
        .getState()
        .openPaths(['/docs/alpha.md', '/docs/beta.md', '/docs/data.json']);
    });

    // Right-click data.json and choose Split Right.
    const dataTab = screen.getByRole('tab', { name: 'data.json' });
    fireEvent.contextMenu(dataTab);
    await user.click(screen.getByRole('menuitem', { name: '向右分屏' }));

    const leftPane = screen.getByRole('region', { name: '左侧窗格' });
    const rightPane = screen.getByRole('region', { name: '右侧窗格' });

    // No legacy .document-pane-header bar exists.
    expect(document.querySelector('.document-pane-header')).toBeNull();

    // Each pane has its own tablist and independent tabs.
    expect(within(leftPane).getByRole('tablist', { name: '左侧窗格' })).toBeInTheDocument();
    expect(within(rightPane).getByRole('tablist', { name: '右侧窗格' })).toBeInTheDocument();
    expect(within(leftPane).getByRole('tab', { name: 'alpha.md' })).toBeInTheDocument();
    expect(within(leftPane).getByRole('tab', { name: 'beta.md' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(leftPane).queryByRole('tab', { name: 'data.json' })).toBeNull();
    expect(within(rightPane).getByRole('tab', { name: 'data.json' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(rightPane).queryByRole('tab', { name: 'alpha.md' })).toBeNull();

    // Each pane renders its own toolbar matching its active document kind.
    expect(within(leftPane).getByTestId('mode-switch')).toBeInTheDocument();
    expect(within(rightPane).getByTestId('json-mode-switch')).toBeInTheDocument();

    // Right pane is initially active; StatusBar reflects JSON.
    expect(rightPane).toHaveAttribute('data-active-pane', 'true');
    expect(leftPane).toHaveAttribute('data-active-pane', 'false');
    expect(screen.getByTestId('status-bar')).toHaveTextContent('JSON');

    // Clicking alpha.md in the left pane focuses left pane and updates StatusBar / document title.
    await user.click(within(leftPane).getByRole('tab', { name: 'alpha.md' }));
    expect(leftPane).toHaveAttribute('data-active-pane', 'true');
    expect(rightPane).toHaveAttribute('data-active-pane', 'false');
    expect(within(leftPane).getByRole('tab', { name: 'alpha.md' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByTestId('status-bar')).toHaveTextContent('Markdown');
    expect(document.title).toBe('Mivark — alpha.md');
  });

  it('scopes tab context menu actions to the owning pane and moves tabs across panes', async () => {
    const user = userEvent.setup();
    render(<App />);
    await act(async () => {
      await useAppStore
        .getState()
        .openPaths(['/docs/alpha.md', '/docs/beta.md', '/docs/gamma.md', '/docs/data.json']);
    });
    const dataDoc = useAppStore.getState().docs.find((d) => d.file?.path === '/docs/data.json')!;
    act(() => useAppStore.getState().splitTab(dataDoc.id, 'right'));

    const leftPane = screen.getByRole('region', { name: '左侧窗格' });
    const rightPane = screen.getByRole('region', { name: '右侧窗格' });

    // Close Others on alpha.md inside left pane only closes beta.md and gamma.md, leaving right pane untouched.
    fireEvent.contextMenu(within(leftPane).getByRole('tab', { name: 'alpha.md' }));
    await user.click(screen.getByRole('menuitem', { name: '关闭其他' }));
    expect(within(leftPane).getByRole('tab', { name: 'alpha.md' })).toBeInTheDocument();
    expect(within(leftPane).queryByRole('tab', { name: 'beta.md' })).toBeNull();
    expect(within(leftPane).queryByRole('tab', { name: 'gamma.md' })).toBeNull();
    expect(within(rightPane).getByRole('tab', { name: 'data.json' })).toBeInTheDocument();

    // Double-clicking empty space in right pane's tab bar creates a new Markdown tab in right pane.
    fireEvent.doubleClick(within(rightPane).getByTestId('tab-bar'));
    expect(within(rightPane).getByRole('tab', { name: '未命名' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(leftPane).queryByRole('tab', { name: '未命名' })).toBeNull();

    // Move the new tab from right pane to left pane via context menu.
    fireEvent.contextMenu(within(rightPane).getByRole('tab', { name: '未命名' }));
    await user.click(screen.getByRole('menuitem', { name: '移至左侧窗格' }));
    expect(within(leftPane).getByRole('tab', { name: '未命名' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(within(rightPane).queryByRole('tab', { name: '未命名' })).toBeNull();
    expect(within(rightPane).getByRole('tab', { name: 'data.json' })).toBeInTheDocument();

    // Closing the last tab in right pane collapses split back to a single pane.
    await user.click(within(rightPane).getByRole('button', { name: '关闭 data.json' }));
    expect(screen.queryByRole('region', { name: '右侧窗格' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'alpha.md' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '未命名' })).toBeInTheDocument();
  });

  it('cycles only the active pane tabs with Ctrl+Tab and splits with Ctrl+\\', async () => {
    render(<App />);
    await act(async () => {
      await useAppStore.getState().openPaths(['/docs/alpha.md', '/docs/beta.md', '/docs/gamma.md']);
    });

    // Ctrl+\ splits active tab (gamma.md) to the right.
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true });
    await waitFor(() => expect(useAppStore.getState().split?.direction).toBe('right'));

    // Focus pane 0 (which has alpha.md and beta.md, with beta.md active).
    act(() => useAppStore.getState().focusPane(0));
    expect(useAppStore.getState().activeId).toBe(useAppStore.getState().docs[1]?.id);

    // Ctrl+Tab cycles within pane 0 (beta -> alpha) without jumping into pane 1.
    fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true });
    expect(getActivePaneIndex(useAppStore.getState())).toBe(0);
    expect(useAppStore.getState().activeId).toBe(useAppStore.getState().docs[0]?.id);
  });

  it('exposes split and pane commands in MenuBar View menu and renders per-pane banners', async () => {
    document.documentElement.dataset.chromeOverride = 'windows';
    const user = userEvent.setup();
    render(<App />);
    await act(async () => {
      await useAppStore.getState().openPaths(['/docs/alpha.md', '/docs/beta.md']);
    });

    const titlebar = screen.getByTestId('titlebar');
    const menubar = within(titlebar).getByRole('menubar', { name: '应用菜单' });
    await user.click(within(menubar).getByRole('menuitem', { name: '显示' }));
    expect(within(menubar).getByRole('menuitem', { name: '切换窗格' })).toBeDisabled();
    expect(within(menubar).getByRole('menuitem', { name: '关闭当前窗格' })).toBeDisabled();
    await user.click(within(menubar).getByRole('menuitem', { name: '向右分屏' }));

    const leftPane = screen.getByRole('region', { name: '左侧窗格' });
    const rightPane = screen.getByRole('region', { name: '右侧窗格' });
    const alpha = useAppStore.getState().docs.find((d) => d.file?.path === '/docs/alpha.md')!;
    const beta = useAppStore.getState().docs.find((d) => d.file?.path === '/docs/beta.md')!;

    // Set a guard banner on alpha (left pane) and external change on beta (right pane).
    act(() => {
      useAppStore.getState().setGuardBanner(alpha.id, 'richMixedEolDenied');
      useAppStore.setState((s) => ({
        docs: s.docs.map((d) =>
          d.id === beta.id ? { ...d, externalChanged: { kind: 'missing' } } : d,
        ),
      }));
    });

    expect(within(leftPane).getByTestId('guard-banner')).toBeInTheDocument();
    expect(within(rightPane).queryByTestId('guard-banner')).toBeNull();
    expect(within(rightPane).getByText(/已删除或移动/)).toBeInTheDocument();
    expect(within(leftPane).queryByText(/已删除或移动/)).toBeNull();

    // Use View -> Focus Other Pane and View -> Close Active Pane.
    await user.click(within(menubar).getByRole('menuitem', { name: '显示' }));
    await user.click(within(menubar).getByRole('menuitem', { name: '切换窗格' }));
    expect(leftPane).toHaveAttribute('data-active-pane', 'true');

    await user.click(within(menubar).getByRole('menuitem', { name: '显示' }));
    await user.click(within(menubar).getByRole('menuitem', { name: '关闭当前窗格' }));
    expect(useAppStore.getState().split).toBeNull();
    expect(useAppStore.getState().docs).toHaveLength(2);
  });

  it('supports dragging a tab across panes via pointer events', async () => {
    render(<App />);
    await act(async () => {
      await useAppStore.getState().openPaths(['/docs/alpha.md', '/docs/beta.md', '/docs/gamma.md']);
    });
    const gamma = useAppStore.getState().docs.find((d) => d.file?.path === '/docs/gamma.md')!;
    act(() => useAppStore.getState().splitTab(gamma.id, 'right'));

    const leftPane = screen.getByRole('region', { name: '左侧窗格' });
    const rightPane = screen.getByRole('region', { name: '右侧窗格' });
    const leftList = within(leftPane).getByRole('tablist');
    const rightList = within(rightPane).getByRole('tablist');
    const alphaTab = within(leftPane).getByRole('tab', { name: 'alpha.md' });
    const gammaTab = within(rightPane).getByRole('tab', { name: 'gamma.md' });

    const rect = (left: number, width: number): DOMRect =>
      ({
        left,
        right: left + width,
        top: 0,
        bottom: 42,
        width,
        height: 42,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    vi.spyOn(leftList, 'getBoundingClientRect').mockReturnValue(rect(0, 400));
    vi.spyOn(rightList, 'getBoundingClientRect').mockReturnValue(rect(410, 400));
    vi.spyOn(alphaTab.closest('[data-tab-id]')!, 'getBoundingClientRect').mockReturnValue(
      rect(10, 120),
    );
    vi.spyOn(gammaTab.closest('[data-tab-id]')!, 'getBoundingClientRect').mockReturnValue(
      rect(420, 120),
    );
    alphaTab.setPointerCapture = vi.fn();

    fireEvent.pointerDown(alphaTab, {
      isPrimary: true,
      button: 0,
      pointerId: 1,
      clientX: 40,
      clientY: 20,
    });
    fireEvent.pointerMove(leftList, {
      isPrimary: true,
      pointerId: 1,
      clientX: 440,
      clientY: 20,
    });
    expect(gammaTab.closest('[data-tab-id]')).toHaveAttribute('data-drop-edge', 'start');

    fireEvent.pointerUp(leftList, {
      isPrimary: true,
      pointerId: 1,
      clientX: 440,
      clientY: 20,
    });

    expect(within(leftPane).queryByRole('tab', { name: 'alpha.md' })).toBeNull();
    expect(within(leftPane).getByRole('tab', { name: 'beta.md' })).toBeInTheDocument();
    const rightTabs = within(rightPane)
      .getAllByRole('tab')
      .map((el) => el.getAttribute('aria-label'));
    expect(rightTabs).toEqual(['alpha.md', 'gamma.md']);
  });
});
