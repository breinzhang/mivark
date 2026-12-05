import { useTranslation } from '../shared/i18n/react';
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { TauriEvent } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke, isTauriRuntime, type WorkspaceAction } from '../shared/ipc';
import { isFileError, type DirEntry, type DirListing, type FileError } from '../shared/types';
import { describeFileError } from '../shared/errors';
import { useAppStore } from '../documents/store';

import { ContextMenu, type MenuItem } from './ContextMenu';
import { MoveDestination } from './MoveDestination';
import {
  copyText,
  isMac,
  revealLabelKey,
  revealPath,
  absolutePath,
  isPathWithin,
  parentPath,
  pathName,
  relativePath,
} from '../shared/fileActions';
const imageMarks: Record<string, string> = {
  png: 'M4 13l3-4 3 3 2-2 2 3M11 5h.01',
  jpeg: 'M4 6h8v6H4zM6 9h4M8 7v4',
  webp: 'M4 6l1.5 6L8 8l2.5 4L12 6',
  gif: 'M6 5l6 3.5L6 12z',
  bmp: 'M4 5h3v3H4zM9 5h3v3H9zM4 10h3v3H4zM9 10h3v3H9z',
  svg: 'M4 12l4-7 4 7zM4 12h.01M8 5h.01M12 12h.01',
};

function EntryIcon({ entry, open }: { entry: DirEntry; open: boolean }): React.ReactElement {
  let format = entry.name.split('.').pop()?.toLowerCase() ?? '';
  if (format === 'jpg') format = 'jpeg';
  const image = entry.fileKind === 'image' && Object.hasOwn(imageMarks, format);

  return (
    <>
      {entry.isDir ? (
        <svg
          aria-hidden="true"
          className="explorer-chevron"
          width="11"
          height="11"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4.5 2.5 8 6 4.5 9.5" />
        </svg>
      ) : null}
      <svg
        aria-hidden="true"
        className={image ? 'explorer-image-icon' : 'explorer-entry-icon'}
        data-format={image ? format : undefined}
        data-kind={!image ? (entry.fileKind ?? undefined) : undefined}
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {entry.isDir ? (
          <path d={open ? 'M2 13V3h4l2 2h5v2M2 13l2-6h11l-2 6Z' : 'M2 13V3h4l2 2h6v8Z'} />
        ) : image ? (
          <>
            <rect x="1.5" y="2" width="13" height="12" rx="2" />
            <path d={imageMarks[format]} />
          </>
        ) : entry.fileKind === 'markdown' ? (
          <path d="M1.5 4h13v8h-13zM4 10V6l2 2 2-2v4m3-4v4m-1.5-1.5L11 10l1.5-1.5" />
        ) : entry.fileKind === 'pdf' ? (
          <path d="M3.5 2h6l3 3v9h-9zM9.5 2v3h3M5.5 11l2-3 3 3z" />
        ) : entry.fileKind === 'json' ? (
          <path d="M6 3H5Q4 3 4 4v2l-1 2 1 2v2q0 1 1 1h1m4-10h1q1 0 1 1v2l1 2-1 2v2q0 1-1 1h-1" />
        ) : (
          <path d="M3.5 2h6l3 3v9h-9zM9.5 2v3h3" />
        )}
      </svg>
    </>
  );
}

interface MenuTarget {
  entry: DirEntry;
  parent: string;
  x: number;
  y: number;
}

interface EntryDrag {
  path: string;
  parent: string;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  started: boolean;
}

interface TreeState {
  expanded: ReadonlySet<string>;
  version: number;
  editing: string | null;
  newFolder: string | null;
  selected: string | null;
  pending: boolean;
  reveal: { path: string } | null;
  revealChildren: ReadonlyMap<string, string>;
  dropDirectory: string | null;
  focusRevealed(row: HTMLElement, request: { path: string }): void;
  expand(path: string, open: boolean): void;
  select(path: string): void;
  removeRows(parent: string, paths: ReadonlySet<string>, prune: boolean): void;
  edit(path: string | null): void;
  rename(entry: DirEntry, name: string): Promise<void>;
  showMenu(target: MenuTarget): void;
}

const Tree = createContext<TreeState | null>(null);
const useTree = () => useContext(Tree)!;

const isVisibleEntry = (entry: DirEntry) => entry.isDir || entry.fileKind !== null;

function ancestorPaths(path: string, root: string): string[] {
  const paths: string[] = [];
  for (
    let parent = parentPath(path);
    parent && isPathWithin(parent, root);
    parent = parentPath(parent)
  ) {
    paths.push(parent);
    if (parent === root) break;
  }
  return paths;
}

function getDropDirectory(body: HTMLElement, drag: EntryDrag): string | null {
  const row = document
    .elementFromPoint(drag.x, drag.y)
    ?.closest<HTMLElement>('[data-entry-directory]');
  const directory = row?.dataset.entryPath;
  return directory &&
    body.contains(row) &&
    directory !== drag.parent &&
    !isPathWithin(directory, drag.path)
    ? directory
    : null;
}

function NameInput({ entry }: { entry: DirEntry }): React.ReactElement {
  const t = useTranslation();
  const tree = useTree();
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    field.focus();
    field.select();
  }, []);
  const cancel = tree.edit;
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target !== input.current) cancel(null);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [cancel]);
  return (
    <input
      ref={input}
      className="explorer-rename"
      aria-label={t('projectName')}
      defaultValue={entry.name}
      readOnly={tree.pending}
      onBlur={() => cancel(null)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || tree.pending) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          void tree.rename(entry, event.currentTarget.value);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          tree.edit(null);
          event.currentTarget.closest<HTMLElement>('[role="treeitem"]')?.focus();
        }
      }}
    />
  );
}

function TreeRow({
  entry,
  parent,
  depth,
  root = false,
}: {
  entry: DirEntry;
  parent: string;
  depth: number;
  root?: boolean;
}): React.ReactElement {
  const tree = useTree();
  const groupId = useId();
  const rowRef = useRef<HTMLDivElement>(null);
  const openFile = useAppStore((s) => s.openFromExplorer);
  const doc = useAppStore((s) => s.docs.find((d) => d.file?.path === entry.path));
  const active = useAppStore((s) => doc?.id === s.activeId);
  const open = tree.expanded.has(entry.path);
  const editing = tree.editing === entry.path;
  const selected = tree.selected === entry.path;
  const reveal = tree.reveal?.path === entry.path ? tree.reveal : null;
  const focusRevealed = useEffectEvent(() => {
    if (reveal && rowRef.current) tree.focusRevealed(rowRef.current, reveal);
  });
  useLayoutEffect(() => {
    if (reveal) focusRevealed();
  }, [reveal]);
  useLayoutEffect(() => {
    if (selected && !editing && document.activeElement === document.body) {
      rowRef.current?.focus({ preventScroll: true });
    }
  }, [selected, editing]);
  const openEntry = (pin: boolean) => {
    if (entry.isDir) tree.expand(entry.path, !open);
    else if (entry.fileKind) void openFile(entry.path, pin);
  };
  return (
    <div role="none">
      <div
        ref={rowRef}
        className={`explorer-row ${active ? 'active' : ''} ${doc?.preview ? 'preview' : ''}`}
        style={{ paddingLeft: depth * 14 + 8 }}
        role="treeitem"
        aria-label={entry.name}
        aria-level={depth + 1}
        aria-expanded={entry.isDir ? open : undefined}
        aria-owns={open && entry.isDir ? groupId : undefined}
        aria-selected={selected}
        data-entry-path={entry.path}
        data-entry-parent={root || editing ? undefined : parent}
        data-entry-directory={entry.isDir && !editing ? true : undefined}
        data-drop-target={tree.dropDirectory === entry.path || undefined}
        tabIndex={editing ? -1 : 0}
        title={entry.path}
        onFocus={() => tree.select(entry.path)}
        onClick={(event) => {
          if (editing) return;
          event.currentTarget.focus({ preventScroll: true });
          openEntry(false);
        }}
        onDoubleClick={() => {
          if (!entry.isDir && !editing) openEntry(true);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          if (editing) return;
          event.currentTarget.focus({ preventScroll: true });
          tree.showMenu({ entry, parent, x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (editing || event.metaKey || event.ctrlKey || event.altKey) return;
          if (!root && (event.key === 'F2' || (isMac && event.key === 'Enter'))) {
            event.preventDefault();
            tree.edit(entry.path);
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openEntry(event.key === 'Enter');
          } else if (entry.isDir && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
            event.preventDefault();
            tree.expand(entry.path, event.key === 'ArrowRight');
          } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            const rows = Array.from(
              event.currentTarget
                .closest('[role="tree"]')!
                .querySelectorAll<HTMLElement>('[role="treeitem"]'),
            );
            rows[rows.indexOf(event.currentTarget) + (event.key === 'ArrowUp' ? -1 : 1)]?.focus();
          } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            tree.showMenu({ entry, parent, x: bounds.left + 16, y: bounds.bottom });
          }
        }}
      >
        <EntryIcon entry={entry} open={open} />
        {editing ? (
          <NameInput entry={entry} />
        ) : (
          <span className="explorer-name">{entry.name}</span>
        )}
      </div>
      {entry.isDir && open ? (
        <div
          id={groupId}
          className="explorer-group"
          data-active={selected || undefined}
          style={{ '--explorer-indent-guide': `${depth * 14 + 16}px` } as CSSProperties}
          role="group"
          aria-label={entry.name}
        >
          <DirectoryListing path={entry.path} depth={depth + 1} />
        </div>
      ) : null}
    </div>
  );
}

function DirectoryListing({ path, depth }: { path: string; depth: number }): React.ReactElement {
  const t = useTranslation();
  const { version, editing, newFolder, removeRows, revealChildren } = useTree();
  const revealChild = revealChildren.get(path);
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<FileError | string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const updateListing = useEffectEvent(
    (next: DirListing | null, failure: FileError | string | null) => {
      if (listing) {
        const remaining = new Set(next?.entries.filter(isVisibleEntry).map((entry) => entry.path));
        const removed = new Set(
          listing.entries
            .filter((entry) => isVisibleEntry(entry) && !remaining.has(entry.path))
            .map((entry) => entry.path),
        );
        if (removed.size) removeRows(path, removed, next !== null);
      }
      setListing(next);
      setError(failure);
    },
  );

  useEffect(() => {
    let cancelled = false;
    void invoke('list_directory', { path, revealChild })
      .then((result) => {
        if (!cancelled) updateListing(result, null);
      })
      .catch((reason: unknown) => {
        if (!cancelled) updateListing(null, isFileError(reason) ? reason : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [path, attempt, version, revealChild]);

  if (error !== null) {
    return (
      <div className="explorer-message explorer-error" role="alert">
        <strong>{t('folderReadError')}</strong>
        <span>{typeof error === 'string' ? error : describeFileError(error)}</span>
        <button
          type="button"
          onClick={() => {
            setError(null);
            setAttempt((value) => value + 1);
          }}
        >
          {t('retry')}
        </button>
      </div>
    );
  }
  if (!listing)
    return (
      <div className="explorer-message muted" role="status">
        {t('loading')}
      </div>
    );
  // A new empty folder needs a row long enough for the inline rename.
  const draft =
    newFolder &&
    newFolder === editing &&
    parentPath(newFolder) === path &&
    !listing.entries.some((entry) => entry.path === newFolder)
      ? [{ path: newFolder, name: pathName(newFolder), isDir: true, fileKind: null, sizeBytes: 0 }]
      : [];
  return (
    <>
      {[...draft, ...listing.entries].filter(isVisibleEntry).map((entry) => (
        <TreeRow key={entry.path} entry={entry} parent={path} depth={depth} />
      ))}
      {listing.truncated ? (
        <div className="explorer-message muted">{t('explorerLimit')}</div>
      ) : null}
    </>
  );
}

export default function Explorer({ root }: { root: string }): React.ReactElement {
  const t = useTranslation();
  const visible = useAppStore((s) => s.explorerVisible);
  const reveal = useAppStore((s) => s.explorerReveal);
  const movePath = useAppStore((s) => (s.modal?.kind === 'move-entry' ? s.modal.targetPath : null));
  const chooseMoveDestination = useAppStore((s) => s.chooseMoveDestination);
  const resolveModal = useAppStore((s) => s.resolveModal);
  const workspaceAction = useAppStore((s) => s.workspaceAction);
  const openPaths = useAppStore((s) => s.openPaths);
  const addProject = useAppStore((s) => s.addProject);
  const isProject = useAppStore((s) => s.projects.includes(root));
  const pushToast = useAppStore((s) => s.pushToast);
  const [width, setWidth] = useState(240);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set([root]));
  const [selected, setSelected] = useState<string | null>(root);
  const [editing, setEditing] = useState<string | null>(null);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [version, refresh] = useReducer((revision: number) => revision + 1, 0);
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const [clipboard, setClipboard] = useState<{ path: string; cut: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const focusRefresh = useRef<number | undefined>(undefined);
  const body = useRef<HTMLDivElement>(null);
  const entryDrag = useRef<EntryDrag | null>(null);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [dropDirectory, setDropDirectory] = useState<string | null>(null);
  const focusedReveal = useRef<typeof reveal>(null);

  const endEntryDrag = () => {
    entryDrag.current = null;
    setDragging(false);
    setDropDirectory(null);
  };

  useEffect(() => {
    if (!dragging) return;
    const container = body.current!;
    let frame: number;
    let previousTime = performance.now();
    const scroll = (time: number) => {
      const gesture = entryDrag.current;
      if (!gesture) return;
      const { x, y } = gesture;
      const bounds = container.getBoundingClientRect();
      if (bounds.left <= x && x < bounds.right && bounds.top <= y && y < bounds.bottom) {
        const edge = Math.min(32, bounds.height / 3);
        const up = Math.max(0, bounds.top + edge - y);
        const down = Math.max(0, y - bounds.bottom + edge);
        container.scrollTop +=
          (edge ? (down - up) / edge : 0) * Math.min(time - previousTime, 32) * 0.75;
        setDropDirectory(getDropDirectory(container, gesture));
      }
      previousTime = time;
      frame = requestAnimationFrame(scroll);
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      endEntryDrag();
    };
    window.addEventListener('keydown', cancel, true);
    window.addEventListener('blur', endEntryDrag);
    frame = requestAnimationFrame(scroll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', cancel, true);
      window.removeEventListener('blur', endEntryDrag);
    };
  }, [dragging]);

  const [previousReveal, setPreviousReveal] = useState<typeof reveal>(null);
  const revealAncestors = reveal?.root === root ? ancestorPaths(reveal.path, root) : [];
  const revealChildren = new Map<string, string>();
  if (reveal) {
    let child = reveal.path;
    for (const parent of revealAncestors) {
      revealChildren.set(parent, child);
      child = parent;
    }
  }
  if (reveal !== previousReveal) {
    setPreviousReveal(reveal);
    if (reveal?.root === root) {
      setExpanded(new Set([...expanded, ...revealAncestors]));
      refresh();
    }
  }

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const schedule = () => {
      if (disposed) return;
      window.clearTimeout(focusRefresh.current);
      focusRefresh.current = window.setTimeout(refresh, 100);
    };
    window.addEventListener('focus', schedule);
    if (isTauriRuntime()) {
      void getCurrentWindow()
        .listen(TauriEvent.WINDOW_FOCUS, schedule)
        .then((off) => {
          if (disposed) off();
          else unlisten = off;
        })
        .catch(console.error);
    }
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('focus', schedule);
      window.clearTimeout(focusRefresh.current);
    };
  }, [refresh]);

  const resizeDrag = useRef<{ x: number; width: number } | null>(null);
  const aside = useRef<HTMLElement>(null);
  const name = pathName(root);
  const focusEntry = (path: string) => {
    document
      .querySelector<HTMLElement>(`.explorer [data-entry-path="${CSS.escape(path)}"]`)
      ?.focus({ preventScroll: true });
  };
  const showError = (error: unknown) =>
    pushToast(
      isFileError(error)
        ? describeFileError(error)
        : error instanceof Error
          ? error.message
          : String(error),
    );
  const expand = (path: string, open: boolean) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (open) next.add(path);
      else next.delete(path);
      return next;
    });
  const perform = async (
    action: WorkspaceAction,
    onSuccess?: (path: string | null) => void | Promise<void>,
  ) => {
    if (pending) return;
    setPending(true);
    try {
      const path = await workspaceAction(root, action);
      refresh();
      await onSuccess?.(path);
    } catch (error) {
      showError(error);
    } finally {
      setPending(false);
    }
  };
  const relocate = (source: string, destination: string | null) => {
    setExpanded(
      (previous) =>
        new Set(
          [...previous].flatMap((path) => {
            if (!isPathWithin(path, source)) return [path];
            return destination ? [destination + path.slice(source.length)] : [];
          }),
        ),
    );
    setClipboard((previous) =>
      previous && isPathWithin(previous.path, source)
        ? destination
          ? { ...previous, path: destination + previous.path.slice(source.length) }
          : null
        : previous,
    );
  };
  const removeRows = (parent: string, paths: ReadonlySet<string>, prune: boolean) => {
    const branches = [...paths];
    const isRemoved = (path: string) => branches.some((branch) => isPathWithin(path, branch));
    setSelected((path) => (path && isRemoved(path) ? parent : path));
    setEditing((path) => (path && isRemoved(path) ? null : path));
    setTarget((menu) => (menu && isRemoved(menu.entry.path) ? null : menu));
    if (prune) {
      setExpanded((previous) => new Set([...previous].filter((path) => !isRemoved(path))));
    }
  };

  const rename = async (entry: DirEntry, name: string) => {
    if (name === entry.name) {
      setEditing(null);
      focusEntry(entry.path);
      return;
    }
    await perform({ kind: 'rename', path: entry.path, name }, (path) => {
      relocate(entry.path, path);
      setEditing(null);
      setSelected(path);
    });
  };
  const resize = (next: number) =>
    setWidth(Math.max(160, Math.min(580, window.innerWidth - 280, next)));

  const transfer = (path: string, directory: string, cut: boolean, clearClipboard = false) =>
    perform({ kind: 'transfer', path, parent: directory, cut }, (destination) => {
      if (!destination) return;
      if (cut) relocate(path, destination);
      if (clearClipboard) setClipboard(null);
      setExpanded((previous) => new Set([...previous, ...ancestorPaths(destination, root)]));
      setSelected(destination);
    });

  const items: MenuItem[] = [];
  if (target) {
    const { entry, parent } = target;
    const isRoot = entry.path === root;
    const directory = entry.isDir ? entry.path : parent;
    const create = (kind: Extract<WorkspaceAction, { kind: 'create' }>['entry']) =>
      void perform({ kind: 'create', parent: directory, entry: kind }, async (path) => {
        const isCurrentProject = () => {
          const state = useAppStore.getState();
          return (state.explorerReveal?.root ?? state.workspaceDir) === root;
        };
        if (!path || !isCurrentProject()) return;
        if (kind !== 'directory') {
          await openPaths([path], {
            editNewMarkdown: kind === 'markdown',
            canOpen: isCurrentProject,
          });
        }
        if (!isCurrentProject()) return;
        expand(directory, true);
        setSelected(path);
        if (kind === 'directory') setNewFolder(path);
        setEditing(path);
      });
    const paste = () => {
      if (!clipboard) return;
      void transfer(clipboard.path, directory, clipboard.cut, clipboard.cut);
    };
    if (entry.isDir)
      items.push(
        { label: t('newFile'), run: () => create('markdown') },
        { label: t('newJson'), run: () => create('json') },
        { label: t('newFolder'), run: () => create('directory') },
      );
    if (isRoot)
      items.push({
        label: isProject ? t('projectAdded') : t('addProject'),
        disabled: isProject,
        run: () => addProject(root),
      });
    if (!isRoot)
      items.push(
        { label: t('rename'), run: () => setEditing(entry.path) },
        { label: t('moveTo'), run: () => chooseMoveDestination(entry.path) },
        {
          label: t('duplicate'),
          run: () =>
            void perform({ kind: 'transfer', path: entry.path, parent, cut: false }, setSelected),
        },
        { label: t('copy'), run: () => setClipboard({ path: entry.path, cut: false }) },
        { label: t('cut'), run: () => setClipboard({ path: entry.path, cut: true }) },
      );
    items.push(
      { label: t('paste'), disabled: !clipboard, run: paste },
      {
        label: t(revealLabelKey),
        run: () => void revealPath(entry.path).catch(showError),
      },
      {
        label: t('copyRelativePath'),
        run: () => void copyText(relativePath(entry.path, root) ?? entry.name).catch(showError),
      },
      {
        label: t('copyAbsolutePath'),
        run: () => void copyText(absolutePath(entry.path)).catch(showError),
      },
    );
    if (!isRoot)
      items.push({
        label: t('delete'),
        danger: true,
        run: () =>
          void perform({ kind: 'trash', path: entry.path }, () => {
            relocate(entry.path, null);
            setSelected(parent);
            focusEntry(parent);
          }),
      });
  }

  return (
    <aside
      ref={aside}
      className="explorer"
      id="workspace-explorer"
      data-testid="explorer"
      aria-label={t('fileExplorer')}
      hidden={!visible}
      style={{ width }}
    >
      <div
        ref={body}
        className="explorer-body"
        data-dragging={dragging || undefined}
        role="tree"
        aria-label={name}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          suppressClick.current = false;
          if (event.pointerType === 'touch' || event.ctrlKey || pending || entryDrag.current)
            return;
          const row = (event.target as Element).closest<HTMLElement>('[data-entry-parent]');
          const path = row?.dataset.entryPath;
          const parent = row?.dataset.entryParent;
          if (!row || !path || !parent) return;
          row.setPointerCapture(event.pointerId);
          entryDrag.current = {
            path,
            parent,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            x: event.clientX,
            y: event.clientY,
            started: false,
          };
        }}
        onPointerMove={(event) => {
          const gesture = entryDrag.current;
          if (!gesture || gesture.pointerId !== event.pointerId) return;
          gesture.x = event.clientX;
          gesture.y = event.clientY;
          if (!gesture.started) {
            if (Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 5) return;
            gesture.started = true;
            suppressClick.current = true;
            setDragging(true);
          }
          setDropDirectory(getDropDirectory(event.currentTarget, gesture));
        }}
        onPointerUp={(event) => {
          const gesture = entryDrag.current;
          if (!gesture || gesture.pointerId !== event.pointerId) return;
          const directory = gesture.started
            ? getDropDirectory(event.currentTarget, {
                ...gesture,
                x: event.clientX,
                y: event.clientY,
              })
            : null;
          endEntryDrag();
          if (directory) void transfer(gesture.path, directory, true);
        }}
        onLostPointerCapture={(event) => {
          if (entryDrag.current?.pointerId === event.pointerId) endEntryDrag();
        }}
        onClickCapture={(event) => {
          if (suppressClick.current && event.detail) event.stopPropagation();
        }}
        onDoubleClickCapture={(event) => {
          if (suppressClick.current) event.stopPropagation();
        }}
        onContextMenu={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          setTarget({
            entry: { path: root, name, isDir: true, fileKind: null, sizeBytes: 0 },
            parent: root,
            x: event.clientX,
            y: event.clientY,
          });
        }}
      >
        <Tree.Provider
          value={{
            expanded,
            version,
            editing,
            newFolder,
            selected,
            pending,
            reveal,
            revealChildren,
            dropDirectory,
            focusRevealed: (row, request) => {
              if (!reveal || request === focusedReveal.current) return;
              focusedReveal.current = reveal;
              row.focus({ preventScroll: true });
              row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            },
            expand,
            select: setSelected,
            removeRows,
            edit: setEditing,
            rename,
            showMenu: setTarget,
          }}
        >
          <TreeRow
            root
            entry={{ path: root, name, isDir: true, fileKind: null, sizeBytes: 0 }}
            parent={root}
            depth={0}
          />
        </Tree.Provider>
      </div>
      <div
        className="explorer-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('sidebarWidth')}
        aria-valuemin={160}
        aria-valuemax={Math.min(580, window.innerWidth - 280)}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          resizeDrag.current = { x: event.clientX, width: aside.current?.offsetWidth ?? width };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (resizeDrag.current)
            resize(resizeDrag.current.width + event.clientX - resizeDrag.current.x);
        }}
        onLostPointerCapture={() => {
          resizeDrag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          resize(width + (event.key === 'ArrowLeft' ? -16 : 16));
        }}
      />
      {target && !pending ? (
        <ContextMenu
          target={target}
          label={target.entry.name}
          items={items}
          close={(restoreFocus) => {
            setTarget(null);
            if (restoreFocus) focusEntry(target.entry.path);
          }}
        />
      ) : null}
      {movePath ? (
        <MoveDestination
          root={root}
          source={movePath}
          cancel={() => void resolveModal('cancel')}
          move={(directory) => {
            void resolveModal('cancel');
            void transfer(movePath, directory, true);
          }}
        />
      ) : null}
    </aside>
  );
}
