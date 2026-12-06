import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Explorer, { AUTO_EXPAND_DELAY_MS } from '../../src/app/Explorer';
import { useAppStore } from '../../src/documents/store';
import { setIpcBackend, type IpcBackend, type WorkspaceAction } from '../../src/shared/ipc';
import { INITIAL_UPDATE_STATE, type DirEntry, type FileKind } from '../../src/shared/types';

function makeRect(top: number, height: number, left = 0, width = 240): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function fileKindFor(name: string): FileKind | null {
  if (name.endsWith('.md')) return 'markdown';
  if (name.endsWith('.json')) return 'json';
  return null;
}

function createWorkspaceBackend(initialFiles: Record<string, string>) {
  const files = { ...initialFiles };
  const actions: WorkspaceAction[] = [];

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
    path_is_directory: () => Promise.resolve(false),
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
    list_directory: ({ path }) =>
      Promise.resolve({ path, entries: listDirectory(path), truncated: false }),
    workspace_file_action: ({ action }) => {
      actions.push(action);
      if (action.kind === 'transfer' && action.cut) {
        const name = action.path.split('/').pop()!;
        const destination = `${action.parent}/${name}`;
        if (files[action.path] !== undefined) {
          files[destination] = files[action.path]!;
          delete files[action.path];
          return Promise.resolve(destination);
        }
        const prefix = `${action.path}/`;
        let moved = false;
        for (const key of Object.keys(files)) {
          if (key.startsWith(prefix)) {
            files[`${destination}/${key.slice(prefix.length)}`] = files[key]!;
            delete files[key];
            moved = true;
          }
        }
        return Promise.resolve(moved ? destination : null);
      }
      return Promise.resolve(null);
    },
    get_update_state: () => Promise.resolve(INITIAL_UPDATE_STATE),
    check_for_update: () => Promise.resolve(INITIAL_UPDATE_STATE),
    install_update: () => Promise.resolve(),
  };

  return { backend, actions, files };
}

/**
 * Assigns realistic vertical geometry to .explorer-body, .explorer-row-slot,
 * .explorer-row, and .explorer-group elements (including 24px empty padding
 * at the bottom of each expanded group and extra empty space at the bottom
 * of .explorer-body).
 */
function layoutExplorerTree(rootEl: HTMLElement) {
  const body = rootEl.querySelector<HTMLElement>('.explorer-body')!;
  const rowHeight = 30;
  const groupPad = 24;
  let cursorY = 6;
  const rowCenters = new Map<string, { x: number; y: number; top: number; bottom: number }>();
  const groupEmptyPoints = new Map<string, { x: number; y: number }>();

  const walkNode = (node: HTMLElement) => {
    const slot = node.querySelector<HTMLElement>(':scope > .explorer-row-slot');
    if (slot) {
      const row = slot.querySelector<HTMLElement>('[data-entry-path]')!;
      const path = row.dataset.entryPath!;
      const rect = makeRect(cursorY, rowHeight);
      slot.getBoundingClientRect = () => rect;
      row.getBoundingClientRect = () => rect;
      rowCenters.set(path, {
        x: 90,
        y: cursorY + rowHeight / 2,
        top: cursorY,
        bottom: cursorY + rowHeight,
      });
      cursorY += rowHeight;
    }
    const group = node.querySelector<HTMLElement>(':scope > .explorer-group');
    if (group) {
      const startY = cursorY;
      for (const child of Array.from(group.children)) {
        if (child instanceof HTMLElement) walkNode(child);
      }
      const emptyY = cursorY + groupPad / 2;
      cursorY += groupPad;
      const groupRect = makeRect(startY, cursorY - startY);
      group.getBoundingClientRect = () => groupRect;
      groupEmptyPoints.set(group.dataset.groupPath!, { x: 90, y: emptyY });
    }
  };

  for (const child of Array.from(body.children)) {
    if (child instanceof HTMLElement) walkNode(child);
  }
  const bodyBottomEmptyY = cursorY + 40;
  body.getBoundingClientRect = () => makeRect(0, cursorY + 80);

  return {
    body,
    rowCenters,
    groupEmptyPoints,
    bodyBottomEmptyPoint: { x: 90, y: bodyBottomEmptyY },
  };
}

describe('Explorer drag-and-drop UX integration', () => {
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
    vi.useRealTimers();
    cleanup();
  });

  it('drops a file onto a sibling file inside another expanded folder, shows ghost and yield animations, and cleans up after drop', async () => {
    const { backend, actions } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/data.json': '{"ok":true}',
      '/proj/notes/alpha.md': '# Alpha',
      '/proj/notes/beta.md': '# Beta',
    });
    setIpcBackend(backend);

    const { container } = render(<Explorer root="/proj" />);
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    fireEvent.click(notesRow);
    const alphaRow = await screen.findByRole('treeitem', { name: 'alpha.md' });
    const betaRow = await screen.findByRole('treeitem', { name: 'beta.md' });
    const readmeRow = screen.getByRole('treeitem', { name: 'readme.md' });

    const { body, rowCenters } = layoutExplorerTree(container);
    const from = rowCenters.get('/proj/readme.md')!;
    const alphaRect = rowCenters.get('/proj/notes/alpha.md')!;

    fireEvent.pointerDown(readmeRow, {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: from.x,
      clientY: from.y,
    });

    // Small movement under threshold does not activate dragging.
    fireEvent.pointerMove(window, {
      pointerId: 1,
      clientX: from.x + 2,
      clientY: from.y + 2,
    });
    expect(screen.queryByTestId('explorer-drag-ghost')).toBeNull();

    // Drag onto upper half of alpha.md inside expanded notes/ (NOT onto notes folder header).
    fireEvent.pointerMove(window, {
      pointerId: 1,
      clientX: alphaRect.x,
      clientY: alphaRect.top + 6,
    });

    const ghost = screen.getByTestId('explorer-drag-ghost');
    expect(ghost).toBeInTheDocument();
    expect(ghost).toHaveTextContent('readme.md');
    expect(ghost).toHaveAttribute('data-drop-valid', 'true');
    expect(body).toHaveAttribute('data-dragging', 'true');
    expect(readmeRow).toHaveAttribute('data-dragging-source', 'true');

    // Both parent folder header AND its expanded .explorer-group are highlighted.
    expect(notesRow).toHaveAttribute('data-drop-target', 'true');
    const notesGroup = container.querySelector<HTMLElement>(
      '.explorer-group[data-group-path="/proj/notes"]',
    )!;
    expect(notesGroup).toHaveAttribute('data-drop-group', 'true');

    // Yield / displacement attributes and drop edge are applied on passed-over rows.
    expect(alphaRow).toHaveAttribute('data-yield', 'down');
    expect(alphaRow).toHaveAttribute('data-drop-edge', 'before');
    expect(betaRow).toHaveAttribute('data-yield', 'down');
    expect(notesRow).toHaveAttribute('data-yield', 'up');
    expect(readmeRow).not.toHaveAttribute('data-yield');

    // Move to lower half of alpha.md -> alpha yields upward while beta remains down.
    fireEvent.pointerMove(window, {
      pointerId: 1,
      clientX: alphaRect.x,
      clientY: alphaRect.bottom - 5,
    });
    expect(alphaRow).toHaveAttribute('data-yield', 'up');
    expect(alphaRow).toHaveAttribute('data-drop-edge', 'after');
    expect(betaRow).toHaveAttribute('data-yield', 'down');

    // Release drop onto alpha.md -> moves readme.md into /proj/notes.
    fireEvent.pointerUp(window, {
      pointerId: 1,
      clientX: alphaRect.x,
      clientY: alphaRect.bottom - 5,
    });

    await waitFor(() => {
      expect(actions).toEqual([
        { kind: 'transfer', path: '/proj/readme.md', parent: '/proj/notes', cut: true },
      ]);
    });

    // All transient drag state, ghost, drop highlights, and yield attributes are cleaned up.
    expect(screen.queryByTestId('explorer-drag-ghost')).toBeNull();
    expect(body).not.toHaveAttribute('data-dragging');
    expect(container.querySelector('[data-dragging-source]')).toBeNull();
    expect(container.querySelector('[data-drop-target]')).toBeNull();
    expect(container.querySelector('[data-drop-group]')).toBeNull();
    expect(container.querySelector('[data-yield]')).toBeNull();
    expect(container.querySelector('[data-drop-edge]')).toBeNull();
  });

  it('resolves empty space inside an expanded folder group and empty bottom space in explorer-body', async () => {
    const { backend, actions } = createWorkspaceBackend({
      '/proj/archive/keep.md': '# Keep',
      '/proj/notes/todo.md': '# Todo',
    });
    setIpcBackend(backend);

    const { container } = render(<Explorer root="/proj" />);
    fireEvent.click(await screen.findByRole('treeitem', { name: 'archive' }));
    fireEvent.click(await screen.findByRole('treeitem', { name: 'notes' }));
    await screen.findByRole('treeitem', { name: 'keep.md' });
    const todoRow = await screen.findByRole('treeitem', { name: 'todo.md' });

    const { body, rowCenters, groupEmptyPoints } = layoutExplorerTree(container);
    const todoPos = rowCenters.get('/proj/notes/todo.md')!;
    const archiveEmpty = groupEmptyPoints.get('/proj/archive')!;

    // 1. Drag todo.md onto empty area inside expanded archive group -> moves to /proj/archive.
    fireEvent.pointerDown(todoRow, {
      button: 0,
      isPrimary: true,
      pointerId: 2,
      clientX: todoPos.x,
      clientY: todoPos.y,
    });
    fireEvent.pointerMove(window, {
      pointerId: 2,
      clientX: archiveEmpty.x,
      clientY: archiveEmpty.y,
    });
    expect(screen.getByRole('treeitem', { name: 'archive' })).toHaveAttribute(
      'data-drop-target',
      'true',
    );
    expect(
      container.querySelector('.explorer-group[data-group-path="/proj/archive"]'),
    ).toHaveAttribute('data-drop-group', 'true');
    fireEvent.pointerUp(window, {
      pointerId: 2,
      clientX: archiveEmpty.x,
      clientY: archiveEmpty.y,
    });

    await waitFor(() => {
      expect(actions).toEqual([
        { kind: 'transfer', path: '/proj/notes/todo.md', parent: '/proj/archive', cut: true },
      ]);
    });

    // 2. Drag moved todo.md from archive onto empty bottom area of explorer-body -> moves to root /proj.
    const movedTodo = await waitFor(() => {
      const row = container.querySelector<HTMLElement>('[data-entry-path="/proj/archive/todo.md"]');
      expect(row).not.toBeNull();
      expect(row).toHaveAttribute('aria-selected', 'true');
      return row!;
    });
    const updatedLayout = layoutExplorerTree(container);
    const movedPos = updatedLayout.rowCenters.get('/proj/archive/todo.md')!;
    fireEvent.pointerDown(movedTodo, {
      button: 0,
      isPrimary: true,
      pointerId: 3,
      clientX: movedPos.x,
      clientY: movedPos.y,
    });
    fireEvent.pointerMove(window, {
      pointerId: 3,
      clientX: updatedLayout.bodyBottomEmptyPoint.x,
      clientY: updatedLayout.bodyBottomEmptyPoint.y,
    });
    expect(body).toHaveAttribute('data-drop-root', 'true');
    expect(screen.getByRole('treeitem', { name: 'proj' })).toHaveAttribute(
      'data-drop-target',
      'true',
    );
    fireEvent.pointerUp(window, {
      pointerId: 3,
      clientX: updatedLayout.bodyBottomEmptyPoint.x,
      clientY: updatedLayout.bodyBottomEmptyPoint.y,
    });

    await waitFor(() => {
      expect(actions).toHaveLength(2);
      expect(actions[1]).toEqual({
        kind: 'transfer',
        path: '/proj/archive/todo.md',
        parent: '/proj',
        cut: true,
      });
    });
  });

  it('blocks invalid drops onto same parent, self, and descendant folders', async () => {
    const { backend, actions } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/data.json': '{}',
      '/proj/notes/sub/deep.md': '# Deep',
    });
    setIpcBackend(backend);

    const { container } = render(<Explorer root="/proj" />);
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    fireEvent.click(notesRow);
    const subRow = await screen.findByRole('treeitem', { name: 'sub' });
    fireEvent.click(subRow);
    await screen.findByRole('treeitem', { name: 'deep.md' });

    const { rowCenters } = layoutExplorerTree(container);
    const readmeRow = screen.getByRole('treeitem', { name: 'readme.md' });
    const readmePos = rowCenters.get('/proj/readme.md')!;
    const dataPos = rowCenters.get('/proj/data.json')!;

    // Same parent (root file dropped onto sibling root file) is blocked.
    fireEvent.pointerDown(readmeRow, {
      button: 0,
      isPrimary: true,
      pointerId: 4,
      clientX: readmePos.x,
      clientY: readmePos.y,
    });
    fireEvent.pointerMove(window, { pointerId: 4, clientX: dataPos.x, clientY: dataPos.y });
    expect(screen.getByTestId('explorer-drag-ghost')).toHaveAttribute('data-drop-valid', 'false');
    expect(container.querySelector('[data-drop-target]')).toBeNull();
    expect(container.querySelector('[data-yield]')).toBeNull();
    fireEvent.pointerUp(window, { pointerId: 4, clientX: dataPos.x, clientY: dataPos.y });

    // Folder dropped onto self and descendant file are both blocked.
    const notesPos = rowCenters.get('/proj/notes')!;
    const deepPos = rowCenters.get('/proj/notes/sub/deep.md')!;
    fireEvent.pointerDown(notesRow, {
      button: 0,
      isPrimary: true,
      pointerId: 5,
      clientX: notesPos.x,
      clientY: notesPos.y,
    });
    // Move past threshold onto deep.md inside notes/sub.
    fireEvent.pointerMove(window, { pointerId: 5, clientX: deepPos.x, clientY: deepPos.y });
    expect(screen.getByTestId('explorer-drag-ghost')).toHaveAttribute('data-drop-valid', 'false');
    expect(container.querySelector('[data-drop-target]')).toBeNull();
    // Move back onto notes itself.
    fireEvent.pointerMove(window, { pointerId: 5, clientX: notesPos.x, clientY: notesPos.y });
    expect(screen.getByTestId('explorer-drag-ghost')).toHaveAttribute('data-drop-valid', 'false');
    fireEvent.pointerUp(window, { pointerId: 5, clientX: notesPos.x, clientY: notesPos.y });

    expect(actions).toEqual([]);
  });

  it('cleans up cleanly on Escape and window blur, and suppresses stray clicks after drag', async () => {
    const { backend, actions } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/notes/todo.md': '# Todo',
    });
    setIpcBackend(backend);

    const { container } = render(<Explorer root="/proj" />);
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    fireEvent.click(notesRow);
    await screen.findByRole('treeitem', { name: 'todo.md' });
    const readmeRow = screen.getByRole('treeitem', { name: 'readme.md' });

    const { body, rowCenters } = layoutExplorerTree(container);
    const readmePos = rowCenters.get('/proj/readme.md')!;
    const todoPos = rowCenters.get('/proj/notes/todo.md')!;

    // Cancel with Escape.
    fireEvent.pointerDown(readmeRow, {
      button: 0,
      isPrimary: true,
      pointerId: 6,
      clientX: readmePos.x,
      clientY: readmePos.y,
    });
    fireEvent.pointerMove(window, { pointerId: 6, clientX: todoPos.x, clientY: todoPos.y });
    expect(screen.getByTestId('explorer-drag-ghost')).toBeInTheDocument();
    expect(notesRow).toHaveAttribute('data-drop-target', 'true');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('explorer-drag-ghost')).toBeNull();
    expect(body).not.toHaveAttribute('data-dragging');
    expect(container.querySelector('[data-drop-target]')).toBeNull();
    expect(container.querySelector('[data-yield]')).toBeNull();

    // Stray click / double-click immediately after drag is suppressed (notes stays expanded).
    fireEvent.click(notesRow, { detail: 1 });
    fireEvent.doubleClick(readmeRow);
    expect(notesRow).toHaveAttribute('aria-expanded', 'true');
    expect(useAppStore.getState().docs).toHaveLength(0);

    // Cancel with window blur.
    fireEvent.pointerDown(readmeRow, {
      button: 0,
      isPrimary: true,
      pointerId: 7,
      clientX: readmePos.x,
      clientY: readmePos.y,
    });
    fireEvent.pointerMove(window, { pointerId: 7, clientX: todoPos.x, clientY: todoPos.y });
    expect(screen.getByTestId('explorer-drag-ghost')).toBeInTheDocument();

    fireEvent.blur(window);
    expect(screen.queryByTestId('explorer-drag-ghost')).toBeNull();
    expect(body).not.toHaveAttribute('data-dragging');
    expect(container.querySelector('[data-drop-target]')).toBeNull();
    expect(actions).toEqual([]);
  });

  it('auto-expands a collapsed folder after hovering during drag and cancels timer on leave', async () => {
    const { backend } = createWorkspaceBackend({
      '/proj/readme.md': '# Readme',
      '/proj/archive/keep.md': '# Keep',
      '/proj/notes/todo.md': '# Todo',
    });
    setIpcBackend(backend);

    const { container } = render(<Explorer root="/proj" />);
    const archiveRow = await screen.findByRole('treeitem', { name: 'archive' });
    const notesRow = await screen.findByRole('treeitem', { name: 'notes' });
    const readmeRow = screen.getByRole('treeitem', { name: 'readme.md' });
    expect(archiveRow).toHaveAttribute('aria-expanded', 'false');

    const { rowCenters } = layoutExplorerTree(container);
    const readmePos = rowCenters.get('/proj/readme.md')!;
    const archivePos = rowCenters.get('/proj/archive')!;
    const notesPos = rowCenters.get('/proj/notes')!;

    vi.useFakeTimers();

    fireEvent.pointerDown(readmeRow, {
      button: 0,
      isPrimary: true,
      pointerId: 8,
      clientX: readmePos.x,
      clientY: readmePos.y,
    });
    // Hover archive briefly, then leave before AUTO_EXPAND_DELAY_MS -> archive must stay collapsed.
    fireEvent.pointerMove(window, { pointerId: 8, clientX: archivePos.x, clientY: archivePos.y });
    act(() => {
      vi.advanceTimersByTime(AUTO_EXPAND_DELAY_MS - 150);
    });
    expect(archiveRow).toHaveAttribute('aria-expanded', 'false');

    fireEvent.pointerMove(window, { pointerId: 8, clientX: notesPos.x, clientY: notesPos.y });
    act(() => {
      vi.advanceTimersByTime(AUTO_EXPAND_DELAY_MS);
    });
    expect(archiveRow).toHaveAttribute('aria-expanded', 'false');
    expect(notesRow).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(window, { key: 'Escape' });
    vi.useRealTimers();
    expect(await screen.findByRole('treeitem', { name: 'todo.md' })).toBeInTheDocument();
  });
});
