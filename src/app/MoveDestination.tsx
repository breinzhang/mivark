import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { describeFileError } from '../shared/errors';
import {
  absolutePath,
  isPathWithin,
  parentPath,
  pathName,
  relativePath,
} from '../shared/fileActions';
import { useTranslation } from '../shared/i18n/react';
import { useAppStore } from '../documents/store';
import { invoke } from '../shared/ipc';
import { isFileError, type DirEntry } from '../shared/types';
import { Dialog } from './Dialog';

type FolderLoadState =
  | { status: 'loading'; attempt: number }
  | { status: 'loaded'; folders: DirEntry[]; truncated: boolean }
  | { status: 'error'; attempt: number; error: string };

interface VisibleNode {
  path: string;
  name: string;
  parent: string | null;
  depth: number;
  expanded: boolean;
  firstChildPath: string | null;
}

export function computeInitialSelection(root: string, source: string): string {
  const sourceParent = parentPath(source);
  return sourceParent && isPathWithin(sourceParent, root) ? sourceParent : root;
}

export function computeInitialExpanded(root: string, source: string): Set<string> {
  const expanded = new Set<string>([root]);
  const sourceParent = parentPath(source);
  if (!sourceParent || !isPathWithin(sourceParent, root)) return expanded;
  let ancestor = parentPath(sourceParent);
  while (ancestor && isPathWithin(ancestor, root)) {
    expanded.add(ancestor);
    if (ancestor === root) break;
    const next = parentPath(ancestor);
    if (!next || next === ancestor) break;
    ancestor = next;
  }
  return expanded;
}

export function filterMoveTargets(entries: readonly DirEntry[], source: string): DirEntry[] {
  return entries.filter((entry) => entry.isDir && !isPathWithin(entry.path, source));
}

export function formatDestinationPath(root: string, directory: string): string {
  const rootName = pathName(root);
  const rel = relativePath(directory, root);
  if (!rel || rel.startsWith('..')) return absolutePath(directory);
  const endsWithSeparator = rootName.endsWith('/') || rootName.endsWith('\\');
  if (rel === '.') return endsWithSeparator ? rootName : `${rootName}/`;
  return endsWithSeparator ? `${rootName}${rel}` : `${rootName}/${rel}`;
}

function buildVisibleNodes(
  root: string,
  expanded: ReadonlySet<string>,
  cache: Readonly<Record<string, FolderLoadState>>,
): VisibleNode[] {
  const nodes: VisibleNode[] = [];
  const visit = (path: string, name: string, parent: string | null, depth: number) => {
    const isExpanded = expanded.has(path);
    const state = cache[path];
    const children = isExpanded && state?.status === 'loaded' ? state.folders : [];
    nodes.push({
      path,
      name,
      parent,
      depth,
      expanded: isExpanded,
      firstChildPath: children[0]?.path ?? null,
    });
    for (const child of children) {
      visit(child.path, child.name, path, depth + 1);
    }
  };
  visit(root, pathName(root), null, 0);
  return nodes;
}

function FolderBranch({
  path,
  name,
  depth,
  posInSet,
  setSize,
  sourceParent,
  selected,
  activeTabPath,
  expanded,
  cache,
  registerRow,
  onSelect,
  onToggle,
  onRetry,
  onKeyDown,
  nodeMap,
}: {
  path: string;
  name: string;
  depth: number;
  posInSet: number;
  setSize: number;
  sourceParent: string | null;
  selected: string;
  activeTabPath: string;
  expanded: ReadonlySet<string>;
  cache: Readonly<Record<string, FolderLoadState>>;
  registerRow(path: string, element: HTMLDivElement | null): void;
  onSelect(path: string): void;
  onToggle(path: string): void;
  onRetry(path: string): void;
  onKeyDown(event: KeyboardEvent<HTMLDivElement>, node: VisibleNode): void;
  nodeMap: ReadonlyMap<string, VisibleNode>;
}): React.ReactElement {
  const t = useTranslation();
  const groupId = useId();
  const badgeId = useId();
  const open = expanded.has(path);
  const isSelected = selected === path;
  const isCurrentParent = sourceParent === path;
  const isTabStop = activeTabPath === path;
  const state = cache[path];
  const node = nodeMap.get(path)!;

  return (
    <div role="none">
      <div
        ref={(element) => registerRow(path, element)}
        className="move-tree-row"
        style={{ paddingLeft: `${depth * 18 + 6}px` }}
        role="treeitem"
        aria-label={name}
        aria-describedby={isCurrentParent ? badgeId : undefined}
        aria-level={depth + 1}
        aria-posinset={posInSet}
        aria-setsize={setSize}
        aria-expanded={open}
        aria-selected={isSelected}
        aria-owns={open ? groupId : undefined}
        data-folder-path={path}
        data-current-parent={isCurrentParent ? 'true' : undefined}
        data-dialog-autofocus={isTabStop ? '' : undefined}
        tabIndex={isTabStop ? 0 : -1}
        title={absolutePath(path)}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onSelect(path);
        }}
        onDoubleClick={() => {
          onSelect(path);
          onToggle(path);
        }}
        onKeyDown={(event) => onKeyDown(event, node)}
      >
        <span
          className="move-tree-toggle"
          aria-hidden="true"
          data-move-toggle={path}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onToggle(path);
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <svg
            aria-hidden="true"
            className="move-tree-chevron"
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
        </span>
        <svg
          aria-hidden="true"
          className="move-tree-folder-icon"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={open ? 'M2 13V3h4l2 2h5v2M2 13l2-6h11l-2 6Z' : 'M2 13V3h4l2 2h6v8Z'} />
        </svg>
        <span className="move-tree-name">{name}</span>
        {isCurrentParent ? (
          <span id={badgeId} className="move-tree-badge">
            {t('moveCurrentFolder')}
          </span>
        ) : null}
      </div>
      {open ? (
        <div
          id={groupId}
          className="move-tree-group"
          data-active={isSelected ? 'true' : undefined}
          style={{ '--move-indent-guide': `${depth * 18 + 23}px` } as CSSProperties}
          role="group"
          aria-label={name}
        >
          {!state || state.status === 'loading' ? (
            <div className="move-tree-message muted">{t('loading')}</div>
          ) : state.status === 'error' ? (
            <div className="move-tree-message move-tree-error" role="alert">
              <span>{state.error}</span>
              <button type="button" className="move-tree-retry" onClick={() => onRetry(path)}>
                {t('retry')}
              </button>
            </div>
          ) : (
            <>
              {state.folders.map((folder, index) => (
                <FolderBranch
                  key={folder.path}
                  path={folder.path}
                  name={folder.name}
                  depth={depth + 1}
                  posInSet={index + 1}
                  setSize={state.folders.length}
                  sourceParent={sourceParent}
                  selected={selected}
                  activeTabPath={activeTabPath}
                  expanded={expanded}
                  cache={cache}
                  registerRow={registerRow}
                  onSelect={onSelect}
                  onToggle={onToggle}
                  onRetry={onRetry}
                  onKeyDown={onKeyDown}
                  nodeMap={nodeMap}
                />
              ))}
              {state.folders.length === 0 && !state.truncated ? (
                <div className="move-tree-message muted">{t('moveNoSubfolders')}</div>
              ) : null}
              {state.truncated ? (
                <div className="move-tree-message muted">{t('explorerLimit')}</div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function MoveDestinationContent({
  root,
  source,
  showHiddenFiles,
  cancel,
  move,
}: {
  root: string;
  source: string;
  showHiddenFiles: boolean;
  cancel(): void;
  move(directory: string): void;
}): React.ReactElement {
  const t = useTranslation();
  const titleId = useId();
  const sourceParent = parentPath(source);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() =>
    computeInitialExpanded(root, source),
  );
  const [selected, setSelected] = useState<string>(() => computeInitialSelection(root, source));
  const [cache, setCache] = useState<Record<string, FolderLoadState>>(() => {
    const initial: Record<string, FolderLoadState> = {};
    for (const path of computeInitialExpanded(root, source)) {
      initial[path] = { status: 'loading', attempt: 0 };
    }
    return initial;
  });

  const mountedRef = useRef(true);
  const inFlightRef = useRef(new Set<string>());
  const userInteractedRef = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const pending: Array<{ path: string; attempt: number }> = [];
    for (const [path, entry] of Object.entries(cache)) {
      if (entry.status !== 'loading') continue;
      const key = `${entry.attempt}:${path}`;
      if (inFlightRef.current.has(key)) continue;
      inFlightRef.current.add(key);
      pending.push({ path, attempt: entry.attempt });
    }
    for (const { path, attempt } of pending) {
      const key = `${attempt}:${path}`;
      void invoke('list_directory', { path, showHiddenFiles }).then(
        (listing) => {
          inFlightRef.current.delete(key);
          if (!mountedRef.current) return;
          setCache((previous) => {
            const current = previous[path];
            if (!current || current.status !== 'loading' || current.attempt !== attempt) {
              return previous;
            }
            return {
              ...previous,
              [path]: {
                status: 'loaded',
                folders: filterMoveTargets(listing.entries, source),
                truncated: listing.truncated,
              },
            };
          });
        },
        (error: unknown) => {
          inFlightRef.current.delete(key);
          if (!mountedRef.current) return;
          setCache((previous) => {
            const current = previous[path];
            if (!current || current.status !== 'loading' || current.attempt !== attempt) {
              return previous;
            }
            return {
              ...previous,
              [path]: {
                status: 'error',
                attempt,
                error: isFileError(error) ? describeFileError(error) : String(error),
              },
            };
          });
        },
      );
    }
  }, [cache, source, showHiddenFiles]);

  const visibleNodes = useMemo(
    () => buildVisibleNodes(root, expanded, cache),
    [root, expanded, cache],
  );
  const nodeMap = useMemo(
    () => new Map(visibleNodes.map((node) => [node.path, node])),
    [visibleNodes],
  );
  const visibleIndexByPath = useMemo(
    () => new Map(visibleNodes.map((node, index) => [node.path, index])),
    [visibleNodes],
  );

  const activeTabPath = nodeMap.has(selected) ? selected : root;
  const isSameLocation = selected === sourceParent;
  const canMove = !isSameLocation && !isPathWithin(selected, source);

  useEffect(() => {
    if (userInteractedRef.current || selected === root) return;
    const targetRow = rowRefs.current.get(selected);
    if (!targetRow) return;
    targetRow.scrollIntoView?.({ block: 'nearest' });
    if (document.activeElement === rowRefs.current.get(root)) {
      targetRow.focus({ preventScroll: true });
    }
  }, [visibleNodes, selected, root]);

  const registerRow = (path: string, element: HTMLDivElement | null) => {
    if (element) rowRefs.current.set(path, element);
    else rowRefs.current.delete(path);
  };

  const focusRow = (path: string) => {
    const row = rowRefs.current.get(path);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
  };

  const selectFolder = (path: string) => {
    userInteractedRef.current = true;
    setSelected(path);
  };

  const selectAndFocus = (path: string) => {
    selectFolder(path);
    focusRow(path);
  };

  const setFolderExpanded = (path: string, open: boolean) => {
    userInteractedRef.current = true;
    setExpanded((previous) => {
      if (previous.has(path) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(path);
      else next.delete(path);
      return next;
    });
    if (open) {
      setCache((previous) => {
        const existing = previous[path];
        if (existing && existing.status !== 'error') return previous;
        return {
          ...previous,
          [path]: {
            status: 'loading',
            attempt: existing?.status === 'error' ? existing.attempt + 1 : 0,
          },
        };
      });
    } else if (selected !== path && isPathWithin(selected, path)) {
      setSelected(path);
    }
  };

  const toggleFolder = (path: string) => {
    setFolderExpanded(path, !expanded.has(path));
  };

  const retryFolder = (path: string) => {
    userInteractedRef.current = true;
    setCache((previous) => {
      const existing = previous[path];
      const nextAttempt = existing && 'attempt' in existing ? existing.attempt + 1 : 1;
      return {
        ...previous,
        [path]: { status: 'loading', attempt: nextAttempt },
      };
    });
    focusRow(path);
  };

  const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>, node: VisibleNode) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const index = visibleIndexByPath.get(node.path) ?? -1;
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next = visibleNodes[index + 1];
        if (next) selectAndFocus(next.path);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const prev = visibleNodes[index - 1];
        if (prev) selectAndFocus(prev.path);
        break;
      }
      case 'Home': {
        event.preventDefault();
        const first = visibleNodes[0];
        if (first) selectAndFocus(first.path);
        break;
      }
      case 'End': {
        event.preventDefault();
        const last = visibleNodes.at(-1);
        if (last) selectAndFocus(last.path);
        break;
      }
      case 'ArrowRight': {
        event.preventDefault();
        if (!node.expanded) {
          setFolderExpanded(node.path, true);
        } else if (node.firstChildPath) {
          selectAndFocus(node.firstChildPath);
        }
        break;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        if (node.expanded) {
          setFolderExpanded(node.path, false);
        } else if (node.parent) {
          selectAndFocus(node.parent);
        }
        break;
      }
      case ' ': {
        event.preventDefault();
        selectAndFocus(node.path);
        break;
      }
      case 'Enter': {
        event.preventDefault();
        if (canMove) move(selected);
        break;
      }
    }
  };

  const destinationLabel = formatDestinationPath(root, selected);

  return (
    <Dialog className="modal move-destination-modal" labelledBy={titleId} dismiss={cancel}>
      <header className="move-destination-header">
        <h1 id={titleId}>{t('moveEntryTo', { name: pathName(source) })}</h1>
      </header>
      <div className="move-tree" role="tree" aria-label={t('moveDestinationTree')}>
        <FolderBranch
          path={root}
          name={pathName(root)}
          depth={0}
          posInSet={1}
          setSize={1}
          sourceParent={sourceParent}
          selected={selected}
          activeTabPath={activeTabPath}
          expanded={expanded}
          cache={cache}
          registerRow={registerRow}
          onSelect={selectFolder}
          onToggle={toggleFolder}
          onRetry={retryFolder}
          onKeyDown={handleRowKeyDown}
          nodeMap={nodeMap}
        />
      </div>
      <footer className="move-destination-footer">
        <div className="move-destination-preview" aria-live="polite">
          <span className="move-destination-preview-label">{t('moveDestinationLabel')}</span>
          <code className="move-destination-preview-path" title={absolutePath(selected)}>
            {destinationLabel}
          </code>
          {isSameLocation ? (
            <span className="move-destination-preview-hint">{t('moveSameLocationHint')}</span>
          ) : null}
        </div>
        <div className="modal-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={!canMove}
            onClick={() => {
              if (canMove) move(selected);
            }}
          >
            {t('moveHere')}
          </button>
          <button type="button" onClick={cancel}>
            {t('cancel')}
          </button>
        </div>
      </footer>
    </Dialog>
  );
}

export function MoveDestination(props: {
  root: string;
  source: string;
  cancel(): void;
  move(directory: string): void;
}): React.ReactElement {
  const showHiddenFiles = useAppStore((s) => s.prefs.showHiddenFiles);
  return (
    <MoveDestinationContent
      key={`${props.root}\0${props.source}\0${showHiddenFiles}`}
      showHiddenFiles={showHiddenFiles}
      {...props}
    />
  );
}
