import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Explorer from '../../src/app/Explorer';
import { useAppStore } from '../../src/documents/store';
import { setIpcBackend, type IpcBackend, type WorkspaceAction } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE, type DirEntry, type FileKind } from '../../src/shared/types';

function fileKindFor(name: string): FileKind | null {
  if (name.endsWith('.md')) return 'markdown';
  if (name.endsWith('.json')) return 'json';
  return null;
}

function createWorkspaceBackend(initialFiles: Record<string, string>) {
  const files = { ...initialFiles };
  const emptyDirs = new Set<string>();
  const actions: WorkspaceAction[] = [];
  const listedPaths: string[] = [];
  const deniedDirs = new Set<string>();
  let deferCreate: (() => void) | null = null;
  let createDeferred = false;

  const isDir = (candidate: string): boolean => {
    if (files[candidate] !== undefined) return false;
    if (candidate === '/proj' || emptyDirs.has(candidate)) return true;
    const prefix = candidate.endsWith('/') ? candidate : `${candidate}/`;
    return (
      Object.keys(files).some((p) => p.startsWith(prefix)) ||
      [...emptyDirs].some((d) => d.startsWith(prefix))
    );
  };

  const exists = (candidate: string) => files[candidate] !== undefined || isDir(candidate);

  const listDirectory = (dir: string): DirEntry[] => {
    const prefix = dir.endsWith('/') ? dir : `${dir}/`;
    const dirs = new Set<string>();
    const entries: DirEntry[] = [];
    for (const fullPath of Object.keys(files)) {
      if (!fullPath.startsWith(prefix)) continue;
      const rest = fullPath.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        dirs.add(rest.slice(0, slash));
      } else {
        entries.push({
          path: fullPath,
          name: rest,
          isDir: false,
          fileKind: fileKindFor(rest),
          sizeBytes: files[fullPath]!.length,
        });
      }
    }
    for (const dirPath of emptyDirs) {
      if (!dirPath.startsWith(prefix)) continue;
      const first = dirPath.slice(prefix.length).split('/')[0];
      if (first) dirs.add(first);
    }
    const dirEntries: DirEntry[] = [...dirs].sort().map((name) => ({
      path: `${prefix}${name}`,
      name,
      isDir: true,
      fileKind: null,
      sizeBytes: 0,
    }));
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirEntries, ...entries];
  };

  const backend: IpcBackend = {
    read_pdf: () => Promise.resolve(new ArrayBuffer(0)),
    reveal_path: () => Promise.resolve(),
    sync_app_menu: () => Promise.resolve(),
    list_system_fonts: () => Promise.resolve(['Arial']),
    path_is_directory: ({ path }) => Promise.resolve(isDir(path)),
    open_folder_window: () => Promise.resolve(),
    take_pending_folder: () => Promise.resolve(null),
    authorize_paths: ({ paths }) => Promise.resolve(paths),
    pick_open_files: () => Promise.resolve([]),
    pick_save_destination: () => Promise.resolve(null),
    open_document: ({ path }) => {
      const text = files[path];
      if (text === undefined) {
        return Promise.reject({ code: 'NOT_FOUND', message: path, recoverable: false });
      }
      const kind = fileKindFor(path) ?? 'markdown';
      return Promise.resolve({
        identity: {
          path,
          displayName: path.split('/').pop() ?? path,
          kind,
          fileToken: `tok-${path}`,
          sizeBytes: text.length,
          modifiedAtMs: 1,
        },
        kind,
        eol: 'lf',
        hasBom: false,
        mixedEol: false,
        text,
        paged: false,
      });
    },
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
    list_directory: ({ path }) => {
      listedPaths.push(path);
      if (deniedDirs.has(path)) {
        return Promise.reject({ code: 'PERMISSION_DENIED', message: path, recoverable: true });
      }
      return Promise.resolve({ path, entries: listDirectory(path), truncated: false });
    },
    workspace_file_action: ({ action }) => {
      actions.push(action);
      if (action.kind === 'create') {
        if (!isDir(action.parent)) {
          return Promise.reject({ code: 'INVALID_PATH', message: 'notFolder', recoverable: true });
        }
        const runCreate = () => {
          if (action.entry === 'directory') {
            let candidate = `${action.parent}/新建文件夹`;
            for (let n = 2; exists(candidate); n++) {
              candidate = `${action.parent}/新建文件夹 ${n}`;
            }
            emptyDirs.add(candidate);
            return candidate;
          }
          if (action.entry === 'file') {
            let candidate = `${action.parent}/untitle`;
            for (let n = 2; exists(candidate); n++) {
              candidate = `${action.parent}/untitle ${n}`;
            }
            files[candidate] = '';
            return candidate;
          }
          const ext = action.entry === 'json' ? 'json' : 'md';
          let candidate = `${action.parent}/未命名.${ext}`;
          for (let n = 2; exists(candidate); n++) {
            candidate = `${action.parent}/未命名 ${n}.${ext}`;
          }
          files[candidate] = action.entry === 'json' ? '{}\n' : '';
          return candidate;
        };
        if (createDeferred) {
          return new Promise<string | null>((resolve) => {
            deferCreate = () => resolve(runCreate());
          });
        }
        return Promise.resolve(runCreate());
      }
      if (action.kind === 'transfer') {
        const name = action.path.split('/').pop()!;
        const destination = `${action.parent}/${name}`;
        if (files[action.path] !== undefined) {
          files[destination] = files[action.path]!;
          if (action.cut) {
            delete files[action.path];
            const sourceParent = action.path.slice(0, action.path.lastIndexOf('/'));
            if (sourceParent && sourceParent !== '/proj') emptyDirs.add(sourceParent);
          }
          return Promise.resolve(destination);
        }
      }
      if (action.kind === 'trash') {
        if (files[action.path] !== undefined) {
          delete files[action.path];
          const sourceParent = action.path.slice(0, action.path.lastIndexOf('/'));
          if (sourceParent && sourceParent !== '/proj') emptyDirs.add(sourceParent);
        }
        emptyDirs.delete(action.path);
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    },
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
  };

  return {
    backend,
    actions,
    files,
    emptyDirs,
    listedPaths,
    deniedDirs,
    setDeferCreate(value: boolean) {
      createDeferred = value;
    },
    finishCreate() {
      deferCreate?.();
      deferCreate = null;
    },
  };
}

describe('Explorer root directory actions', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      workspaceDir: '/proj',
      explorerVisible: true,
      explorerReveal: null,
      docs: [],
      activeId: null,
      modal: null,
      toasts: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('places the toolbar outside role=tree, uses a single tree tab stop, and supports toolbar arrow navigation', async () => {
    const { backend } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/archive/old.md': '# Old',
      '/proj/notes/todo.md': '# Todo',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const tree = screen.getByRole('tree', { name: 'proj' });
    const toolbar = screen.getByRole('toolbar', { name: '根目录操作' });

    // Toolbar must not be an ARIA descendant of role="tree".
    expect(tree.contains(toolbar)).toBe(false);

    const buttons = within(toolbar).getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      '新建文件',
      '新建文件夹',
      '刷新',
      '文件夹全部闭合',
    ]);
    expect(screen.getAllByTestId('explorer-root-actions')).toHaveLength(1);

    // Expanding notes and selecting todo.md keeps only todo.md as the tree's Tab stop.
    fireEvent.click(await screen.findByRole('treeitem', { name: 'notes' }));
    const todoRow = await screen.findByRole('treeitem', { name: 'todo.md' });
    fireEvent.click(todoRow);

    const treeitems = within(tree).getAllByRole('treeitem');
    expect(treeitems.filter((item) => item.getAttribute('tabindex') === '0')).toEqual([todoRow]);
    expect(
      treeitems
        .filter((item) => item !== todoRow)
        .every((item) => item.getAttribute('tabindex') === '-1'),
    ).toBe(true);

    // Roving tabindex keyboard navigation across the four toolbar buttons.
    expect(buttons[0]).toHaveAttribute('tabindex', '0');
    expect(buttons[1]).toHaveAttribute('tabindex', '-1');
    buttons[0]!.focus();
    fireEvent.keyDown(toolbar, { key: 'ArrowRight' });
    expect(buttons[1]).toHaveFocus();
    expect(buttons[1]).toHaveAttribute('tabindex', '0');
    expect(buttons[0]).toHaveAttribute('tabindex', '-1');

    fireEvent.keyDown(toolbar, { key: 'End' });
    expect(buttons[3]).toHaveFocus();
    fireEvent.keyDown(toolbar, { key: 'ArrowRight' });
    expect(buttons[0]).toHaveFocus();
    fireEvent.keyDown(toolbar, { key: 'ArrowLeft' });
    expect(buttons[3]).toHaveFocus();
    fireEvent.keyDown(toolbar, { key: 'Home' });
    expect(buttons[0]).toHaveFocus();
  });

  it('creates files and folders in the sibling directory when a file is selected, and inside the folder when a folder is selected', async () => {
    const { backend, actions } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/notes/todo.md': '# Todo',
      '/proj/archive/old.md': '# Old',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    const archiveRow = screen.getByRole('treeitem', { name: 'archive' });
    const newFileBtn = screen.getByTestId('explorer-action-new-file');
    const newFolderBtn = screen.getByTestId('explorer-action-new-folder');

    // 1. Expand notes and select file todo.md -> New File creates in /proj/notes.
    fireEvent.click(notesRow);
    const todoRow = await screen.findByRole('treeitem', { name: 'todo.md' });
    fireEvent.click(todoRow);
    expect(todoRow).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(newFileBtn);
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj/notes',
        entry: 'file',
      });
    });
    fireEvent.keyDown(await screen.findByRole('textbox', { name: '项目名称' }), {
      key: 'Escape',
    });

    // 2. With the newly created file in /proj/notes still selected -> New Folder creates in /proj/notes.
    fireEvent.click(newFolderBtn);
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj/notes',
        entry: 'directory',
      });
    });
    fireEvent.keyDown(await screen.findByRole('textbox', { name: '项目名称' }), {
      key: 'Escape',
    });

    // 3. Select a collapsed folder (archive) -> New File creates inside /proj/archive and expands it.
    fireEvent.focus(archiveRow);
    expect(archiveRow).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(newFileBtn);
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj/archive',
        entry: 'file',
      });
    });
    await waitFor(() => {
      expect(archiveRow).toHaveAttribute('aria-expanded', 'true');
    });
    fireEvent.keyDown(await screen.findByRole('textbox', { name: '项目名称' }), {
      key: 'Escape',
    });

    // 4. Select root-level file readme.md -> New Folder creates in root /proj.
    const readmeRow = screen.getByRole('treeitem', { name: 'readme.md' });
    fireEvent.click(readmeRow);
    fireEvent.click(newFolderBtn);
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj',
        entry: 'directory',
      });
    });
  });

  it('syncs entry type on refresh when a directory is replaced by a file at the same path', async () => {
    const { backend, actions, files } = createWorkspaceBackend({
      '/proj/docs.md/inner.md': '# Inside dir named docs.md',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const docsRow = await screen.findByRole('treeitem', { name: 'docs.md' });
    fireEvent.click(docsRow);
    await screen.findByRole('treeitem', { name: 'inner.md' });
    expect(docsRow).toHaveAttribute('aria-expanded', 'true');
    fireEvent.focus(docsRow);

    // Replace directory /proj/docs.md with a regular file /proj/docs.md on disk.
    delete files['/proj/docs.md/inner.md'];
    files['/proj/docs.md'] = '# Now a file';

    fireEvent.click(screen.getByTestId('explorer-action-refresh'));
    await waitFor(() => {
      expect(screen.queryByRole('treeitem', { name: 'inner.md' })).toBeNull();
      expect(screen.getByRole('treeitem', { name: 'docs.md' })).not.toHaveAttribute(
        'aria-expanded',
      );
    });

    // New File must target /proj (sibling of the file), NOT /proj/docs.md.
    fireEvent.click(screen.getByTestId('explorer-action-new-file'));
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj',
        entry: 'file',
      });
    });
  });

  it('refreshes expanded directories, expands collapsed root on refresh, recovers from errors, and collapses all opened folders', async () => {
    const { backend, files, listedPaths, deniedDirs } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/notes/todo.md': '# Todo',
      '/proj/notes/deep/keep.md': '# Keep',
      '/proj/archive/old.md': '# Old',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const rootRow = screen.getByRole('treeitem', { name: 'proj' });
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    const archiveRow = screen.getByRole('treeitem', { name: 'archive' });

    fireEvent.click(notesRow);
    const deepRow = await screen.findByRole('treeitem', { name: 'deep' });
    fireEvent.click(deepRow);
    const keepRow = await screen.findByRole('treeitem', { name: 'keep.md' });
    fireEvent.click(archiveRow);
    await screen.findByRole('treeitem', { name: 'old.md' });
    fireEvent.focus(keepRow);

    // Refresh reloads expanded directories and surfaces newly added disk files.
    listedPaths.length = 0;
    files['/proj/notes/fresh.md'] = '# Fresh';
    fireEvent.click(screen.getByTestId('explorer-action-refresh'));
    await screen.findByRole('treeitem', { name: 'fresh.md' });
    expect(listedPaths.sort()).toEqual([
      '/proj',
      '/proj/archive',
      '/proj/notes',
      '/proj/notes/deep',
    ]);

    // Refresh surfaces read error and recovers when permission is restored.
    deniedDirs.add('/proj/archive');
    fireEvent.click(screen.getByTestId('explorer-action-refresh'));
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取文件夹');
    deniedDirs.delete('/proj/archive');
    fireEvent.click(screen.getByTestId('explorer-action-refresh'));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
    await screen.findByRole('treeitem', { name: 'old.md' });

    // Collapse all closes every expanded subfolder while keeping root open.
    fireEvent.click(screen.getByTestId('explorer-action-collapse-all'));
    expect(rootRow).toHaveAttribute('aria-expanded', 'true');
    expect(notesRow).toHaveAttribute('aria-expanded', 'false');
    expect(archiveRow).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('treeitem', { name: 'keep.md' })).toBeNull();
    expect(screen.queryByRole('treeitem', { name: 'old.md' })).toBeNull();
    expect(rootRow).toHaveAttribute('aria-selected', 'true');

    // Reopening notes shows that deeply nested folder 'deep' is also collapsed.
    fireEvent.click(notesRow);
    const reopenedDeep = await screen.findByRole('treeitem', { name: 'deep' });
    expect(reopenedDeep).toHaveAttribute('aria-expanded', 'false');

    // Refresh when root itself is collapsed expands root and lists fresh disk entries.
    fireEvent.click(rootRow);
    expect(rootRow).toHaveAttribute('aria-expanded', 'false');
    files['/proj/after-collapse.md'] = '# After Collapse';
    listedPaths.length = 0;
    fireEvent.click(screen.getByTestId('explorer-action-refresh'));
    expect(rootRow).toHaveAttribute('aria-expanded', 'true');
    await screen.findByRole('treeitem', { name: 'after-collapse.md' });
    expect(listedPaths).toContain('/proj');
  });

  it('disables collapse-all while a create action is pending so it cannot race with async expansion', async () => {
    const { backend, setDeferCreate, finishCreate } = createWorkspaceBackend({
      '/proj/notes/deep/keep.md': '# Keep',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    fireEvent.click(notesRow);
    const deepRow = await screen.findByRole('treeitem', { name: 'deep' });
    fireEvent.click(deepRow);
    fireEvent.focus(await screen.findByRole('treeitem', { name: 'keep.md' }));

    setDeferCreate(true);
    fireEvent.click(screen.getByTestId('explorer-action-new-file'));

    const collapseBtn = screen.getByTestId('explorer-action-collapse-all');
    expect(collapseBtn).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(collapseBtn);
    expect(notesRow).toHaveAttribute('aria-expanded', 'true');
    expect(deepRow).toHaveAttribute('aria-expanded', 'true');

    act(() => {
      finishCreate();
    });
    await waitFor(() => {
      expect(collapseBtn).not.toHaveAttribute('aria-disabled');
    });
    fireEvent.click(collapseBtn);
    expect(notesRow).toHaveAttribute('aria-expanded', 'false');
  });

  it('unmounts root actions during drag so transparent buttons cannot receive keyboard focus', async () => {
    const { backend } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/notes/todo.md': '# Todo',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const readmeRow = await screen.findByRole('treeitem', { name: 'readme.md' });
    expect(screen.getByTestId('explorer-root-actions')).toBeInTheDocument();

    fireEvent.pointerDown(readmeRow, {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 40,
      clientY: 40,
    });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 40, clientY: 60 });

    expect(screen.queryByTestId('explorer-root-actions')).toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('explorer-root-actions')).toBeInTheDocument();
  });

  it('targets the right directory after delete, cut-paste, and reveal', async () => {
    const { backend, actions } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/notes/todo.md': '# Todo',
      '/proj/archive/old.md': '# Old',
    });
    setIpcBackend(backend);

    render(<Explorer root="/proj" />);
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    fireEvent.click(notesRow);
    const todoRow = await screen.findByRole('treeitem', { name: 'todo.md' });

    // 1. Delete todo.md -> parent /proj/notes becomes selected -> New File creates in /proj/notes.
    fireEvent.contextMenu(todoRow);
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }));
    await waitFor(() => {
      expect(screen.queryByRole('treeitem', { name: 'todo.md' })).toBeNull();
    });
    fireEvent.click(screen.getByTestId('explorer-action-new-file'));
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj/notes',
        entry: 'file',
      });
    });
    fireEvent.keyDown(await screen.findByRole('textbox', { name: '项目名称' }), {
      key: 'Escape',
    });

    // 2. Cut readme.md and paste into archive -> moved file /proj/archive/readme.md is selected -> New Folder creates in /proj/archive.
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'readme.md' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '剪切' }));
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'archive' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '粘贴' }));
    await screen.findByRole('treeitem', { name: 'readme.md' });
    fireEvent.click(screen.getByTestId('explorer-action-new-folder'));
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj/archive',
        entry: 'directory',
      });
    });
    fireEvent.keyDown(await screen.findByRole('textbox', { name: '项目名称' }), {
      key: 'Escape',
    });

    // 3. Reveal /proj/archive/old.md -> New File creates in /proj/archive.
    act(() => {
      useAppStore.setState({
        explorerReveal: { root: '/proj', path: '/proj/archive/old.md' },
      });
    });
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'old.md' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    });
    fireEvent.click(screen.getByTestId('explorer-action-new-file'));
    await waitFor(() => {
      expect(actions).toContainEqual({
        kind: 'create',
        parent: '/proj/archive',
        entry: 'file',
      });
    });
  });
});
