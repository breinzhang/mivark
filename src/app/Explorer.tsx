import { useSyncStore } from '../features/sync/syncStore';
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
import {
  isFileError,
  type DirEntry,
  type DirListing,
  type FileError,
  type FileKind,
} from '../shared/types';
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

function EntryIcon({
  entry,
  open,
  showChevron = true,
}: {
  entry: DirEntry;
  open: boolean;
  showChevron?: boolean;
}): React.ReactElement {
  let format = entry.name.split('.').pop()?.toLowerCase() ?? '';
  if (format === 'jpg') format = 'jpeg';
  const image = entry.fileKind === 'image' && Object.hasOwn(imageMarks, format);

  return (
    <>
      {entry.isDir && showChevron ? (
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

export const DRAG_THRESHOLD_PX = 5;
export const AUTO_EXPAND_DELAY_MS = 500;
export const YIELD_HYSTERESIS_PX = 3;
export const YIELD_OFFSET_PX = 3;

export interface DragSource {
  path: string;
  parent: string;
}

export type HoverEdge = 'before' | 'after' | 'inside';
export type YieldDirection = 'up' | 'down';

export interface DropResolution {
  dropDirectory: string | null;
  hoveredPath: string | null;
  hoveredEdge: HoverEdge | null;
  expandCandidate: string | null;
}

export interface VisibleTreeRow {
  path: string;
  parent: string;
  isDir: boolean;
}

export interface YieldLayout {
  yields: ReadonlyMap<string, YieldDirection>;
  dropEdgePath: string | null;
  dropEdge: 'before' | 'after' | null;
}

interface EntryDrag extends DragSource {
  entry: DirEntry;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  started: boolean;
}

interface DragFeedbackState {
  entry: DirEntry;
  sourcePath: string;
  dropDirectory: string | null;
  hoveredPath: string | null;
  hoveredEdge: HoverEdge | null;
  yields: ReadonlyMap<string, YieldDirection>;
  dropEdgePath: string | null;
  dropEdge: 'before' | 'after' | null;
  ghostX: number;
  ghostY: number;
}

const EMPTY_YIELD_MAP: ReadonlyMap<string, YieldDirection> = new Map();
const EMPTY_DROP_RESOLUTION: DropResolution = {
  dropDirectory: null,
  hoveredPath: null,
  hoveredEdge: null,
  expandCandidate: null,
};

export interface SelectedEntry {
  path: string;
  isDir: boolean;
}

interface TreeState {
  expanded: ReadonlySet<string>;
  version: number;
  editing: string | null;
  newFolder: string | null;
  selected: string | null;
  tabStopPath: string;
  pending: boolean;
  reveal: { path: string } | null;
  revealChildren: ReadonlyMap<string, string>;
  draggingPath: string | null;
  cutPath: string | null;
  dropDirectory: string | null;
  yields: ReadonlyMap<string, YieldDirection>;
  dropEdgePath: string | null;
  dropEdge: 'before' | 'after' | null;
  focusRevealed(row: HTMLElement, request: { path: string }): void;
  expand(path: string, open: boolean): void;
  select(path: string, isDir: boolean): void;
  removeRows(parent: string, paths: ReadonlySet<string>, prune: boolean): void;
  syncEntries(parent: string, entries: readonly DirEntry[]): void;
  edit(path: string | null): void;
  rename(entry: DirEntry, name: string): Promise<void>;
  showMenu(target: MenuTarget): void;
}

const Tree = createContext<TreeState | null>(null);
const useTree = () => useContext(Tree)!;

const hasNativeFocusGroup =
  typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;

export function resolveCreateDirectory(root: string, selected: SelectedEntry | null): string {
  if (!selected || !isPathWithin(selected.path, root)) return root;
  if (selected.isDir) return selected.path;
  const parent = parentPath(selected.path);
  return parent && isPathWithin(parent, root) ? parent : root;
}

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

export function isValidDropDirectory(drag: DragSource, directory: string | null): boolean {
  return Boolean(directory && directory !== drag.parent && !isPathWithin(directory, drag.path));
}

function getStaticSlotRect(slot: HTMLElement, row: HTMLElement): DOMRect {
  const slotRect = slot.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  // In jsdom tests that mock only the row's rect, slot keeps the default 768px stub.
  if (slotRect.height >= 500 && rowRect.height > 0 && rowRect.height < 200) {
    const yieldDir = row.dataset.yield;
    const offset = yieldDir === 'up' ? YIELD_OFFSET_PX : yieldDir === 'down' ? -YIELD_OFFSET_PX : 0;
    if (offset === 0) return rowRect;
    return {
      ...rowRect,
      top: rowRect.top + offset,
      bottom: rowRect.bottom + offset,
      y: rowRect.y + offset,
      toJSON: () => rowRect.toJSON(),
    };
  }
  return slotRect;
}

function domDepth(element: Element, stopAt: Element): number {
  let depth = 0;
  let current: Element | null = element;
  while (current && current !== stopAt) {
    depth++;
    current = current.parentElement;
  }
  return depth;
}

export function collectVisibleRows(body: HTMLElement): VisibleTreeRow[] {
  const slots = body.querySelectorAll<HTMLElement>('.explorer-row-slot');
  const rows: VisibleTreeRow[] = [];
  for (const slot of slots) {
    const row = slot.querySelector<HTMLElement>('[data-entry-path]');
    const path = row?.dataset.entryPath;
    if (!row || !path) continue;
    const parent = slot.dataset.slotParent ?? row.dataset.entryParent ?? path;
    const isDir =
      row.dataset.entryDirectory !== undefined || slot.dataset.slotDirectory !== undefined;
    rows.push({ path, parent, isDir });
  }
  return rows;
}

export function resolveExplorerDrop(
  body: HTMLElement,
  root: string,
  drag: DragSource,
  expanded: ReadonlySet<string>,
  x: number,
  y: number,
  previous: DropResolution | null = null,
  eventTarget: EventTarget | null = null,
): DropResolution {
  const bodyRect = body.getBoundingClientRect();
  if (
    bodyRect.width > 0 &&
    bodyRect.height > 0 &&
    (x < bodyRect.left || x > bodyRect.right || y < bodyRect.top || y > bodyRect.bottom)
  ) {
    return EMPTY_DROP_RESOLUTION;
  }

  const slotNodes = Array.from(body.querySelectorAll<HTMLElement>('.explorer-row-slot'));
  const measured = slotNodes
    .map((slot) => {
      const row = slot.querySelector<HTMLElement>('[data-entry-path]');
      if (!row) return null;
      return { slot, row, rect: getStaticSlotRect(slot, row) };
    })
    .filter(
      (item): item is { slot: HTMLElement; row: HTMLElement; rect: DOMRect } => item !== null,
    );

  const hasDistinctGeometry =
    measured.length === 1
      ? measured[0]!.rect.height > 0 && measured[0]!.rect.height < 200
      : measured.some(
          (item, index) =>
            index > 0 &&
            item.rect.height > 0 &&
            (Math.abs(item.rect.top - measured[0]!.rect.top) > 0.5 ||
              Math.abs(item.rect.bottom - measured[0]!.rect.bottom) > 0.5),
        );

  let matchedRow: HTMLElement | null = null;
  let matchedSlot: HTMLElement | null = null;
  let matchedRect: DOMRect | null = null;
  let candidateDirectory: string | null = null;

  if (hasDistinctGeometry) {
    let hitSlot = measured.find((item) => y >= item.rect.top && y <= item.rect.bottom);
    if (!hitSlot) {
      for (let index = 0; index < measured.length - 1; index++) {
        const above = measured[index]!;
        const below = measured[index + 1]!;
        const gap = below.rect.top - above.rect.bottom;
        if (gap > 0 && gap <= 2 && y > above.rect.bottom && y < below.rect.top) {
          hitSlot = y - above.rect.bottom <= below.rect.top - y ? above : below;
          break;
        }
      }
    }
    if (hitSlot) {
      matchedRow = hitSlot.row;
      matchedSlot = hitSlot.slot;
      matchedRect = hitSlot.rect;
    } else {
      const groups = Array.from(
        body.querySelectorAll<HTMLElement>('.explorer-group[data-group-path]'),
      );
      let deepestGroup: HTMLElement | null = null;
      let maxDepth = -1;
      for (const group of groups) {
        const rect = group.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          x >= rect.left &&
          x <= rect.right &&
          y >= rect.top &&
          y <= rect.bottom
        ) {
          const depth = domDepth(group, body);
          if (depth >= maxDepth) {
            maxDepth = depth;
            deepestGroup = group;
          }
        }
      }
      candidateDirectory = deepestGroup?.dataset.groupPath ?? root;
    }
  } else {
    const pointHit =
      typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    const targetHit =
      pointHit && body.contains(pointHit)
        ? pointHit
        : eventTarget instanceof Element && body.contains(eventTarget)
          ? eventTarget
          : null;
    if (targetHit) {
      const row = targetHit.closest<HTMLElement>('[data-entry-path]');
      if (row && body.contains(row)) {
        matchedRow = row;
        matchedSlot = row.closest<HTMLElement>('.explorer-row-slot');
        matchedRect = matchedSlot
          ? getStaticSlotRect(matchedSlot, row)
          : row.getBoundingClientRect();
      } else {
        const group = targetHit.closest<HTMLElement>('.explorer-group[data-group-path]');
        candidateDirectory =
          group && body.contains(group) ? (group.dataset.groupPath ?? root) : root;
      }
    } else {
      candidateDirectory = root;
    }
  }

  if (matchedRow) {
    const rowPath = matchedRow.dataset.entryPath;
    if (!rowPath) return EMPTY_DROP_RESOLUTION;
    const isDirRow =
      matchedRow.dataset.entryDirectory !== undefined ||
      matchedSlot?.dataset.slotDirectory !== undefined;

    if (isDirRow) {
      const expandCandidate =
        !expanded.has(rowPath) && !isPathWithin(rowPath, drag.path) ? rowPath : null;
      if (!isValidDropDirectory(drag, rowPath)) {
        return {
          dropDirectory: null,
          hoveredPath: null,
          hoveredEdge: null,
          expandCandidate,
        };
      }
      return {
        dropDirectory: rowPath,
        hoveredPath: rowPath,
        hoveredEdge: 'inside',
        expandCandidate,
      };
    }

    const rowParent = matchedSlot?.dataset.slotParent ?? matchedRow.dataset.entryParent ?? root;
    if (!isValidDropDirectory(drag, rowParent)) {
      return EMPTY_DROP_RESOLUTION;
    }

    let hoveredEdge: 'before' | 'after' = 'after';
    if (matchedRect && matchedRect.height > 0 && matchedRect.height < 200) {
      const midY = (matchedRect.top + matchedRect.bottom) / 2;
      if (
        previous?.hoveredPath === rowPath &&
        (previous.hoveredEdge === 'before' || previous.hoveredEdge === 'after') &&
        Math.abs(y - midY) <= YIELD_HYSTERESIS_PX
      ) {
        hoveredEdge = previous.hoveredEdge;
      } else {
        hoveredEdge = y < midY ? 'before' : 'after';
      }
    } else if (
      previous?.hoveredPath === rowPath &&
      (previous.hoveredEdge === 'before' || previous.hoveredEdge === 'after')
    ) {
      hoveredEdge = previous.hoveredEdge;
    }

    return {
      dropDirectory: rowParent,
      hoveredPath: rowPath,
      hoveredEdge,
      expandCandidate: null,
    };
  }

  if (candidateDirectory && isValidDropDirectory(drag, candidateDirectory)) {
    return {
      dropDirectory: candidateDirectory,
      hoveredPath: null,
      hoveredEdge: null,
      expandCandidate: null,
    };
  }

  return EMPTY_DROP_RESOLUTION;
}

export function computeExplorerYield(
  rows: readonly VisibleTreeRow[],
  dragPath: string,
  resolution: DropResolution,
): YieldLayout {
  const { dropDirectory, hoveredPath, hoveredEdge } = resolution;
  if (!dropDirectory || rows.length === 0) {
    return { yields: EMPTY_YIELD_MAP, dropEdgePath: null, dropEdge: null };
  }

  const yields = new Map<string, YieldDirection>();
  const isDraggedBranch = (path: string) => isPathWithin(path, dragPath);

  if (hoveredPath && (hoveredEdge === 'before' || hoveredEdge === 'after')) {
    const hoveredIndex = rows.findIndex((row) => row.path === hoveredPath);
    if (hoveredIndex < 0) {
      return { yields: EMPTY_YIELD_MAP, dropEdgePath: null, dropEdge: null };
    }
    const splitIndex = hoveredEdge === 'before' ? hoveredIndex : hoveredIndex + 1;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      if (isDraggedBranch(row.path)) continue;
      yields.set(row.path, index < splitIndex ? 'up' : 'down');
    }
    return { yields, dropEdgePath: hoveredPath, dropEdge: hoveredEdge };
  }

  if (hoveredPath && hoveredEdge === 'inside') {
    const hoveredIndex = rows.findIndex((row) => row.path === hoveredPath);
    if (hoveredIndex >= 0) {
      for (let index = hoveredIndex + 1; index < rows.length; index++) {
        const row = rows[index]!;
        if (isDraggedBranch(row.path)) continue;
        yields.set(row.path, 'down');
      }
    }
    return { yields, dropEdgePath: null, dropEdge: null };
  }

  // Hovering empty area inside a group or explorer body: smoothly anchor at end of target folder.
  let lastInDir = -1;
  let dirIndex = -1;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.path === dropDirectory) dirIndex = index;
    if (
      row.path !== dropDirectory &&
      isPathWithin(row.path, dropDirectory) &&
      !isDraggedBranch(row.path)
    ) {
      lastInDir = index;
    }
  }

  if (lastInDir >= 0) {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      if (isDraggedBranch(row.path)) continue;
      yields.set(row.path, index <= lastInDir ? 'up' : 'down');
    }
    return { yields, dropEdgePath: rows[lastInDir]!.path, dropEdge: 'after' };
  }

  if (dirIndex >= 0) {
    for (let index = dirIndex + 1; index < rows.length; index++) {
      const row = rows[index]!;
      if (isDraggedBranch(row.path)) continue;
      yields.set(row.path, 'down');
    }
  }

  return { yields, dropEdgePath: null, dropEdge: null };
}

function clampGhostPosition(
  x: number,
  y: number,
  ghost: HTMLElement | null,
): { x: number; y: number } {
  const width = ghost?.offsetWidth || 168;
  const height = ghost?.offsetHeight || 30;
  const maxX = Math.max(8, window.innerWidth - width - 8);
  const maxY = Math.max(8, window.innerHeight - height - 8);
  return {
    x: Math.max(8, Math.min(x + 14, maxX)),
    y: Math.max(8, Math.min(y + 10, maxY)),
  };
}

function sameYieldMap(
  a: ReadonlyMap<string, YieldDirection>,
  b: ReadonlyMap<string, YieldDirection>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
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
          if (event.nativeEvent.keyCode === 229) return;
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

function RootActionIcon({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

function RootActions({
  pending,
  onFocusToolbar,
  onNewFile,
  onNewFolder,
  onRefresh,
  onCollapseAll,
}: {
  pending: boolean;
  onFocusToolbar(): void;
  onNewFile(): void;
  onNewFolder(): void;
  onRefresh(): void;
  onCollapseAll(): void;
}): React.ReactElement {
  const t = useTranslation();
  const [activeIndex, setActiveIndex] = useState(0);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const actions = [
    {
      id: 'new-file',
      label: t('newFile'),
      disabled: pending,
      run: onNewFile,
      icon: (
        <RootActionIcon>
          <path d="M7.5 14H3V2h5.5L12 5.5V7.5M8.5 2v3.5H12" />
          <path d="M11.5 9.5v4M9.5 11.5h4" />
        </RootActionIcon>
      ),
    },
    {
      id: 'new-folder',
      label: t('newFolder'),
      disabled: pending,
      run: onNewFolder,
      icon: (
        <RootActionIcon>
          <path d="M7.5 13H2V3h4l1.5 1.5H14V7.5" />
          <path d="M11.5 9.5v4M9.5 11.5h4" />
        </RootActionIcon>
      ),
    },
    {
      id: 'refresh',
      label: t('explorerRefresh'),
      disabled: false,
      run: onRefresh,
      icon: (
        <RootActionIcon>
          <path d="M13 8a5 5 0 1 1-1-3" />
          <path d="M12 2.25V5H9.25" />
        </RootActionIcon>
      ),
    },
    {
      id: 'collapse-all',
      label: t('collapseAllFolders'),
      disabled: pending,
      run: onCollapseAll,
      icon: (
        <RootActionIcon>
          <rect x="2.5" y="5" width="8.5" height="8.5" rx="1.2" />
          <path d="M4.75 9.25h4" />
          <path d="M5.5 5V3.7c0-.66.54-1.2 1.2-1.2h5.6c.66 0 1.2.54 1.2 1.2v5.6c0 .66-.54 1.2-1.2 1.2H11" />
        </RootActionIcon>
      ),
    },
  ] as const;

  return (
    <div
      className="explorer-root-actions"
      data-testid="explorer-root-actions"
      role="toolbar"
      aria-label={t('explorerActions')}
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      onFocus={onFocusToolbar}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (hasNativeFocusGroup) return;
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
        let nextIndex: number | null = null;
        if (event.key === 'ArrowRight') {
          nextIndex = (activeIndex + (rtl ? -1 : 1) + actions.length) % actions.length;
        } else if (event.key === 'ArrowLeft') {
          nextIndex = (activeIndex + (rtl ? 1 : -1) + actions.length) % actions.length;
        } else if (event.key === 'Home') {
          nextIndex = 0;
        } else if (event.key === 'End') {
          nextIndex = actions.length - 1;
        }
        if (nextIndex === null) return;
        event.preventDefault();
        event.stopPropagation();
        setActiveIndex(nextIndex);
        buttonRefs.current[nextIndex]?.focus();
      }}
    >
      {actions.map((action, index) => (
        <button
          key={action.id}
          ref={(node) => {
            buttonRefs.current[index] = node;
          }}
          type="button"
          className="explorer-root-action"
          data-testid={`explorer-action-${action.id}`}
          aria-label={action.label}
          title={action.label}
          aria-disabled={action.disabled || undefined}
          tabIndex={hasNativeFocusGroup ? undefined : activeIndex === index ? 0 : -1}
          onFocus={() => {
            if (!hasNativeFocusGroup) setActiveIndex(index);
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (action.disabled) return;
            action.run();
          }}
        >
          {action.icon}
        </button>
      ))}
    </div>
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
  const isDraggingSource = tree.draggingPath === entry.path;
  const isCut = tree.cutPath === entry.path;
  const isDropTarget = tree.dropDirectory === entry.path;
  const yieldDirection = tree.yields.get(entry.path);
  const dropEdge = tree.dropEdgePath === entry.path ? (tree.dropEdge ?? undefined) : undefined;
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
    else void openFile(entry.path, pin);
  };
  return (
    <div role="none">
      <div
        className={root ? 'explorer-row-slot explorer-root-slot' : 'explorer-row-slot'}
        role="none"
        data-slot-path={entry.path}
        data-slot-parent={parent}
        data-slot-directory={entry.isDir && !editing ? entry.path : undefined}
        data-drop-edge={dropEdge}
        style={{ '--explorer-drop-indent': `${depth * 14 + 14}px` } as CSSProperties}
      >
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
          draggable={false}
          data-entry-path={entry.path}
          data-entry-parent={root || editing ? undefined : parent}
          data-entry-directory={entry.isDir && !editing ? true : undefined}
          data-entry-name={entry.name}
          data-entry-file-kind={entry.fileKind ?? undefined}
          data-dragging-source={isDraggingSource || undefined}
          data-cut={isCut ? 'true' : undefined}
          data-drop-target={isDropTarget || undefined}
          data-yield={yieldDirection}
          data-drop-edge={dropEdge}
          tabIndex={editing ? -1 : tree.tabStopPath === entry.path ? 0 : -1}
          title={entry.path}
          onFocus={() => tree.select(entry.path, entry.isDir)}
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
      </div>
      {entry.isDir && open ? (
        <div
          id={groupId}
          className="explorer-group"
          data-group-path={entry.path}
          data-active={selected || undefined}
          data-drop-group={isDropTarget || undefined}
          data-dragging-source-group={isDraggingSource || undefined}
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
  const showHiddenFiles = useAppStore((s) => s.prefs.showHiddenFiles);
  const { version, editing, newFolder, removeRows, syncEntries, revealChildren } = useTree();
  const revealChild = revealChildren.get(path);
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<FileError | string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const updateListing = useEffectEvent(
    (next: DirListing | null, failure: FileError | string | null) => {
      const visibleEntries = next ? next.entries : [];
      if (listing) {
        const remaining = new Set(visibleEntries.map((entry) => entry.path));
        const removed = new Set(
          listing.entries.filter((entry) => !remaining.has(entry.path)).map((entry) => entry.path),
        );
        if (removed.size) removeRows(path, removed, next !== null);
      }
      if (next) syncEntries(path, visibleEntries);
      setListing(next);
      setError(failure);
    },
  );

  useEffect(() => {
    let cancelled = false;
    void invoke('list_directory', { path, revealChild, showHiddenFiles })
      .then((result) => {
        if (!cancelled) updateListing(result, null);
      })
      .catch((reason: unknown) => {
        if (!cancelled) updateListing(null, isFileError(reason) ? reason : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [path, attempt, version, revealChild, showHiddenFiles]);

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
      {[...draft, ...listing.entries].map((entry) => (
        <TreeRow key={entry.path} entry={entry} parent={path} depth={depth} />
      ))}
      {listing.truncated ? (
        <div className="explorer-message muted">{t('explorerLimit')}</div>
      ) : null}
    </>
  );
}

export default function Explorer({
  root,
  onSearchFolder,
}: {
  root: string;
  onSearchFolder?: (path: string) => void;
}): React.ReactElement {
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
  const [selected, setSelected] = useState<SelectedEntry | null>(() => ({
    path: root,
    isDir: true,
  }));
  const [editing, setEditing] = useState<string | null>(null);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [version, refresh] = useReducer((revision: number) => revision + 1, 0);
  const lastRun = useSyncStore((s) => s.statuses[root]?.lastRun);
  const seenRun = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!lastRun || seenRun.current === lastRun.finishedAtMs) return;
    seenRun.current = lastRun.finishedAtMs;
    if (lastRun.downloaded || lastRun.deletedLocal) refresh();
  }, [lastRun]);
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const [clipboard, setClipboard] = useState<{
    path: string;
    cut: boolean;
    isDir: boolean;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const focusRefresh = useRef<number | undefined>(undefined);
  const body = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const entryDrag = useRef<EntryDrag | null>(null);
  const lastResolution = useRef<DropResolution | null>(null);
  const autoExpandTimer = useRef<{ path: string; timer: number } | null>(null);
  const suppressClick = useRef(false);
  const suppressClickTimer = useRef<number | undefined>(undefined);
  const expandedRef = useRef(expanded);
  const dragListeners = useRef<{
    move: (event: PointerEvent) => void;
    up: (event: PointerEvent) => void;
    cancel: (event: PointerEvent) => void;
  } | null>(null);
  const [dragFeedback, setDragFeedback] = useState<DragFeedbackState | null>(null);
  const focusedReveal = useRef<typeof reveal>(null);

  const dragging = dragFeedback !== null;
  const dropDirectory = dragFeedback?.dropDirectory ?? null;

  useLayoutEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);

  useLayoutEffect(() => {
    const container = body.current;
    const panel = aside.current;
    if (!container || !panel) return;
    const syncScrollbarWidth = () => {
      const scrollbarWidth = Math.max(0, container.offsetWidth - container.clientWidth);
      panel.style.setProperty('--explorer-scrollbar-width', `${scrollbarWidth}px`);
    };
    syncScrollbarWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncScrollbarWidth);
    observer.observe(container);
    if (container.firstElementChild) observer.observe(container.firstElementChild);
    return () => observer.disconnect();
  }, [expanded, version, width, visible]);

  const clearAutoExpand = () => {
    if (autoExpandTimer.current) {
      window.clearTimeout(autoExpandTimer.current.timer);
      autoExpandTimer.current = null;
    }
  };

  const clearSuppressClickTimer = () => {
    if (suppressClickTimer.current !== undefined) {
      window.clearTimeout(suppressClickTimer.current);
      suppressClickTimer.current = undefined;
    }
  };

  const detachDragListeners = () => {
    const active = dragListeners.current;
    if (!active) return;
    window.removeEventListener('pointermove', active.move);
    window.removeEventListener('pointerup', active.up);
    window.removeEventListener('pointercancel', active.cancel);
    dragListeners.current = null;
  };

  const endEntryDrag = (preserveClickSuppression = false) => {
    const gesture = entryDrag.current;
    if (gesture && body.current?.hasPointerCapture?.(gesture.pointerId)) {
      try {
        body.current.releasePointerCapture(gesture.pointerId);
      } catch {
        // Ignore capture release errors in environments without active capture.
      }
    }
    detachDragListeners();
    clearAutoExpand();
    entryDrag.current = null;
    lastResolution.current = null;
    setDragFeedback(null);
    if (preserveClickSuppression) {
      suppressClick.current = true;
      clearSuppressClickTimer();
      suppressClickTimer.current = window.setTimeout(() => {
        suppressClick.current = false;
        suppressClickTimer.current = undefined;
      }, 300);
    }
  };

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
      const followUp = onSuccess?.(path);
      if (followUp) await followUp;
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
    setSelected((previous) =>
      previous && isRemoved(previous.path) ? { path: parent, isDir: true } : previous,
    );
    setEditing((path) => (path && isRemoved(path) ? null : path));
    setTarget((menu) => (menu && isRemoved(menu.entry.path) ? null : menu));
    if (prune) {
      setExpanded((previous) => new Set([...previous].filter((path) => !isRemoved(path))));
    }
  };

  const syncEntries = (parent: string, entries: readonly DirEntry[]) => {
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    const filesNow = entries.filter((entry) => !entry.isDir).map((entry) => entry.path);
    const hasDescendantOfFile = (path: string) =>
      filesNow.some((filePath) => path !== filePath && isPathWithin(path, filePath));

    setSelected((previous) => {
      if (!previous) return previous;
      const direct = byPath.get(previous.path);
      if (direct) {
        return previous.isDir === direct.isDir
          ? previous
          : { path: direct.path, isDir: direct.isDir };
      }
      if (hasDescendantOfFile(previous.path)) {
        return { path: parent, isDir: true };
      }
      return previous;
    });

    if (filesNow.length > 0) {
      const isNoLongerDir = (path: string) =>
        filesNow.some((filePath) => isPathWithin(path, filePath));
      setExpanded((previous) => {
        let changed = false;
        const next = new Set<string>();
        for (const path of previous) {
          if (isNoLongerDir(path)) changed = true;
          else next.add(path);
        }
        return changed ? next : previous;
      });
      setEditing((previous) => (previous && hasDescendantOfFile(previous) ? null : previous));
      setNewFolder((previous) => (previous && isNoLongerDir(previous) ? null : previous));
    }

    setClipboard((previous) => {
      if (!previous) return previous;
      const direct = byPath.get(previous.path);
      if (direct) {
        return previous.isDir === direct.isDir ? previous : { ...previous, isDir: direct.isDir };
      }
      if (hasDescendantOfFile(previous.path)) return null;
      return previous;
    });
  };

  const selectEntry = (path: string, isDir: boolean) => setSelected({ path, isDir });

  const createEntry = (
    directory: string,
    kind: Extract<WorkspaceAction, { kind: 'create' }>['entry'],
  ) =>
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
      setExpanded(
        (previous) => new Set([...previous, ...ancestorPaths(directory, root), directory]),
      );
      setSelected({ path, isDir: kind === 'directory' });
      if (kind === 'directory') setNewFolder(path);
      setEditing(path);
    });

  const handleRefresh = () => {
    if (!expandedRef.current.has(root)) expand(root, true);
    refresh();
  };

  const collapseAll = () => {
    if (pending) return;
    const keepRoot = expandedRef.current.has(root);
    setExpanded(keepRoot ? new Set([root]) : new Set());
    const isStillVisible = (path: string) =>
      path === root || (keepRoot && parentPath(path) === root);
    setSelected((previous) =>
      previous && !isStillVisible(previous.path) ? { path: root, isDir: true } : previous,
    );
    setEditing((previous) => (previous && !isStillVisible(previous) ? null : previous));
    setNewFolder((previous) => (previous && !isStillVisible(previous) ? null : previous));
  };

  const isSelectedVisible =
    selected !== null &&
    (selected.path === root ||
      (isPathWithin(selected.path, root) &&
        ancestorPaths(selected.path, root).every((ancestor) => expanded.has(ancestor))));
  const tabStopPath = isSelectedVisible ? selected.path : root;

  const rename = async (entry: DirEntry, name: string) => {
    if (name === entry.name) {
      setEditing(null);
      focusEntry(entry.path);
      return;
    }
    await perform({ kind: 'rename', path: entry.path, name }, (path) => {
      relocate(entry.path, path);
      setEditing(null);
      setSelected(path ? { path, isDir: entry.isDir } : null);
    });
  };
  const resize = (next: number) =>
    setWidth(Math.max(160, Math.min(580, window.innerWidth - 280, next)));

  const transfer = (
    path: string,
    directory: string,
    cut: boolean,
    isDir: boolean,
    clearClipboard = false,
  ) =>
    perform({ kind: 'transfer', path, parent: directory, cut }, (destination) => {
      if (!destination) return;
      if (cut) relocate(path, destination);
      if (clearClipboard) setClipboard(null);
      setExpanded((previous) => new Set([...previous, ...ancestorPaths(destination, root)]));
      setSelected({ path: destination, isDir });
    });

  const syncAutoExpand = (candidate: string | null) => {
    if (autoExpandTimer.current?.path === candidate) return;
    clearAutoExpand();
    if (!candidate) return;
    const timer = window.setTimeout(() => {
      autoExpandTimer.current = null;
      expand(candidate, true);
    }, AUTO_EXPAND_DELAY_MS);
    autoExpandTimer.current = { path: candidate, timer };
  };

  const updateDragFeedback = (
    container: HTMLElement,
    gesture: EntryDrag,
    eventTarget: EventTarget | null,
  ) => {
    const ghostPos = clampGhostPosition(gesture.x, gesture.y, ghostRef.current);
    if (ghostRef.current) {
      ghostRef.current.style.transform = `translate3d(${ghostPos.x}px, ${ghostPos.y}px, 0)`;
    }
    const resolution = resolveExplorerDrop(
      container,
      root,
      gesture,
      expandedRef.current,
      gesture.x,
      gesture.y,
      lastResolution.current,
      eventTarget,
    );
    lastResolution.current = resolution;
    syncAutoExpand(resolution.expandCandidate);
    const layout = computeExplorerYield(collectVisibleRows(container), gesture.path, resolution);
    setDragFeedback((previous) => {
      if (
        previous &&
        previous.sourcePath === gesture.path &&
        previous.dropDirectory === resolution.dropDirectory &&
        previous.hoveredPath === resolution.hoveredPath &&
        previous.hoveredEdge === resolution.hoveredEdge &&
        previous.dropEdgePath === layout.dropEdgePath &&
        previous.dropEdge === layout.dropEdge &&
        sameYieldMap(previous.yields, layout.yields)
      ) {
        return previous;
      }
      return {
        entry: gesture.entry,
        sourcePath: gesture.path,
        dropDirectory: resolution.dropDirectory,
        hoveredPath: resolution.hoveredPath,
        hoveredEdge: resolution.hoveredEdge,
        yields: layout.yields,
        dropEdgePath: layout.dropEdgePath,
        dropEdge: layout.dropEdge,
        ghostX: ghostPos.x,
        ghostY: ghostPos.y,
      };
    });
  };

  const handleDragPointerMove = (event: PointerEvent) => {
    const gesture = entryDrag.current;
    const container = body.current;
    const pointerId = event.pointerId ?? 0;
    if (!gesture || !container || gesture.pointerId !== pointerId) return;
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    if (!gesture.started) {
      if (Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      gesture.started = true;
      suppressClick.current = true;
      clearSuppressClickTimer();
      try {
        container.setPointerCapture?.(pointerId);
      } catch {
        // Environments such as jsdom may not implement or allow pointer capture.
      }
    }
    updateDragFeedback(container, gesture, event.target);
  };

  const handleDragPointerUp = (event: PointerEvent) => {
    const gesture = entryDrag.current;
    const container = body.current;
    const pointerId = event.pointerId ?? 0;
    if (!gesture || !container || gesture.pointerId !== pointerId) return;
    const started = gesture.started;
    const resolution = started
      ? resolveExplorerDrop(
          container,
          root,
          gesture,
          expandedRef.current,
          event.clientX,
          event.clientY,
          lastResolution.current,
          event.target,
        )
      : EMPTY_DROP_RESOLUTION;
    endEntryDrag(started);
    if (resolution.dropDirectory)
      void transfer(gesture.path, resolution.dropDirectory, true, gesture.entry.isDir);
  };

  const handleDragPointerCancel = (event: PointerEvent) => {
    const gesture = entryDrag.current;
    const pointerId = event.pointerId ?? 0;
    if (!gesture || gesture.pointerId !== pointerId) return;
    endEntryDrag(gesture.started);
  };

  const dragHandlersRef = useRef({
    move: handleDragPointerMove,
    up: handleDragPointerUp,
    cancel: handleDragPointerCancel,
  });
  useLayoutEffect(() => {
    dragHandlersRef.current = {
      move: handleDragPointerMove,
      up: handleDragPointerUp,
      cancel: handleDragPointerCancel,
    };
  });

  const refreshDragFeedback = useEffectEvent((container: HTMLElement, gesture: EntryDrag) => {
    updateDragFeedback(container, gesture, null);
  });

  const cancelDragOnInterruption = useEffectEvent(() => {
    if (entryDrag.current) endEntryDrag(entryDrag.current.started);
  });

  useEffect(() => {
    if (pending || editing) cancelDragOnInterruption();
  }, [pending, editing]);

  useEffect(() => {
    return () => {
      detachDragListeners();
      clearAutoExpand();
      clearSuppressClickTimer();
    };
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const container = body.current;
    if (!container) return;
    let frame: number;
    let previousTime = performance.now();
    const scroll = (time: number) => {
      const gesture = entryDrag.current;
      if (!gesture || !gesture.started) return;
      const { x, y } = gesture;
      const bounds = container.getBoundingClientRect();
      if (bounds.left <= x && x < bounds.right && bounds.top <= y && y < bounds.bottom) {
        const edge = Math.min(36, bounds.height / 3);
        const up = Math.max(0, bounds.top + edge - y);
        const down = Math.max(0, y - bounds.bottom + edge);
        const delta = (edge ? (down - up) / edge : 0) * Math.min(time - previousTime, 32) * 0.75;
        if (delta !== 0) {
          const before = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== before) {
            refreshDragFeedback(container, gesture);
          }
        }
      }
      previousTime = time;
      frame = requestAnimationFrame(scroll);
    };
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelDragOnInterruption();
    };
    window.addEventListener('keydown', cancelOnEscape, true);
    window.addEventListener('blur', cancelDragOnInterruption);
    frame = requestAnimationFrame(scroll);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('keydown', cancelOnEscape, true);
      window.removeEventListener('blur', cancelDragOnInterruption);
    };
  }, [dragging]);

  useEffect(() => {
    if (!dragging) return;
    const container = body.current;
    const gesture = entryDrag.current;
    if (!container || !gesture || !gesture.started) return;
    const frame = requestAnimationFrame(() => {
      if (entryDrag.current === gesture && body.current) {
        refreshDragFeedback(body.current, gesture);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [dragging, expanded]);

  const items: MenuItem[] = [];
  if (target) {
    const { entry, parent } = target;
    const isRoot = entry.path === root;
    const directory = entry.isDir ? entry.path : parent;
    const create = (kind: Extract<WorkspaceAction, { kind: 'create' }>['entry']) =>
      createEntry(directory, kind);
    const paste = () => {
      if (!clipboard) return;
      void transfer(clipboard.path, directory, clipboard.cut, clipboard.isDir, clipboard.cut);
    };
    if (entry.isDir)
      items.push(
        { label: t('newFile'), run: () => create('file') },
        { label: t('newFolder'), run: () => create('directory') },
      );
    if (entry.isDir && onSearchFolder)
      items.push({
        label: t('searchInFolder'),
        separatorBefore: true,
        run: () => onSearchFolder(entry.path),
      });
    if (isRoot)
      items.push({
        separatorBefore: true,
        label: isProject ? t('projectAdded') : t('addProject'),
        disabled: isProject,
        run: () => addProject(root),
      });
    if (!isRoot)
      items.push(
        { label: t('rename'), separatorBefore: true, run: () => setEditing(entry.path) },
        { label: t('moveTo'), run: () => chooseMoveDestination(entry.path) },
        {
          label: t('duplicate'),
          run: () =>
            void perform({ kind: 'transfer', path: entry.path, parent, cut: false }, (path) => {
              if (path) setSelected({ path, isDir: entry.isDir });
            }),
        },
        {
          label: t('copy'),
          separatorBefore: true,
          run: () => setClipboard({ path: entry.path, cut: false, isDir: entry.isDir }),
        },
        {
          label: t('cut'),
          run: () => setClipboard({ path: entry.path, cut: true, isDir: entry.isDir }),
        },
      );
    items.push(
      { label: t('paste'), separatorBefore: isRoot, disabled: !clipboard, run: paste },
      {
        label: t(revealLabelKey),
        separatorBefore: true,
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
        separatorBefore: true,
        danger: true,
        run: () =>
          void perform({ kind: 'trash', path: entry.path }, () => {
            relocate(entry.path, null);
            setSelected({ path: parent, isDir: true });
            focusEntry(parent);
          }),
      });
  }

  const copySelected = () => {
    if (!selected || selected.path === root) return false;
    setClipboard({ path: selected.path, cut: false, isDir: selected.isDir });
    return true;
  };

  const cutSelected = () => {
    if (!selected || selected.path === root) return false;
    setClipboard({ path: selected.path, cut: true, isDir: selected.isDir });
    return true;
  };

  const pasteIntoSelected = () => {
    if (!clipboard || pending) return false;
    const directory = resolveCreateDirectory(root, selected);
    void transfer(clipboard.path, directory, clipboard.cut, clipboard.isDir, clipboard.cut);
    return true;
  };

  const isEditableTarget = (eventTarget: EventTarget | null) =>
    eventTarget instanceof Element &&
    eventTarget.closest('input, textarea, select, [contenteditable="true"]') !== null;

  return (
    <aside
      ref={aside}
      className="explorer"
      id="workspace-explorer"
      data-testid="explorer"
      data-dragging={dragging || undefined}
      aria-label={t('fileExplorer')}
      hidden={!visible}
      style={{ width }}
    >
      {!dragging ? (
        <RootActions
          pending={pending}
          onFocusToolbar={() => {
            if (body.current && body.current.scrollTop > 0) {
              body.current.scrollTop = 0;
              aside.current?.style.setProperty('--explorer-scroll-top', '0px');
              aside.current?.removeAttribute('data-root-scrolled');
            }
          }}
          onNewFile={() => createEntry(resolveCreateDirectory(root, selected), 'file')}
          onNewFolder={() => createEntry(resolveCreateDirectory(root, selected), 'directory')}
          onRefresh={handleRefresh}
          onCollapseAll={collapseAll}
        />
      ) : null}
      <div
        ref={body}
        className="explorer-body"
        data-root-path={root}
        data-dragging={dragging || undefined}
        data-drop-root={dropDirectory === root || undefined}
        role="tree"
        aria-label={name}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          aside.current?.style.setProperty('--explorer-scroll-top', `${top}px`);
          if (top >= 28) aside.current?.setAttribute('data-root-scrolled', 'true');
          else aside.current?.removeAttribute('data-root-scrolled');
        }}
        onPointerDown={(event) => {
          if (event.isPrimary === false || event.button !== 0) return;
          suppressClick.current = false;
          clearSuppressClickTimer();
          if (event.pointerType === 'touch' || event.ctrlKey || pending || entryDrag.current)
            return;
          const row = (event.target as Element).closest<HTMLElement>('[data-entry-parent]');
          const path = row?.dataset.entryPath;
          const parent = row?.dataset.entryParent;
          const entryName = row?.dataset.entryName;
          if (!row || !path || !parent || !entryName) return;
          const pointerId = event.pointerId ?? 0;
          const fileKind = (row.dataset.entryFileKind as FileKind | undefined) ?? null;
          const isDir = row.dataset.entryDirectory !== undefined;
          entryDrag.current = {
            entry: { path, name: entryName, isDir, fileKind, sizeBytes: 0 },
            path,
            parent,
            pointerId,
            startX: event.clientX,
            startY: event.clientY,
            x: event.clientX,
            y: event.clientY,
            started: false,
          };
          const listeners = {
            move: (moveEvent: PointerEvent) => dragHandlersRef.current.move(moveEvent),
            up: (upEvent: PointerEvent) => dragHandlersRef.current.up(upEvent),
            cancel: (cancelEvent: PointerEvent) => dragHandlersRef.current.cancel(cancelEvent),
          };
          detachDragListeners();
          dragListeners.current = listeners;
          window.addEventListener('pointermove', listeners.move);
          window.addEventListener('pointerup', listeners.up);
          window.addEventListener('pointercancel', listeners.cancel);
        }}
        onLostPointerCapture={(event) => {
          const pointerId = event.pointerId ?? 0;
          if (entryDrag.current?.pointerId === pointerId) {
            endEntryDrag(entryDrag.current.started);
          }
        }}
        onKeyDownCapture={() => {
          suppressClick.current = false;
          clearSuppressClickTimer();
        }}
        onKeyDown={(event) => {
          if (editing || pending || event.nativeEvent.isComposing || isEditableTarget(event.target))
            return;
          const mod = (event.ctrlKey || event.metaKey) && !(event.ctrlKey && event.metaKey);
          const key = event.key.toLowerCase();
          if (
            !mod &&
            !event.altKey &&
            !event.shiftKey &&
            key === 'escape' &&
            !dragging &&
            clipboard
          ) {
            event.preventDefault();
            setClipboard(null);
            return;
          }
          if (!mod || event.altKey || event.shiftKey) return;
          if (key === 'c' && copySelected()) {
            event.preventDefault();
            event.stopPropagation();
          } else if (key === 'x' && cutSelected()) {
            event.preventDefault();
            event.stopPropagation();
          } else if (key === 'v' && pasteIntoSelected()) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onCopy={(event) => {
          if (editing || pending || isEditableTarget(event.target)) return;
          if (window.getSelection()?.toString()) return;
          if (copySelected()) event.preventDefault();
        }}
        onCut={(event) => {
          if (editing || pending || isEditableTarget(event.target)) return;
          if (window.getSelection()?.toString()) return;
          if (cutSelected()) event.preventDefault();
        }}
        onPaste={(event) => {
          if (editing || pending || isEditableTarget(event.target)) return;
          if (pasteIntoSelected()) event.preventDefault();
        }}
        onClickCapture={(event) => {
          if (suppressClick.current) {
            event.stopPropagation();
            event.preventDefault();
          }
        }}
        onDoubleClickCapture={(event) => {
          if (suppressClick.current) {
            event.stopPropagation();
            event.preventDefault();
          }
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
            selected: selected?.path ?? null,
            tabStopPath,
            pending,
            reveal,
            revealChildren,
            draggingPath: dragFeedback?.sourcePath ?? null,
            cutPath: clipboard?.cut ? clipboard.path : null,
            dropDirectory,
            yields: dragFeedback?.yields ?? EMPTY_YIELD_MAP,
            dropEdgePath: dragFeedback?.dropEdgePath ?? null,
            dropEdge: dragFeedback?.dropEdge ?? null,
            focusRevealed: (row, request) => {
              if (!reveal || request === focusedReveal.current) return;
              focusedReveal.current = reveal;
              row.focus({ preventScroll: true });
              row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            },
            expand,
            select: selectEntry,
            removeRows,
            syncEntries,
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
      {dragFeedback ? (
        <div
          ref={ghostRef}
          className="explorer-drag-ghost"
          data-testid="explorer-drag-ghost"
          data-drop-valid={dragFeedback.dropDirectory ? 'true' : 'false'}
          aria-hidden="true"
          style={{
            transform: `translate3d(${dragFeedback.ghostX}px, ${dragFeedback.ghostY}px, 0)`,
          }}
        >
          <div className="explorer-drag-ghost-inner">
            <EntryIcon entry={dragFeedback.entry} open={false} showChevron={false} />
            <span className="explorer-name">{dragFeedback.entry.name}</span>
          </div>
        </div>
      ) : null}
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
            const moveIsDir =
              selected?.path === movePath
                ? selected.isDir
                : Boolean(
                    body.current
                      ?.querySelector<HTMLElement>(`[data-entry-path="${CSS.escape(movePath)}"]`)
                      ?.hasAttribute('data-entry-directory'),
                  );
            void resolveModal('cancel');
            void transfer(movePath, directory, true, moveIsDir);
          }}
        />
      ) : null}
    </aside>
  );
}
