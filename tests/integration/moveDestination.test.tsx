import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MoveDestination } from '../../src/app/MoveDestination';
import { setLocale } from '../../src/shared/i18n/locale';
import { setIpcBackend, type IpcBackend } from '../../src/shared/ipc';
import type { DirEntry, DirListing } from '../../src/shared/types';

function dir(path: string, name: string): DirEntry {
  return { path, name, isDir: true, fileKind: null, sizeBytes: 0 };
}

function file(path: string, name: string): DirEntry {
  return { path, name, isDir: false, fileKind: 'markdown', sizeBytes: 10 };
}

function makeBackend(listDirectory: (path: string) => Promise<DirListing>): IpcBackend {
  const unused = () => Promise.reject({ code: 'UNKNOWN', message: 'unused', recoverable: false });
  return {
    list_system_fonts: () => Promise.resolve([]),
    sync_app_menu: () => Promise.resolve(),
    path_is_directory: () => Promise.resolve(false),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve([]),
    pick_save_destination: () => Promise.resolve(null),
    open_document: unused,
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    read_file_page: unused,
    save_text_document: unused,
    save_text_document_as: unused,
    stat_document: unused,
    sync_document_watches: () => Promise.resolve([]),
    resolve_relative_target: () => Promise.resolve(null),
    bind_document_root: () => Promise.resolve(),
    register_asset: unused,
    release_document_assets: () => Promise.resolve(),
    open_external_url: () => Promise.resolve(),
    open_external_file: () => Promise.resolve(),
    take_pending_open_paths: () => Promise.resolve([]),
    confirm_close: () => Promise.resolve(),
    save_unsaved_session: () => Promise.resolve(),
    forget_unsaved_tab: () => Promise.resolve(),
    load_unsaved_session: () => Promise.resolve(null),
    pick_folder: () => Promise.resolve(null),
    list_directory: ({ path }) => listDirectory(path),
    workspace_file_action: () => Promise.resolve(null),
    get_update_state: unused,
    check_for_update: unused,
    install_update: () => Promise.resolve(),
  };
}

function treeBackend(tree: Record<string, Omit<DirListing, 'path'>>) {
  const calls: string[] = [];
  const backend = makeBackend(async (path) => {
    calls.push(path);
    const listing = tree[path];
    if (!listing) throw { code: 'NOT_FOUND', message: path, recoverable: false };
    return { path, ...listing };
  });
  return { backend, calls };
}

beforeEach(() => {
  setLocale('zh-CN');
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
});

afterEach(() => {
  cleanup();
  setIpcBackend(null);
  setLocale('zh-CN');
});

describe('MoveDestination directory tree', () => {
  it('renders a hierarchical ARIA tree, excludes source folder, and disables current parent', async () => {
    const { backend } = treeBackend({
      '/proj': {
        entries: [
          dir('/proj/archive', 'archive'),
          dir('/proj/notes', 'notes'),
          file('/proj/readme.md', 'readme.md'),
        ],
        truncated: false,
      },
      '/proj/archive': {
        entries: [dir('/proj/archive/2026', '2026')],
        truncated: false,
      },
    });
    setIpcBackend(backend);

    const cancel = vi.fn();
    const move = vi.fn();
    render(<MoveDestination root="/proj" source="/proj/notes" cancel={cancel} move={move} />);

    const dialog = screen.getByRole('dialog', { name: '移动「notes」到' });
    const tree = within(dialog).getByRole('tree', { name: '项目文件夹' });
    const rootItem = within(tree).getByRole('treeitem', { name: 'proj' });

    expect(rootItem).toHaveAttribute('aria-level', '1');
    expect(rootItem).toHaveAttribute('aria-expanded', 'true');
    expect(rootItem).toHaveAttribute('aria-selected', 'true');
    expect(rootItem).toHaveTextContent('当前位置');

    const archiveItem = await within(tree).findByRole('treeitem', { name: 'archive' });
    expect(archiveItem).toHaveAttribute('aria-level', '2');
    expect(archiveItem).toHaveAttribute('aria-expanded', 'false');
    expect(within(tree).queryByRole('treeitem', { name: 'notes' })).toBeNull();
    expect(within(tree).queryByText('readme.md')).toBeNull();

    const confirm = within(dialog).getByRole('button', { name: '移动到此处' });
    expect(confirm).toBeDisabled();
    expect(within(dialog).getByText('已在此文件夹中')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(archiveItem);
    expect(archiveItem).toHaveAttribute('aria-selected', 'true');
    expect(confirm).toBeEnabled();
    expect(within(dialog).getByText('proj/archive')).toBeInTheDocument();

    await user.click(confirm);
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledWith('/proj/archive');
  });

  it('auto-expands ancestors of the current parent and confirms move to a nested folder', async () => {
    const { backend } = treeBackend({
      '/proj': {
        entries: [dir('/proj/archive', 'archive'), dir('/proj/docs', 'docs')],
        truncated: false,
      },
      '/proj/docs': {
        entries: [dir('/proj/docs/guides', 'guides')],
        truncated: false,
      },
      '/proj/archive': {
        entries: [dir('/proj/archive/2026', '2026')],
        truncated: false,
      },
      '/proj/archive/2026': {
        entries: [],
        truncated: false,
      },
    });
    setIpcBackend(backend);

    const move = vi.fn();
    render(
      <MoveDestination
        root="/proj"
        source="/proj/docs/guides/intro.md"
        cancel={vi.fn()}
        move={move}
      />,
    );

    const guidesItem = await screen.findByRole('treeitem', { name: 'guides' });
    expect(screen.getByRole('treeitem', { name: 'docs' })).toHaveAttribute('aria-expanded', 'true');
    expect(guidesItem).toHaveAttribute('aria-level', '3');
    expect(guidesItem).toHaveAttribute('aria-selected', 'true');
    expect(guidesItem).toHaveTextContent('当前位置');
    expect(screen.getByRole('button', { name: '移动到此处' })).toBeDisabled();

    const user = userEvent.setup();
    const archiveItem = screen.getByRole('treeitem', { name: 'archive' });
    await user.dblClick(archiveItem);
    const nestedItem = await screen.findByRole('treeitem', { name: '2026' });
    expect(nestedItem).toHaveAttribute('aria-level', '3');

    await user.click(nestedItem);
    expect(screen.getByText('proj/archive/2026')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '移动到此处' }));
    expect(move).toHaveBeenCalledWith('/proj/archive/2026');
  });

  it('lazily loads and caches subdirectories when expanding and collapsing via chevron', async () => {
    const { backend, calls } = treeBackend({
      '/proj': {
        entries: [dir('/proj/archive', 'archive'), dir('/proj/empty', 'empty')],
        truncated: false,
      },
      '/proj/archive': {
        entries: [dir('/proj/archive/q1', 'q1')],
        truncated: true,
      },
      '/proj/empty': {
        entries: [file('/proj/empty/only-file.md', 'only-file.md')],
        truncated: false,
      },
    });
    setIpcBackend(backend);

    render(
      <MoveDestination root="/proj" source="/proj/readme.md" cancel={vi.fn()} move={vi.fn()} />,
    );

    const archiveItem = await screen.findByRole('treeitem', { name: 'archive' });
    const archiveToggle = archiveItem.querySelector('[data-move-toggle="/proj/archive"]')!;
    const user = userEvent.setup();

    await user.click(archiveToggle);
    const q1 = await screen.findByRole('treeitem', { name: 'q1' });
    expect(q1).toBeVisible();
    expect(screen.getByText('仅显示前 2000 项。')).toBeInTheDocument();
    expect(calls.filter((p) => p === '/proj/archive')).toHaveLength(1);

    // Select nested child, then collapse archive: selection moves up safely to archive.
    await user.click(q1);
    expect(q1).toHaveAttribute('aria-selected', 'true');
    await user.click(archiveToggle);
    expect(screen.queryByRole('treeitem', { name: 'q1' })).toBeNull();
    expect(archiveItem).toHaveAttribute('aria-selected', 'true');

    // Re-expand archive: served from cache with no second IPC call.
    await user.click(archiveToggle);
    expect(screen.getByRole('treeitem', { name: 'q1' })).toBeVisible();
    expect(calls.filter((p) => p === '/proj/archive')).toHaveLength(1);

    // Empty subfolder notice when a folder has no valid subdirectories.
    const emptyItem = screen.getByRole('treeitem', { name: 'empty' });
    await user.click(emptyItem.querySelector('[data-move-toggle="/proj/empty"]')!);
    expect(await screen.findByText('无子文件夹')).toBeInTheDocument();
  });

  it('supports keyboard navigation across visible tree rows, expand/collapse, Enter, and cancel', async () => {
    const { backend } = treeBackend({
      '/proj': {
        entries: [dir('/proj/alpha', 'alpha'), dir('/proj/beta', 'beta')],
        truncated: false,
      },
      '/proj/alpha': {
        entries: [dir('/proj/alpha/child', 'child')],
        truncated: false,
      },
    });
    setIpcBackend(backend);

    const cancel = vi.fn();
    const move = vi.fn();
    render(<MoveDestination root="/proj" source="/proj/readme.md" cancel={cancel} move={move} />);

    const rootItem = screen.getByRole('treeitem', { name: 'proj' });
    const alphaItem = await screen.findByRole('treeitem', { name: 'alpha' });
    const betaItem = screen.getByRole('treeitem', { name: 'beta' });

    rootItem.focus();
    const user = userEvent.setup();

    // Enter on current parent does nothing.
    await user.keyboard('{Enter}');
    expect(move).not.toHaveBeenCalled();

    // ArrowDown moves to alpha.
    await user.keyboard('{ArrowDown}');
    expect(alphaItem).toHaveFocus();
    expect(alphaItem).toHaveAttribute('aria-selected', 'true');

    // ArrowRight expands alpha; second ArrowRight moves to first child.
    await user.keyboard('{ArrowRight}');
    const childItem = await screen.findByRole('treeitem', { name: 'child' });
    expect(alphaItem).toHaveAttribute('aria-expanded', 'true');
    expect(alphaItem).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    expect(childItem).toHaveFocus();
    expect(childItem).toHaveAttribute('aria-selected', 'true');

    // ArrowLeft on collapsed child moves to parent (alpha); second ArrowLeft collapses alpha.
    await user.keyboard('{ArrowLeft}');
    expect(alphaItem).toHaveFocus();
    expect(alphaItem).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{ArrowLeft}');
    expect(alphaItem).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('treeitem', { name: 'child' })).toBeNull();

    // ArrowDown moves to beta; ArrowUp moves back to alpha; End moves to beta.
    await user.keyboard('{ArrowDown}');
    expect(betaItem).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(alphaItem).toHaveFocus();
    await user.keyboard('{End}');
    expect(betaItem).toHaveFocus();

    // Enter confirms move to beta.
    await user.keyboard('{Enter}');
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledWith('/proj/beta');

    // Dialog cancel event invokes cancel callback.
    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('shows per-folder read errors and recovers when clicking Retry', async () => {
    let failLocked = true;
    const backend = makeBackend(async (path) => {
      if (path === '/proj') {
        return {
          path,
          entries: [dir('/proj/locked', 'locked'), dir('/proj/open', 'open')],
          truncated: false,
        };
      }
      if (path === '/proj/locked') {
        if (failLocked) {
          throw { code: 'PERMISSION_DENIED', message: '', recoverable: true };
        }
        return {
          path,
          entries: [dir('/proj/locked/recovered', 'recovered')],
          truncated: false,
        };
      }
      return { path, entries: [], truncated: false };
    });
    setIpcBackend(backend);

    render(
      <MoveDestination root="/proj" source="/proj/readme.md" cancel={vi.fn()} move={vi.fn()} />,
    );

    const lockedItem = await screen.findByRole('treeitem', { name: 'locked' });
    const user = userEvent.setup();
    await user.dblClick(lockedItem);

    const lockedGroup = screen.getByRole('group', { name: 'locked' });
    const alert = await within(lockedGroup).findByRole('alert');
    expect(alert).toHaveTextContent('没有权限访问该文件或目录');

    // Sibling folder remains selectable.
    expect(screen.getByRole('treeitem', { name: 'open' })).toBeVisible();

    failLocked = false;
    await user.click(within(lockedGroup).getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(within(lockedGroup).queryByRole('alert')).toBeNull();
    });
    expect(await screen.findByRole('treeitem', { name: 'recovered' })).toBeVisible();
  });
});
