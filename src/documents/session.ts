import {
  isTextFileKind,
  type Eol,
  type JsonMode,
  type MarkdownMode,
  type RecentEntry,
  type UnsavedSessionSnapshot,
  type UnsavedTabSnapshot,
} from '../shared/types';

export interface RememberedTab {
  path: string;
  pinned: boolean;
  preview: boolean;
}

export interface RememberedPane {
  paths: string[];
  activePath: string | null;
}

export interface RememberedSplit {
  direction: 'right' | 'down';
  activePane: 0 | 1;
  panes: [RememberedPane, RememberedPane];
}

interface WorkspaceSession {
  tabs: RememberedTab[];
  activePath: string | null;
  split?: RememberedSplit | null;
}

const LAST_OPEN_KEY = 'mivark.lastOpen';
const workspaceKey = (path: string) => `mivark.workspaceSession:${path}`;

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Session metadata is best-effort. */
  }
}

function hasPath(value: unknown): value is { path: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    'path' in value &&
    typeof value.path === 'string' &&
    value.path !== '' &&
    !value.path.startsWith('virtual:')
  );
}

export function loadLastOpen(): RecentEntry | null {
  const value = read(LAST_OPEN_KEY);
  if (!hasPath(value) || !('directory' in value) || typeof value.directory !== 'boolean')
    return null;
  return { path: value.path, directory: value.directory };
}

export function saveLastOpen(entry: RecentEntry): void {
  write(LAST_OPEN_KEY, entry);
}

function parseRememberedPane(value: unknown): RememberedPane | null {
  if (!value || typeof value !== 'object' || !('paths' in value) || !Array.isArray(value.paths))
    return null;
  const paths = value.paths.filter(
    (entry): entry is string =>
      typeof entry === 'string' && entry !== '' && !entry.startsWith('virtual:'),
  );
  const activePath =
    'activePath' in value && typeof value.activePath === 'string' && value.activePath !== ''
      ? value.activePath
      : null;
  return { paths, activePath };
}

function parseRememberedSplit(value: unknown): RememberedSplit | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<RememberedSplit>;
  if (candidate.direction !== 'right' && candidate.direction !== 'down') return null;
  if (candidate.activePane !== 0 && candidate.activePane !== 1) return null;
  if (!Array.isArray(candidate.panes) || candidate.panes.length !== 2) return null;
  const first = parseRememberedPane(candidate.panes[0]);
  const second = parseRememberedPane(candidate.panes[1]);
  if (!first || !second) return null;
  return {
    direction: candidate.direction,
    activePane: candidate.activePane,
    panes: [first, second],
  };
}

export function loadWorkspaceSession(path: string): WorkspaceSession | null {
  const value = read(workspaceKey(path));
  if (!value || typeof value !== 'object' || !('tabs' in value) || !Array.isArray(value.tabs))
    return null;
  const tabs = value.tabs.flatMap((tab: unknown): RememberedTab[] => {
    if (!hasPath(tab)) return [];
    const pinned = 'pinned' in tab && tab.pinned === true;
    return [
      { path: tab.path, pinned, preview: !pinned && 'preview' in tab && tab.preview === true },
    ];
  });
  const activePath =
    'activePath' in value && typeof value.activePath === 'string' ? value.activePath : null;
  const split = 'split' in value ? parseRememberedSplit(value.split) : null;
  return { tabs, activePath, ...(split ? { split } : {}) };
}

export function saveWorkspaceSession(path: string, session: WorkspaceSession): void {
  write(workspaceKey(path), session);
}

export function parseUnsavedSession(value: unknown): UnsavedSessionSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<UnsavedSessionSnapshot>;
  if (candidate.version !== 1 || !Array.isArray(candidate.tabs)) return null;
  const workspaceDir =
    typeof candidate.workspaceDir === 'string' && candidate.workspaceDir.trim() !== ''
      ? candidate.workspaceDir
      : null;
  const tabs: UnsavedTabSnapshot[] = [];
  let hasActive = false;
  for (const item of candidate.tabs) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<UnsavedTabSnapshot>;
    if (!isTextFileKind(raw.kind)) continue;
    if (typeof raw.text !== 'string') continue;
    let path: string | null = null;
    if (raw.path !== null && raw.path !== undefined) {
      if (typeof raw.path !== 'string' || raw.path === '' || raw.path.startsWith('virtual:')) {
        continue;
      }
      path = raw.path;
    }
    const eol: Eol = raw.eol === 'crlf' ? 'crlf' : 'lf';
    const mode: MarkdownMode =
      raw.mode === 'wysiwyg' || raw.mode === 'read' || raw.mode === 'source' || raw.mode === 'split'
        ? raw.mode
        : 'source';
    const jsonMode: JsonMode = raw.jsonMode === 'visual' ? 'visual' : 'raw';
    const active = raw.active === true && !hasActive;
    if (active) hasActive = true;
    const validId = (value: unknown): value is string =>
      typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
    tabs.push({
      tabId: validId(raw.tabId) ? raw.tabId : undefined,
      kind: raw.kind,
      path,
      displayName: typeof raw.displayName === 'string' ? raw.displayName : null,
      fileToken: typeof raw.fileToken === 'string' ? raw.fileToken : null,
      sizeBytes:
        typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : null,
      modifiedAtMs:
        typeof raw.modifiedAtMs === 'number' && Number.isFinite(raw.modifiedAtMs)
          ? raw.modifiedAtMs
          : null,
      text: raw.text,
      eol,
      hasBom: raw.hasBom === true,
      mixedEol: raw.mixedEol === true,
      mode,
      jsonMode,
      pinned: raw.pinned === true,
      active,
    });
  }
  if (!tabs.length) return null;
  return { version: 1, workspaceDir, tabs };
}
