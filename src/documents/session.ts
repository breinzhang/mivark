import type { RecentEntry } from '../shared/types';

export interface RememberedTab {
  path: string;
  pinned: boolean;
  preview: boolean;
}

interface WorkspaceSession {
  tabs: RememberedTab[];
  activePath: string | null;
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
  return { tabs, activePath };
}

export function saveWorkspaceSession(path: string, session: WorkspaceSession): void {
  write(workspaceKey(path), session);
}
