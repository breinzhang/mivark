import { syncApi } from '../features/sync/syncApi';
import { shouldShowConfirm, useSyncStore } from '../features/sync/syncStore';
import { t } from '../shared/i18n/locale';
import type { MessageKey } from '../shared/i18n/messages';
import { create } from 'zustand';
import {
  invoke,
  isTauriRuntime,
  type FolderReplaceSummary,
  type FolderReplaceTarget,
  type FolderSearchSummary,
  type WorkspaceAction,
} from '../shared/ipc';
import {
  INITIAL_UPDATE_STATE,
  isFileError,
  isUpdateConfig,
  isUpdateState,
  type JsonMode,
  type GuardReason,
  type MarkdownMode,
  type NewDocumentKind,
  type OpenBatch,
  type OpenResult,
  type OverwritePolicy,
  type RecentEntry,
  type TextFileKind,
  type UnsavedSessionSnapshot,
  type UnsavedTabSnapshot,
  type UpdateConfigSnapshot,
  type UpdateInstallRequest,
  type UpdateState,
} from '../shared/types';
import { describeFileError } from '../shared/errors';
import { isPathWithin, joinPath, parentPath, pathName } from '../shared/fileActions';
import { getTheme, type ThemeId } from '../shared/themes';
import { assessRichEditEligibility, describeGuardReasons } from '../features/markdown/guard';
import { createJsonClient } from '../features/json/jsonClient';
import { dropStashedRichEditor } from '../features/markdown/richStash';
import { dropDocumentViewState, flushDoc as flushEditor } from './editorRegistry';
import {
  loadLastOpen,
  loadWorkspaceSession,
  parseUnsavedSession,
  saveLastOpen,
  saveWorkspaceSession,
  type RememberedSplit,
  type RememberedTab,
} from './session';
import {
  docFromOpenResult,
  fileKindForPath,
  isAutoSaveCandidate,
  isDirty,
  isTextDocument,
  newUntitledDocument,
  newUntitledMarkdown,
  normalizeToLf,
  PDF_MIN_ZOOM,
  PDF_MAX_ZOOM,
  type DiskChange,
  type DocRecord,
  type GuardBannerKey,
} from './model';

export interface ModalState {
  kind:
    | 'conflict'
    | 'about'
    | 'quick-open'
    | 'confirm-close'
    | 'overwrite'
    | 'move-entry'
    | 'confirm-folder'
    | 'open-folder-window';
  docId: string;
  targetPath?: string;
  /** Version observed at targetPath. Null when the target cannot be overwritten. */
  targetToken?: string | null;
  remainingCloseIds?: string[];
  fromDrop?: boolean;
  returnTo?: ModalState;
  message?: MessageKey;
}

export interface Toast {
  id: number;
  text: string;
}

export interface Prefs {
  theme: ThemeId;
  maxReadingWidth: number;
  showLineNumbers: boolean;
  recentFilesEnabled: boolean;
  fontFamily: string;
  fontSize: number;
  vimMode: boolean;
  autoSave: boolean;
  autoSaveDelay: number;
  showHiddenFiles: boolean;
  showSelectionToolbar: boolean;
  showBlockEditButtons: boolean;
  autoUpdate: boolean;
}

const DEFAULT_PREFS: Prefs = {
  theme: 'light',
  maxReadingWidth: 0,
  showLineNumbers: true,
  recentFilesEnabled: true,
  fontFamily: '',
  fontSize: 16,
  vimMode: false,
  autoSave: false,
  autoSaveDelay: 1500,
  showHiddenFiles: true,
  showSelectionToolbar: true,
  showBlockEditButtons: true,
  autoUpdate: true,
};

const RECENT_KEY = 'mivark.recentFiles';
const PREFS_KEY = 'mivark.prefs';
export const PROJECTS_KEY = 'mivark.projects';

function loadProjects(): string[] {
  try {
    const paths: unknown = JSON.parse(localStorage.getItem(PROJECTS_KEY) ?? '[]');
    return Array.isArray(paths)
      ? paths.filter((path): path is string => typeof path === 'string')
      : [];
  } catch {
    return [];
  }
}

function loadPrefs(): Prefs {
  const preferredTheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<Prefs>;
      return {
        ...DEFAULT_PREFS,
        ...stored,
        vimMode: stored.vimMode === true,
        fontFamily: stored.fontFamily ?? '',
        theme: getTheme(stored.theme)?.id ?? preferredTheme,
        showHiddenFiles:
          typeof stored.showHiddenFiles === 'boolean'
            ? stored.showHiddenFiles
            : DEFAULT_PREFS.showHiddenFiles,
        showSelectionToolbar:
          typeof stored.showSelectionToolbar === 'boolean'
            ? stored.showSelectionToolbar
            : DEFAULT_PREFS.showSelectionToolbar,
        showBlockEditButtons:
          typeof stored.showBlockEditButtons === 'boolean'
            ? stored.showBlockEditButtons
            : DEFAULT_PREFS.showBlockEditButtons,
        autoUpdate:
          typeof stored.autoUpdate === 'boolean' ? stored.autoUpdate : DEFAULT_PREFS.autoUpdate,
        // Previous versions persisted the fixed 800px default even though
        // no reading-width setting existed. Adopt the requested full width.
        maxReadingWidth: stored.fontSize === undefined ? 0 : (stored.maxReadingWidth ?? 0),
      };
    }
  } catch {
    /* corrupted prefs fall back to defaults */
  }
  return { ...DEFAULT_PREFS, theme: preferredTheme };
}

function loadRecent(): RecentEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const entries: unknown = raw && JSON.parse(raw);
    if (Array.isArray(entries)) {
      return entries.flatMap((entry: unknown) => {
        if (typeof entry === 'string') return [{ path: entry, directory: false }];
        if (
          entry &&
          typeof entry === 'object' &&
          'path' in entry &&
          typeof entry.path === 'string'
        ) {
          return [
            { path: entry.path, directory: 'directory' in entry && entry.directory === true },
          ];
        }
        return [];
      });
    }
  } catch {
    /* ignore */
  }
  return [];
}

function nextId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Serialize disk changes per document so saves and reloads use the latest identity.
const saveQueues = new Map<string, Promise<unknown>>();
let updateRevision = 0;
let preparedInstallationId: number | null = null;

export function updateLocksEditing(state: UpdateState): boolean {
  return state.status === 'preparing' || state.status === 'installing';
}

function serializeDiskChange<T>(docId: string, task: () => Promise<T>): Promise<T> {
  const prev = saveQueues.get(docId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  saveQueues.set(docId, next);
  const clear = () => {
    if (saveQueues.get(docId) === next) saveQueues.delete(docId);
  };
  void next.then(clear, clear);
  return next;
}

/**
 * In-flight open_document calls keyed by requested path (G02): two open
 * requests racing for the same file (repeat OS open event, double-click
 * racing a menu action) share ONE IPC call and produce ONE tab instead of
 * two independent buffers for the same path.
 */
const openInFlight = new Map<string, Promise<OpenResult>>();

function openDocumentOnce(path: string, exactPath?: boolean): Promise<OpenResult> {
  const key = exactPath ? 'exact:' + path : path;
  const existing = openInFlight.get(key);
  if (existing) return existing;
  const call = invoke('open_document', exactPath ? { path, exactPath } : { path }).finally(() => {
    if (openInFlight.get(key) === call) openInFlight.delete(key);
  });
  openInFlight.set(key, call);
  return call;
}

/**
 * Move a document to a new asset root (R09/RR09): release every asset id
 * resolved against the OLD root, then bind the new directory. Awaited —
 * callers bump `assetRootRevision` only afterwards so re-resolution sees the
 * new root. Returns false when the bind failed (first bind errors must not
 * be swallowed silently).
 */
async function rebindDocumentRoot(documentId: string, path: string): Promise<boolean> {
  await invoke('release_document_assets', { documentId }).catch(() => undefined);
  try {
    await invoke('bind_document_root', { documentId, path });
    return true;
  } catch {
    return false;
  }
}

export interface MarkdownPrintSnapshot {
  documentId: string;
  text: string;
}

export interface FolderSearchState {
  workspace: string;
  path: string;
  request: number;
  source: 'shortcut' | 'context-menu';
  focusTarget: 'query' | 'replace';
}

export const SETTINGS_TAB_ID = '__mivark_settings__';
export type SettingsSection = 'general' | 'sync' | 'updates';

export type SplitDirection = 'right' | 'down';
export type PaneIndex = 0 | 1;

export interface PaneState {
  docIds: string[];
  activeId: string | null;
  welcomeTabOpen: boolean;
  settingsTabOpen: boolean;
}

export interface DocumentSplit {
  direction: SplitDirection;
  activePane: PaneIndex;
  panes: [PaneState, PaneState];
}

export interface AppStore {
  markdownPrint: MarkdownPrintSnapshot | null;
  openMarkdownPrint(docId?: string): void;
  closeMarkdownPrint(): void;
  docs: DocRecord[];
  activeId: string | null;
  split: DocumentSplit | null;
  welcomeTabOpen: boolean;
  modal: ModalState | null;
  toasts: Toast[];
  prefs: Prefs;
  recentFiles: RecentEntry[];
  projects: string[];
  addProject(path: string): void;
  removeProject(path: string): void;
  syncProjects(): void;
  openNativeBatches(batches: OpenBatch[]): Promise<void>;
  restoreUnsavedSession(canRestore: () => boolean): Promise<boolean>;
  restoreLastSession(canRestore: () => boolean, canOpenLast?: () => boolean): Promise<void>;
  /** Authorized workspace directory for the explorer (VSCode-style). */
  workspaceDir: string | null;
  explorerReveal: { root: string; path: string } | null;
  explorerVisible: boolean;
  folderSearch: FolderSearchState | null;
  openFolderSearch(opts?: {
    path?: string;
    source?: 'shortcut' | 'context-menu';
    focusTarget?: 'query' | 'replace';
  }): void;
  closeFolderSearch(): void;
  replaceInFolder(args: {
    root: string;
    query: string;
    replacement: string;
    useRegex: boolean;
    include: string;
    exclude: string;
    target?: FolderReplaceTarget;
    candidatePaths?: string[];
    preview?: FolderSearchSummary;
  }): Promise<FolderReplaceSummary>;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  settingsReturnId: string | null;
  openSettings(section?: SettingsSection, pane?: PaneIndex): void;
  closeSettings(pane?: PaneIndex): void;
  setSettingsSection(section: SettingsSection): void;
  appUpdate: UpdateState;
  updateConfig: UpdateConfigSnapshot | null;
  updateConfigError: string | null;
  setAppUpdate(update: UpdateState): void;
  setUpdateConfigSnapshot(config: UpdateConfigSnapshot): void;
  initializeUpdateConfig(main: boolean): Promise<void>;
  retryUpdateConfig(): Promise<void>;
  saveUpdateConfig(config: UpdateConfigSnapshot): Promise<void>;
  prepareUpdateWindow(installationId: number): Promise<void>;
  syncUpdateState(): Promise<void>;
  checkForUpdate(manual?: boolean): Promise<void>;
  installUpdate(candidate: UpdateInstallRequest): Promise<void>;

  // actions
  openPaths(
    paths: string[],
    opts?: {
      preview?: boolean;
      markdownFragment?: string;
      textLocation?: NonNullable<DocRecord['textNavigation']>['location'];
      editNewMarkdown?: boolean;
      restoredTab?: RememberedTab;
      exactPath?: boolean;
      canOpen?: () => boolean;
    },
  ): Promise<void>;
  openFromExplorer(path: string, pin: boolean): Promise<void>;
  openFolder(): Promise<void>;
  switchFolder(path: string): Promise<void>;
  closeFolder(): void;
  setExplorerVisible(visible: boolean): void;
  revealInExplorer(path: string): Promise<void>;
  saveAll(): Promise<number>;
  /** Test/E2E-only: open an in-memory markdown document. */
  openTextDoc(name: string, text: string): string;
  openNewMarkdown(pane?: PaneIndex): void;
  openNewDocument(kind: NewDocumentKind, pane?: PaneIndex): void;
  activate(id: string | null, pane?: PaneIndex): void;
  splitTab(id: string, direction: SplitDirection): void;
  focusPane(pane: PaneIndex): void;
  closePane(pane: PaneIndex): void;
  closeWelcome(pane?: PaneIndex): void;
  applyEdit(id: string, text: string): void;
  setMode(id: string, mode: MarkdownMode): { ok: boolean; reasons?: string[] };
  setRichEligibility(id: string, allowed: boolean, reasons: GuardReason[]): void;
  toggleMarkdownOutline(id: string): void;
  requestMarkdownNavigation(id: string, fragment: string): void;
  finishMarkdownNavigation(id: string, request: NonNullable<DocRecord['markdownNavigation']>): void;
  setGuardBanner(id: string, message: GuardBannerKey | null): void;
  setJsonMode(id: string, mode: JsonMode): void;
  formatJson(id: string): Promise<void>;
  restoreJsonFormat(id: string): void;
  setZoom(id: string, zoom: number, fitToWindow: boolean): void;
  zoomBy(id: string, factor: number): void;
  togglePdfNavigation(id: string): void;
  save(id: string, options?: { automatic?: boolean }): Promise<boolean>;
  reviewDiskChange(id: string): void;
  resolveDiskChange(
    action: 'save-as' | 'overwrite' | 'discard' | 'retry',
    reviewed: DiskChange,
  ): Promise<void>;
  saveAs(id: string, destination?: string): Promise<boolean>;
  /** Native close/quit request: intercept, protect unsaved edits (R03). */
  requestWindowClose(): Promise<void>;
  requestClose(id: string): void;
  requestCloseTabs(ids: string[]): void;
  keepPreview(id: string): void;
  togglePinned(id: string): void;
  moveTab(id: string, targetId: string): void;
  moveTabToPane(id: string, targetPane: PaneIndex, targetId?: string, edge?: 'start' | 'end'): void;
  closeDoc(id: string, options?: { keepModal?: boolean }): void;
  resolveModal(
    action: 'save' | 'discard' | 'cancel' | 'overwrite' | 'newWindow' | 'currentWindow',
  ): Promise<void>;
  runMenuAction(
    action:
      | 'settings'
      | 'about'
      | 'open'
      | 'quick-open'
      | 'new'
      | 'new-json'
      | 'save'
      | 'save-as'
      | 'close-tab'
      | 'open-folder'
      | 'close-folder'
      | 'toggle-sidebar'
      | 'search-in-folder'
      | 'save-all'
      | 'new-window'
      | 'quit'
      | 'open-welcome'
      | 'split-right'
      | 'split-down'
      | 'focus-other-pane'
      | 'close-pane',
  ): Promise<void>;
  markExternalChange(path: string): Promise<void>;
  pushToast(text: string): void;
  dismissToast(id: number): void;
  updatePrefs(patch: Partial<Prefs>): void;
  /** Re-read prefs from localStorage after another window changed them. */
  syncPrefsFromStorage(): void;
  clearRecentFiles(): void;
  syncRecentFiles(): void;
  openRecent(entry: RecentEntry, canOpen?: () => boolean): Promise<void>;
  workspaceAction(root: string, action: WorkspaceAction): Promise<string | null>;
  chooseMoveDestination(path: string): void;
}

export function hasBlockingDialog(
  state: Pick<AppStore, 'modal' | 'markdownPrint' | 'workspaceDir'>,
): boolean {
  return Boolean(
    state.modal ||
    state.markdownPrint ||
    shouldShowConfirm(useSyncStore.getState().pendingConfirm, state.workspaceDir),
  );
}

function normalizeSplit(docs: DocRecord[], split: DocumentSplit | null): DocumentSplit | null {
  if (!split) return null;
  const docIds = new Set(docs.map((doc) => doc.id));
  const seen = new Set<string>();
  const cleanIds = (ids: string[]) =>
    ids.filter((id) => {
      if (!docIds.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  const firstIds = cleanIds(split.panes[0].docIds);
  const secondIds = cleanIds(split.panes[1].docIds);
  for (const doc of docs) {
    if (!seen.has(doc.id)) {
      if (split.activePane === 1) secondIds.push(doc.id);
      else firstIds.push(doc.id);
      seen.add(doc.id);
    }
  }
  const cleanPane = (pane: PaneState, ids: string[]): PaneState => {
    const settingsTabOpen = Boolean(pane.settingsTabOpen);
    const activeId =
      pane.activeId === SETTINGS_TAB_ID && settingsTabOpen
        ? SETTINGS_TAB_ID
        : pane.activeId && ids.includes(pane.activeId)
          ? pane.activeId
          : pane.welcomeTabOpen
            ? null
            : settingsTabOpen
              ? SETTINGS_TAB_ID
              : (ids[0] ?? null);
    return {
      docIds: ids,
      activeId,
      welcomeTabOpen: pane.welcomeTabOpen,
      settingsTabOpen,
    };
  };
  return {
    direction: split.direction,
    activePane: split.activePane,
    panes: [cleanPane(split.panes[0], firstIds), cleanPane(split.panes[1], secondIds)],
  };
}

export function getPaneStates(
  state: Pick<AppStore, 'docs' | 'activeId' | 'welcomeTabOpen' | 'split'> & {
    settingsOpen?: boolean;
  },
): PaneState[] {
  const normalized = normalizeSplit(state.docs, state.split);
  if (normalized) return normalized.panes;
  return [
    {
      docIds: state.docs.map((doc) => doc.id),
      activeId: state.activeId,
      welcomeTabOpen: state.welcomeTabOpen,
      settingsTabOpen: Boolean(state.settingsOpen),
    },
  ];
}

export function getPaneDocs(
  state: Pick<AppStore, 'docs' | 'activeId' | 'welcomeTabOpen' | 'split'> & {
    settingsOpen?: boolean;
  },
  pane: PaneIndex,
): DocRecord[] {
  const target = getPaneStates(state)[pane];
  if (!target) return [];
  const byId = new Map(state.docs.map((doc) => [doc.id, doc]));
  return target.docIds.flatMap((id) => {
    const doc = byId.get(id);
    return doc ? [doc] : [];
  });
}

export function orderedPaneTabs(docs: DocRecord[], pane: PaneState): Array<DocRecord | null> {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const paneDocs = pane.docIds.flatMap((id) => {
    const doc = byId.get(id);
    return doc ? [doc] : [];
  });
  return [
    ...paneDocs.filter((doc) => doc.pinned),
    ...(pane.welcomeTabOpen ? [null] : []),
    ...paneDocs.filter((doc) => !doc.pinned),
  ];
}

export function orderedPaneTabIds(docs: DocRecord[], pane: PaneState): Array<string | null> {
  return [
    ...orderedPaneTabs(docs, pane).map((doc) => doc?.id ?? null),
    ...(pane.settingsTabOpen ? [SETTINGS_TAB_ID] : []),
  ];
}

export function getActivePaneIndex(state: Pick<AppStore, 'split'>): PaneIndex {
  return state.split ? state.split.activePane : 0;
}

export function findDocPane(
  state: Pick<AppStore, 'docs' | 'activeId' | 'welcomeTabOpen' | 'split'>,
  id: string,
): PaneIndex | null {
  const panes = getPaneStates(state);
  const idx = panes.findIndex((pane) => pane.docIds.includes(id));
  return idx === 0 || idx === 1 ? idx : null;
}

function neighborDocId(
  docs: DocRecord[],
  docIds: string[],
  removedId: string,
  welcomeTabOpen: boolean,
): string | null {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const visualIds = [
    ...docIds.filter((id) => byId.get(id)?.pinned),
    ...docIds.filter((id) => {
      const doc = byId.get(id);
      return doc && !doc.pinned;
    }),
  ];
  const idx = visualIds.indexOf(removedId);
  const remaining = visualIds.filter((id) => id !== removedId);
  if (!remaining.length) return null;
  if (idx < 0) return remaining[0] ?? null;
  return remaining[idx] ?? remaining[idx - 1] ?? (welcomeTabOpen ? null : (remaining[0] ?? null));
}

function syncDocsWithSplit(docs: DocRecord[], split: DocumentSplit | null): DocRecord[] {
  if (!split) return docs;
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const orderedIds = [...split.panes[0].docIds, ...split.panes[1].docIds];
  const seen = new Set<string>();
  const ordered: DocRecord[] = [];
  for (const id of orderedIds) {
    const doc = byId.get(id);
    if (doc && !seen.has(id)) {
      ordered.push(doc);
      seen.add(id);
    }
  }
  for (const doc of docs) {
    if (!seen.has(doc.id)) ordered.push(doc);
  }
  return ordered;
}

function mergeSplitPanes(
  docs: DocRecord[],
  split: DocumentSplit,
  closedPane: PaneIndex,
): {
  docs: DocRecord[];
  activeId: string | null;
  welcomeTabOpen: boolean;
  settingsOpen: boolean;
  split: null;
} {
  const normalized = normalizeSplit(docs, split)!;
  const keptPane: PaneIndex = closedPane === 0 ? 1 : 0;
  const kept = normalized.panes[keptPane];
  const closed = normalized.panes[closedPane];
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const allOrdered = [...normalized.panes[0].docIds, ...normalized.panes[1].docIds].flatMap(
    (id) => {
      const doc = byId.get(id);
      return doc ? [doc] : [];
    },
  );
  // Preserve Mivark's global pinned-before-regular ordering when merging panes back.
  const mergedDocs = [
    ...allOrdered.filter((doc) => doc.pinned),
    ...allOrdered.filter((doc) => !doc.pinned),
  ];
  const settingsOpen = kept.settingsTabOpen || closed.settingsTabOpen;
  const activeId =
    kept.activeId ??
    (kept.welcomeTabOpen
      ? null
      : (closed.activeId ?? mergedDocs[0]?.id ?? (settingsOpen ? SETTINGS_TAB_ID : null)));
  const welcomeTabOpen = kept.welcomeTabOpen || closed.welcomeTabOpen;
  return { docs: mergedDocs, activeId, welcomeTabOpen, settingsOpen, split: null };
}

function updateDoc(docs: DocRecord[], id: string, patch: Partial<DocRecord>): DocRecord[] {
  return docs.map((d) => (d.id === id ? { ...d, ...patch } : d));
}

function diskPath(doc?: DocRecord): string | null {
  const path = doc?.file?.path;
  return path && !path.startsWith('virtual:') ? path : null;
}

function rememberWorkspace(state: AppStore): void {
  const { workspaceDir } = state;
  if (!workspaceDir) return;
  const tabs = state.docs.flatMap((doc): RememberedTab[] => {
    const path = diskPath(doc);
    return path ? [{ path, pinned: doc.pinned, preview: doc.preview }] : [];
  });
  // The welcome page and untitled tabs have no disk path. Keep the last file
  // selected in this workspace if it is still open.
  const activePath =
    diskPath(state.docs.find((doc) => doc.id === state.activeId)) ??
    loadWorkspaceSession(workspaceDir)?.activePath;
  const normalizedSplit = normalizeSplit(state.docs, state.split);
  const split: RememberedSplit | undefined = normalizedSplit
    ? {
        direction: normalizedSplit.direction,
        activePane: normalizedSplit.activePane,
        panes: [
          {
            paths: normalizedSplit.panes[0].docIds
              .map((id) => diskPath(state.docs.find((doc) => doc.id === id)))
              .filter((path): path is string => path !== null),
            activePath: diskPath(
              state.docs.find((doc) => doc.id === normalizedSplit.panes[0].activeId),
            ),
          },
          {
            paths: normalizedSplit.panes[1].docIds
              .map((id) => diskPath(state.docs.find((doc) => doc.id === id)))
              .filter((path): path is string => path !== null),
            activePath: diskPath(
              state.docs.find((doc) => doc.id === normalizedSplit.panes[1].activeId),
            ),
          },
        ],
      }
    : undefined;
  saveWorkspaceSession(workspaceDir, {
    tabs,
    activePath: tabs.find((tab) => tab.path === activePath)?.path ?? null,
    ...(split ? { split } : {}),
  });
}

function buildUnsavedSessionSnapshot(
  state: Pick<AppStore, 'docs' | 'activeId' | 'workspaceDir'>,
): UnsavedSessionSnapshot {
  const tabs = state.docs.flatMap((doc): UnsavedTabSnapshot[] => {
    if (!isTextDocument(doc) || doc.paged || !isDirty(doc)) return [];
    if (doc.file?.path.startsWith('virtual:')) return [];
    return [
      {
        tabId: doc.id,
        kind: doc.kind,
        path: doc.file ? doc.file.path : null,
        displayName: doc.file ? doc.file.displayName : null,
        fileToken: doc.file ? doc.file.fileToken : null,
        sizeBytes: doc.file ? doc.file.sizeBytes : null,
        modifiedAtMs: doc.file ? doc.file.modifiedAtMs : null,
        text: doc.canonicalText,
        eol: doc.eol,
        hasBom: doc.hasBom,
        mixedEol: doc.mixedEol,
        mode: doc.mode,
        jsonMode: doc.jsonMode,
        pinned: doc.pinned,
        active: doc.id === state.activeId,
      },
    ];
  });
  return {
    version: 1,
    workspaceDir: state.workspaceDir,
    tabs,
  };
}

function applyUnsavedOverlay(
  doc: DocRecord,
  tab: UnsavedTabSnapshot,
  diskChange: DiskChange | null,
): DocRecord {
  const next: DocRecord = {
    ...doc,
    canonicalText: tab.text,
    paged: false,
    eol: tab.eol,
    hasBom: tab.hasBom,
    mixedEol: tab.mixedEol,
    revision: doc.savedRevision + 1,
    preview: false,
    pinned: tab.pinned,
    recovered: true,
    jsonMode: tab.jsonMode,
  };
  if (next.file && tab.fileToken) {
    next.externalChanged =
      diskChange?.kind === 'changed' && diskChange.disk.identity.fileToken === tab.fileToken
        ? null
        : diskChange;
    next.file = { ...next.file, fileToken: tab.fileToken };
  }
  if (next.kind === 'markdown') {
    const guard = assessRichEditEligibility(tab.text);
    next.richEligibility = { allowed: guard.allowed, reasons: guard.reasons };
    if (tab.mode === 'wysiwyg' && (!guard.allowed || tab.mixedEol)) {
      next.mode = 'source';
      next.guardBanner = tab.mixedEol ? 'richMixedEolDenied' : 'richUnavailableSource';
    } else {
      next.mode = tab.mode;
    }
  }
  return next;
}

export const useAppStore = create<AppStore>((set, get, api) => {
  let initializeAsMain = false;
  let initializingUpdateConfig: Promise<void> | null = null;
  let preparingUpdateWindow = Promise.resolve();
  let workspaceEpoch = 0;
  let activationEpoch = 0;
  let restoringWorkspace = false;
  let mutatingPaths: string[] = [];
  const isMutatingPath = (path: string) => mutatingPaths.some((root) => isPathWithin(path, root));
  let resolvingDiskChange = false;
  let resolvingDroppedFolder = false;
  let discardingSessionTabs = false;
  let closingWindow = false;
  const sessionTabs = new Set<string>();
  api.subscribe((state, previous) => {
    const { docs, activeId, workspaceDir, split } = state;
    if (workspaceDir && workspaceDir !== previous.workspaceDir) {
      void syncApi.projectOpened(workspaceDir).catch(() => useSyncStore.setState({ error: true }));
      void useSyncStore.getState().refreshStatus(workspaceDir);
    }
    if (activeId !== previous.activeId) activationEpoch++;
    if (
      docs === previous.docs &&
      activeId === previous.activeId &&
      workspaceDir === previous.workspaceDir &&
      split === previous.split
    )
      return;
    const activePath = diskPath(docs.find((doc) => doc.id === activeId));
    const previousPath = diskPath(previous.docs.find((doc) => doc.id === previous.activeId));
    if (workspaceDir !== previous.workspaceDir || activePath !== previousPath) {
      if (workspaceDir) saveLastOpen({ path: workspaceDir, directory: true });
      else if (activePath) saveLastOpen({ path: activePath, directory: false });
    }
    if (!workspaceDir || restoringWorkspace || workspaceDir !== previous.workspaceDir) return;
    if (
      split !== previous.split ||
      activePath !== previousPath ||
      docs.length !== previous.docs.length ||
      docs.some((doc, index) => {
        const prior = previous.docs[index];
        return (
          diskPath(doc) !== diskPath(prior) ||
          doc.pinned !== prior?.pinned ||
          doc.preview !== prior?.preview
        );
      })
    )
      rememberWorkspace(state);
  });

  let watchPaths = new Set<string>();
  let watchSync = Promise.resolve();
  const syncDocumentWatches = (paths: Set<string>) => {
    watchPaths = paths;
    watchSync = watchSync
      .then(async () => {
        // Serialize snapshots so a slow open cannot restore a closed path.
        if (paths !== watchPaths) return;
        const added = await invoke('sync_document_watches', { paths: [...paths] });
        for (const path of added) {
          // Catch edits between the open/rename/save response and registration.
          if (watchPaths.has(path)) void get().markExternalChange(path);
        }
      })
      .catch(console.error);
  };
  // A fresh webview store also clears any subscriptions left by a page reload.
  if (isTauriRuntime()) syncDocumentWatches(watchPaths);
  api.subscribe(({ docs }, previous) => {
    if (
      docs === previous.docs ||
      (docs.length === previous.docs.length &&
        docs.every((doc, index) => diskPath(doc) === diskPath(previous.docs[index])))
    )
      return;
    const paths = new Set(docs.map(diskPath).filter((path) => path !== null));
    if (paths.size !== watchPaths.size || [...paths].some((path) => !watchPaths.has(path))) {
      syncDocumentWatches(paths);
    }
  });

  const storeRecent = (entries: RecentEntry[]) => {
    set({ recentFiles: entries });
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(entries));
    } catch {
      /* history is best-effort */
    }
  };

  const recordRecent = (path: string, directory: boolean, previousPath?: string) => {
    if (!get().prefs.recentFilesEnabled) return;
    const history = loadRecent().filter(
      (entry) => entry.path !== path && entry.path !== previousPath,
    );
    const limit = directory ? 10 : 20;
    let remaining = limit - 1;
    storeRecent([
      { path, directory },
      ...history.filter((entry) => entry.directory !== directory || remaining-- > 0),
    ]);
  };

  const releaseDoc = (id: string) => {
    void invoke('release_document_assets', { documentId: id }).catch(() => undefined);
    dropDocumentViewState(id);
    dropStashedRichEditor(id);
  };

  const enterFolder = async (path: string, keepModal?: ModalState) => {
    const epoch = ++workspaceEpoch;
    const remembered = loadWorkspaceSession(path);
    restoringWorkspace = !!remembered?.tabs.length;
    for (const doc of get().docs) {
      releaseDoc(doc.id);
    }
    set({
      docs: [],
      activeId: null,
      split: null,
      workspaceDir: path,
      explorerReveal: null,
      explorerVisible: true,
      folderSearch: null,
      welcomeTabOpen: false,
      settingsOpen: false,
      settingsReturnId: null,
      modal: keepModal ?? null,
    });
    recordRecent(path, true);
    if (!remembered?.tabs.length) return;

    // Re-authorize each previously opened file through the normal IPC path.
    // A stale path must not prevent the rest of the project from reopening.
    try {
      let activePath: string | null = null;
      const authorizedPaths = new Map<string, string>();
      for (const tab of remembered.tabs) {
        const [authorized] = await invoke('authorize_paths', { paths: [tab.path] }).catch(() => []);
        if (epoch !== workspaceEpoch) return;
        if (!authorized) continue;
        authorizedPaths.set(tab.path, authorized);
        if (tab.path === remembered.activePath) activePath = authorized;
        await get().openPaths([authorized], { restoredTab: tab });
        if (epoch !== workspaceEpoch) return;
      }
      const docs = get().docs;
      const docIdForPath = (rawPath: string | null) => {
        if (!rawPath) return null;
        const resolved = authorizedPaths.get(rawPath) ?? rawPath;
        return docs.find((doc) => doc.file?.path === resolved)?.id ?? null;
      };
      if (remembered.split && docs.length > 1) {
        const seen = new Set<string>();
        const paneIds = (paths: string[]) =>
          paths.flatMap((raw) => {
            const id = docIdForPath(raw);
            if (!id || seen.has(id)) return [];
            seen.add(id);
            return [id];
          });
        const firstIds = paneIds(remembered.split.panes[0].paths);
        const secondIds = paneIds(remembered.split.panes[1].paths);
        for (const doc of docs) {
          if (!seen.has(doc.id)) {
            if (remembered.split.activePane === 1) secondIds.push(doc.id);
            else firstIds.push(doc.id);
            seen.add(doc.id);
          }
        }
        if (firstIds.length > 0 && secondIds.length > 0) {
          const resolvePaneActive = (raw: string | null, ids: string[]) => {
            const id = docIdForPath(raw);
            return id && ids.includes(id) ? id : (ids[0] ?? null);
          };
          const pane0: PaneState = {
            docIds: firstIds,
            activeId: resolvePaneActive(remembered.split.panes[0].activePath, firstIds),
            welcomeTabOpen: false,
            settingsTabOpen: false,
          };
          const pane1: PaneState = {
            docIds: secondIds,
            activeId: resolvePaneActive(remembered.split.panes[1].activePath, secondIds),
            welcomeTabOpen: false,
            settingsTabOpen: false,
          };
          const activePane = remembered.split.activePane;
          const nextSplit: DocumentSplit = {
            direction: remembered.split.direction,
            activePane,
            panes: [pane0, pane1],
          };
          set({
            split: nextSplit,
            activeId: nextSplit.panes[activePane].activeId,
            welcomeTabOpen: false,
          });
        }
      }
      if (get().activeId === null) {
        const currentDocs = get().docs;
        get().activate(
          currentDocs.find((doc) => doc.file?.path === activePath)?.id ??
            currentDocs[0]?.id ??
            null,
        );
      }
    } finally {
      if (epoch === workspaceEpoch) {
        restoringWorkspace = false;
        rememberWorkspace(get());
      }
    }
  };

  const switchFolder = async (path: string, keepModal?: ModalState) => {
    if (path === get().workspaceDir) {
      set({ explorerVisible: true, explorerReveal: null });
      saveLastOpen({ path, directory: true });
      recordRecent(path, true);
      return;
    }
    flushAllEditors();
    if (get().docs.some(isDirty)) {
      set({
        modal: {
          kind: 'confirm-folder',
          docId: get().activeId ?? '',
          targetPath: path,
          fromDrop: keepModal?.kind === 'open-folder-window',
        },
      });
      return;
    }
    await enterFolder(path, keepModal);
  };

  const onOpenError = (path: string, error: unknown) => {
    get().pushToast(
      t('openNamedFailed', {
        name: path,
        error: isFileError(error)
          ? describeFileError(error)
          : error instanceof Error
            ? error.message
            : String(error),
      }),
    );
  };

  const ensureFolder = async (path: string) => {
    if (!(await invoke('path_is_directory', { path }))) throw new Error(t('notFolder'));
  };

  const waitUntilModalCloses = () => {
    if (!hasBlockingDialog(get())) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (!hasBlockingDialog(get())) {
          off();
          stop();
          window.removeEventListener('focus', check);
          window.removeEventListener('blur', check);
          resolve();
        }
      };
      const off = api.subscribe(check);
      const stop = useSyncStore.subscribe(check);
      window.addEventListener('focus', check);
      window.addEventListener('blur', check);
    });
  };

  const storeProjects = (paths: string[]) => {
    try {
      localStorage.setItem(PROJECTS_KEY, JSON.stringify(paths));
      set({ projects: paths });
    } catch {
      get().pushToast(t('saveProjectsFailed'));
    }
  };

  /**
   * Pull pending debounced input out of EVERY mounted editor into the store
   * (RR05/F02). Any code that judges dirtiness after an await must go through
   * this first — a clean store snapshot is not proof the editors are empty.
   */
  const flushAllEditors = () => {
    for (const d of get().docs) {
      const flushed = flushEditor(d.id);
      if (flushed !== null) get().applyEdit(d.id, flushed);
    }
  };

  const persistUnsavedSession = async (strict = false) => {
    while (true) {
      flushAllEditors();
      const state = get();
      const snapshot = buildUnsavedSessionSnapshot(state);
      try {
        await invoke('save_unsaved_session', { snapshot });
      } catch (error) {
        if (strict || snapshot.tabs.length > 0) throw error;
      }
      for (const tab of snapshot.tabs) if (tab.tabId) sessionTabs.add(tab.tabId);
      flushAllEditors();
      const current = get();
      if (
        state.docs === current.docs &&
        state.activeId === current.activeId &&
        state.workspaceDir === current.workspaceDir
      )
        return;
    }
  };

  /**
   * Flush the editor and hand back the CURRENT doc record (F03): every write
   * entry that just awaited something (native dialog, save IPC, modal) must
   * re-acquire its snapshot through this — re-reading the store alone misses
   * input still parked in editor debounce.
   */
  const acquireWritableSnapshot = (id: string): DocRecord | null => {
    const flushed = flushEditor(id);
    if (flushed !== null) get().applyEdit(id, flushed);
    return get().docs.find((d) => d.id === id) ?? null;
  };

  const forgetSessionTab = async (id: string): Promise<boolean> => {
    if (!sessionTabs.has(id)) return true;
    try {
      await invoke('forget_unsaved_tab', { id });
      sessionTabs.delete(id);
      return true;
    } catch {
      return false;
    }
  };

  const cleanSavedSessionTab = async (id: string) => {
    const current = get().docs.find((doc) => doc.id === id);
    if (current && !isDirty(current) && !(await forgetSessionTab(id))) {
      get().pushToast(t('sessionSavedCleanupFailed'));
    }
  };

  const clearSessionTabsBeforeDiscard = async (ids: string[]) => {
    if (discardingSessionTabs) return false;
    discardingSessionTabs = true;
    try {
      await Promise.all(ids.map((id) => saveQueues.get(id)?.catch(() => undefined)));
      const snapshots = ids.map(acquireWritableSnapshot).filter((doc) => doc !== null);
      const results = await Promise.all(snapshots.map((doc) => forgetSessionTab(doc.id)));
      const changed = snapshots.some((before) => {
        const current = acquireWritableSnapshot(before.id);
        return (
          current &&
          isDirty(current) &&
          (current.revision !== before.revision || current.generation !== before.generation)
        );
      });
      if (changed || results.includes(false)) {
        get().pushToast(t(changed ? 'sessionDiscardNewInput' : 'sessionCleanupFailed'));
        return false;
      }
      return true;
    } finally {
      discardingSessionTabs = false;
    }
  };

  const externalChecks = new Map<string, symbol>();
  const savingAs = new Set<string>();
  let resolvingOverwrite = false;

  const targetIsBeingSaved = (path: string, restored = false) => {
    if (!savingAs.has(path)) return false;
    if (!restored) get().pushToast(t('saveAsTargetOpeningBlocked'));
    return true;
  };

  const setDiskChange = (id: string, change: DiskChange | null) => {
    const previous = get().docs.find((doc) => doc.id === id)?.externalChanged;
    if (
      previous === change ||
      (previous?.kind === 'changed' &&
        change?.kind === 'changed' &&
        previous.disk.identity.fileToken === change.disk.identity.fileToken) ||
      (previous?.kind === 'missing' && change?.kind === 'missing') ||
      (previous?.kind === 'unavailable' &&
        change?.kind === 'unavailable' &&
        previous.error === change.error)
    )
      return;
    set((state) => ({ docs: updateDoc(state.docs, id, { externalChanged: change }) }));
  };

  const readDisk = async (path: string): Promise<DiskChange> => {
    try {
      const disk = await invoke('open_document', { path, exactPath: true });
      if (disk.identity.path !== path) {
        // Do not adopt a different canonical target reached through the old path.
        return { kind: 'unavailable' };
      }
      return { kind: 'changed', disk };
    } catch (error) {
      if (isFileError(error) && error.code === 'NOT_FOUND') return { kind: 'missing' };
      return {
        kind: 'unavailable',
        error: isFileError(error) ? error : String(error),
      };
    }
  };

  const replaceFromDisk = (current: DocRecord, fresh: DocRecord) => {
    const id = current.id;
    dropDocumentViewState(id);
    dropStashedRichEditor(id);
    const keepMode =
      current.mode !== 'wysiwyg' ||
      (!fresh.paged && !fresh.mixedEol && fresh.richEligibility.allowed);
    set((state) => ({
      docs: updateDoc(state.docs, id, {
        ...fresh,
        mode: keepMode ? current.mode : 'source',
        jsonFormatBackup: undefined,
        jsonMode: fresh.paged ? fresh.jsonMode : current.jsonMode,
        pinned: current.pinned,
        preview: current.preview,
        zoom: current.zoom,
        fitToWindow: current.fitToWindow,
        pdfNavigationOpen: current.pdfNavigationOpen,
        assetRootRevision: current.assetRootRevision,
        generation: current.generation + 1,
      }),
    }));
  };

  const rebindMovedDocument = async ({ id, kind }: DocRecord, path: string) => {
    if (kind !== 'markdown' && kind !== 'image') return;
    const bound = await rebindDocumentRoot(id, path);
    const current = () => get().docs.find((doc) => doc.id === id && doc.file?.path === path);
    const doc = current();
    if (!doc) return;
    if (kind === 'markdown') {
      set((state) => ({
        docs: updateDoc(state.docs, id, { assetRootRevision: doc.assetRootRevision + 1 }),
      }));
      return;
    }
    try {
      if (!bound) throw new Error(t('movedImageReadFailed'));
      const asset = await invoke('register_asset', { documentId: id, reference: path });
      if (current()) {
        set((state) => ({
          docs: updateDoc(state.docs, id, {
            assetId: asset.assetId,
            imageMime: asset.mime,
            assetError: null,
          }),
        }));
      }
    } catch (error) {
      if (current()) {
        set((state) => ({
          docs: updateDoc(state.docs, id, {
            assetError: isFileError(error) ? describeFileError(error) : String(error),
          }),
        }));
      }
    }
  };

  const followMovedDocument = async (open: OpenResult, canOpen: () => boolean) => {
    const { fileKey, path } = open.identity;
    if (!fileKey) return null;
    const canMove = (source: string) =>
      canOpen() &&
      !get().docs.some((doc) => diskPath(doc) === path) &&
      !savingAs.has(path) &&
      !isMutatingPath(source) &&
      !isMutatingPath(path);

    for (const candidate of get().docs) {
      const file = candidate.file;
      if (file?.fileKey !== fileKey || file.path === path || candidate.kind !== open.kind) continue;
      const moved = await serializeDiskChange(candidate.id, async () => {
        if (!canMove(file.path)) return null;
        // A second hard link can have the same file key while both paths exist.
        const missing = await invoke('stat_document', { path: file.path }).then(
          () => false,
          (error: unknown) => isFileError(error) && error.code === 'NOT_FOUND',
        );
        if (!missing || !canMove(file.path)) return null;
        const current = acquireWritableSnapshot(candidate.id);
        if (current?.file !== file) return null;

        const changed = file.fileToken !== open.identity.fileToken;
        if (changed && !isDirty(current)) {
          replaceFromDisk(current, docFromOpenResult(current.id, open));
        } else {
          set((state) => ({
            docs: updateDoc(state.docs, current.id, {
              file: changed
                ? { ...file, path, displayName: open.identity.displayName }
                : open.identity,
              externalChanged: changed ? { kind: 'changed', disk: open } : null,
            }),
          }));
        }
        return current;
      });
      if (moved) return moved;
    }
    return null;
  };

  const refreshFromDisk = async (id: string, path: string, isLatest = () => true) => {
    const before = acquireWritableSnapshot(id);
    if (before?.file?.path !== path) return;
    const currentSnapshot = () => {
      if (!isLatest()) return null;
      const current = acquireWritableSnapshot(id);
      return current?.file === before.file && current.generation === before.generation
        ? current
        : null;
    };

    const change = await readDisk(path);
    const current = currentSnapshot();
    if (!current) return;
    if (change.kind === 'changed' && change.disk.identity.fileToken === current.file?.fileToken) {
      setDiskChange(id, null);
      return;
    }
    if (change.kind !== 'changed' || isDirty(current)) {
      setDiskChange(id, change);
      return;
    }

    const fresh = docFromOpenResult(id, change.disk);
    if (fresh.kind === 'image') {
      // Use a new asset URL so the webview fetches the changed bytes.
      await rebindDocumentRoot(id, path);
      try {
        const asset = await invoke('register_asset', { documentId: id, reference: path });
        fresh.assetId = asset.assetId;
        fresh.imageMime = asset.mime;
      } catch (error) {
        fresh.assetError = isFileError(error) ? describeFileError(error) : String(error);
      }
    }

    const latest = currentSnapshot();
    if (!latest) return;
    if (isDirty(latest)) {
      setDiskChange(id, change);
      return;
    }
    replaceFromDisk(latest, fresh);
  };

  const reviewDiskChange = (id: string) => {
    const doc = acquireWritableSnapshot(id);
    if (!doc?.externalChanged || !isTextDocument(doc) || doc.paged || !isDirty(doc)) return;
    const { modal } = get();
    if (modal && modal.kind !== 'confirm-close' && modal.kind !== 'confirm-folder') return;
    if (modal?.kind === 'confirm-close' && modal.docId !== id) return;
    set({ modal: { kind: 'conflict', docId: id, returnTo: modal ?? undefined } });
  };

  const performSave = async (
    id: string,
    {
      automatic,
      reviewed,
    }: {
      automatic?: { path: string; generation: number; delay: number };
      reviewed?: OpenResult;
    } = {},
  ): Promise<boolean> => {
    if (updateLocksEditing(get().appUpdate)) return false;
    const doc = acquireWritableSnapshot(id);
    if (automatic) {
      const { prefs, modal } = get();
      // A queued write may have waited behind a save, a reload or Save As.
      if (
        !prefs.autoSave ||
        prefs.autoSaveDelay !== automatic.delay ||
        modal ||
        !isAutoSaveCandidate(doc) ||
        doc.file.path !== automatic.path ||
        doc.generation !== automatic.generation ||
        isMutatingPath(doc.file.path)
      )
        return false;
    }
    if (!doc || !isTextDocument(doc)) return false;
    // Paged documents carry only a partial streamed preview; writing their
    // (partial/empty) canonicalText would produce truncated or empty files
    // (RR03). Reject at EVERY write entry point.
    if (doc.paged) {
      get().pushToast(t('pagedSaveDenied'));
      return false;
    }
    if (!doc.file || doc.file.path.startsWith('virtual:')) return performSaveAs(id);
    // Nothing to write: a double-fire (menu accelerator + keydown) or an
    // explicit second Cmd+S on a clean document must not touch the disk.
    if (!isDirty(doc)) return true;
    if (doc.externalChanged && !reviewed) {
      if (!automatic) reviewDiskChange(id);
      return false;
    }
    // Bind the request to the text/revision being written (R02): edits made
    // while the request is in flight keep the document dirty.
    const revisionAtSave = doc.revision;
    const textAtSave = doc.canonicalText;
    try {
      const { identity } = await invoke('save_text_document', {
        path: doc.file.path,
        kind: doc.kind,
        expectedToken: reviewed?.identity.fileToken ?? doc.file.fileToken,
        text: textAtSave,
        eol: doc.eol,
        hasBom: doc.hasBom,
      });
      // Capture input still held by an editor before updating the saved base.
      acquireWritableSnapshot(id);
      set((s) => ({
        docs: updateDoc(s.docs, id, {
          file: identity,
          savedRevision: revisionAtSave,
          recovered: false,
          externalChanged: null,
        }),
      }));
      await cleanSavedSessionTab(id);
      return true;
    } catch (e) {
      if (isFileError(e)) {
        if (e.code === 'EXTERNAL_MODIFICATION' || e.code === 'NOT_FOUND') {
          await refreshFromDisk(id, doc.file.path);
          if (!automatic && !reviewed) reviewDiskChange(id);
          return false;
        }
        get().pushToast(describeFileError(e));
        return false;
      }
      get().pushToast(t('saveFailed', { error: String(e) }));
      return false;
    }
  };

  const writeCopy = async (
    doc: DocRecord & { kind: TextFileKind },
    target: string,
    overwritePolicy: OverwritePolicy,
  ) => {
    if (updateLocksEditing(get().appUpdate)) return null;
    if (get().docs.some((other) => other.id !== doc.id && other.file?.path === target)) {
      get().pushToast(t('saveAsTargetAlreadyOpen'));
      return null;
    }
    if (savingAs.has(target) || isMutatingPath(target)) {
      get().pushToast(t('saveAsTargetBusy'));
      return null;
    }
    savingAs.add(target);
    try {
      const result = await invoke('save_text_document_as', {
        path: target,
        kind: doc.kind,
        text: doc.canonicalText,
        eol: doc.eol,
        hasBom: doc.hasBom,
        overwritePolicy,
      });
      if (result.kind === 'conflict') return result;
      const { identity } = result;
      const movedRoot = doc.kind === 'markdown';
      const bound = !movedRoot || (await rebindDocumentRoot(doc.id, identity.path));
      acquireWritableSnapshot(doc.id);
      set((s) => ({
        docs: updateDoc(s.docs, doc.id, {
          file: identity,
          savedRevision: doc.revision,
          recovered: false,
          externalChanged: null,
          ...(movedRoot && {
            assetRootRevision: (s.docs.find((d) => d.id === doc.id)?.assetRootRevision ?? 0) + 1,
          }),
        }),
      }));
      if (!bound) get().pushToast(t('imageRootFailed'));
      await cleanSavedSessionTab(doc.id);
      return result;
    } finally {
      savingAs.delete(target);
    }
  };

  const performSaveAs = async (id: string, destination?: string): Promise<boolean> => {
    if (updateLocksEditing(get().appUpdate)) return false;
    // Flush BEFORE anything else so the write snapshot includes the last
    // keystrokes (R04).
    let doc = acquireWritableSnapshot(id);
    if (!doc || !isTextDocument(doc)) return false;
    // Hard reject (RR03): the paged preview holds no full text — a "saved"
    // copy would be empty/partial, and overwriting the source path would
    // destroy the original content.
    if (doc.paged) {
      get().pushToast(t('pagedSaveAsDenied'));
      return false;
    }
    const originModal = get().modal;
    let target = destination ?? null;
    try {
      if (!target) {
        const suggested =
          doc.file?.displayName ??
          { markdown: 'untitled.md', json: 'untitled.json', text: 'untitled.txt' }[doc.kind];
        const picked = await invoke('pick_save_destination', {
          defaultName: suggested,
          kind: doc.kind,
        });
        if (!picked) return false; // user cancelled: keep buffer intact
        target = picked;
      }
      // Re-acquire AFTER the await (F03): input produced while the dialog was
      // open may still sit in editor debounce — re-reading the store alone
      // would write the pre-dialog snapshot. Kind/paged are re-validated too:
      // a reload during the dialog may have swapped the record.
      doc = acquireWritableSnapshot(id);
      if (!doc || !isTextDocument(doc) || get().modal !== originModal) return false;
      if (doc.paged) {
        get().pushToast(t('pagedSaveAsDenied'));
        return false;
      }
      if (target === doc.file?.path) {
        if (get().modal?.kind === 'conflict') {
          set((state) => ({
            modal: state.modal && { ...state.modal, message: 'diskConflictCopyOriginal' },
          }));
          return false;
        }
        return performSave(id);
      }
      const result = await writeCopy(doc, target, { kind: 'failIfExists' });
      if (result?.kind === 'saved') return true;
      if (result?.kind === 'conflict' && get().modal === originModal) {
        if (originModal?.kind === 'conflict') {
          set({ modal: { ...originModal, message: 'diskConflictCopyExists' } });
        } else {
          const pending =
            originModal?.kind === 'confirm-close' || originModal?.kind === 'confirm-folder'
              ? originModal
              : undefined;
          set({
            modal: {
              kind: 'overwrite',
              docId: id,
              targetPath: target,
              targetToken: result.targetToken,
              returnTo: pending,
            },
          });
        }
      }
      return false;
    } catch (e) {
      get().pushToast(
        isFileError(e) ? describeFileError(e) : t('saveAsFailed', { error: String(e) }),
      );
      return false;
    }
  };

  // A failed save may have opened conflict review. Stop at that document so
  // the pending workspace switch still belongs to that review.
  const saveBeforeLeaving = async () => {
    flushAllEditors();
    for (const doc of get().docs) {
      if (isDirty(doc) && !(await get().save(doc.id))) return false;
    }
    flushAllEditors();
    if (!get().docs.some(isDirty)) return true;
    get().pushToast(t('diskConflictSaveNewInput'));
    return false;
  };

  return {
    docs: [],
    activeId: null,
    split: null,
    welcomeTabOpen: true,
    modal: null,
    toasts: [],
    prefs: loadPrefs(),
    recentFiles: loadRecent(),
    projects: loadProjects(),
    addProject: (path) => {
      const paths = loadProjects();
      if (!paths.includes(path)) storeProjects([...paths, path]);
    },
    removeProject: (path) => {
      const remove = () => storeProjects(loadProjects().filter((project) => project !== path));
      void (async () => {
        const config = useSyncStore.getState().config ?? (await syncApi.getConfig());
        const binding = config.projects.find((project) => project.root === path);
        if (binding?.enabled)
          await syncApi.setProject(path, false, binding.remoteName, binding.autoIntervalSec);
        remove();
      })().catch(() => get().pushToast(t('errorUnknown')));
    },
    syncProjects: () => set({ projects: loadProjects() }),
    workspaceDir: null,
    explorerReveal: null,
    explorerVisible: true,
    folderSearch: null,
    openFolderSearch: (opts) => {
      const state = get();
      const workspace = state.explorerReveal?.root ?? state.workspaceDir;
      if (!workspace || hasBlockingDialog(state) || updateLocksEditing(state.appUpdate)) return;
      const source = opts?.source ?? 'shortcut';
      const path = opts?.path ?? workspace;
      const focusTarget = opts?.focusTarget ?? 'query';
      set((previous) => ({
        folderSearch: {
          workspace,
          path,
          request: (previous.folderSearch?.request ?? 0) + 1,
          source,
          focusTarget,
        },
      }));
    },
    closeFolderSearch: () => set({ folderSearch: null }),
    replaceInFolder: async ({
      root,
      query,
      replacement,
      useRegex,
      include,
      exclude,
      target,
      candidatePaths,
      preview,
    }) => {
      if (mutatingPaths.length) throw new Error(t('fileActionBusy'));
      if (!target && preview?.truncated) throw new Error(t('folderSearchIncomplete'));
      const affected = new Set(
        target ? [target.path] : preview?.files ? Object.keys(preview.files) : candidatePaths,
      );
      const affectedDocs = () =>
        get().docs.filter((doc) => doc.file && affected.has(doc.file.path));
      const conflictPaths: string[] = [];
      mutatingPaths = [target ? target.path : root];
      try {
        await Promise.all(
          affectedDocs().map((doc) => saveQueues.get(doc.id)?.catch(() => undefined)),
        );
        flushAllEditors();
        const dirtyPaths = get().docs.flatMap((doc) =>
          doc.file && isPathWithin(doc.file.path, root) && isDirty(doc) ? [doc.file.path] : [],
        );
        if (dirtyPaths.some((path) => affected.has(path))) {
          throw new Error(t('saveAffectedDocuments'));
        }
        const summary = await invoke('replace_folder_search', {
          root,
          query,
          replacement,
          showHiddenFiles: get().prefs.showHiddenFiles,
          useRegex,
          include,
          exclude,
          ...(target ? { target } : { preview, dirtyPaths }),
        });
        // Flush any keystrokes typed while the IPC call was in flight so clean-doc
        // reloads never overwrite fresh unsaved edits.
        flushAllEditors();
        for (const updated of summary.files) {
          const matchingDocs = get().docs.filter((doc) => doc.file?.path === updated.path);
          if (!matchingDocs.length) continue;
          const canonicalText = normalizeToLf(updated.text);
          let hasDirtyDraft = false;
          for (const doc of matchingDocs) {
            if (isDirty(doc)) {
              hasDirtyDraft = true;
              continue;
            }
            dropStashedRichEditor(doc.id);
            dropDocumentViewState(doc.id);
            const patch: Partial<DocRecord> = {
              file: updated.identity,
              canonicalText,
              eol: updated.eol,
              hasBom: updated.hasBom,
              mixedEol: updated.mixedEol,
              externalChanged: null,
              generation: doc.generation + 1,
            };
            if (doc.kind === 'markdown') {
              const guard = assessRichEditEligibility(canonicalText);
              patch.richEligibility = { allowed: guard.allowed, reasons: guard.reasons };
              if (doc.mode === 'wysiwyg' && (!guard.allowed || updated.mixedEol)) {
                patch.mode = 'source';
                patch.guardBanner = updated.mixedEol
                  ? 'richMixedEolDenied'
                  : 'richUnavailableSource';
              }
            }
            set((state) => ({
              docs: updateDoc(state.docs, doc.id, patch),
            }));
          }
          if (hasDirtyDraft) conflictPaths.push(updated.path);
        }
        return summary;
      } finally {
        mutatingPaths = [];
        for (const path of conflictPaths) {
          void get().markExternalChange(path);
        }
      }
    },
    settingsOpen: false,
    settingsSection: 'general',
    settingsReturnId: null,
    openSettings: (section, pane) => {
      const { activeId, split, docs, settingsReturnId } = get();
      if (activeId && activeId !== SETTINGS_TAB_ID) {
        const flushed = flushEditor(activeId);
        if (flushed !== null) get().applyEdit(activeId, flushed);
      }
      const nextReturn = activeId === SETTINGS_TAB_ID ? settingsReturnId : activeId;
      if (!split) {
        set({
          settingsOpen: true,
          settingsReturnId: nextReturn,
          activeId: SETTINGS_TAB_ID,
          ...(section ? { settingsSection: section } : {}),
        });
        return;
      }
      const norm = normalizeSplit(docs, split)!;
      const existing: PaneIndex | null = norm.panes[0].settingsTabOpen
        ? 0
        : norm.panes[1].settingsTabOpen
          ? 1
          : null;
      const targetPane: PaneIndex = existing ?? pane ?? norm.activePane;
      const panes: [PaneState, PaneState] = [
        { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
        { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
      ];
      panes[targetPane] = {
        ...panes[targetPane],
        settingsTabOpen: true,
        activeId: SETTINGS_TAB_ID,
      };
      set({
        split: { ...norm, activePane: targetPane, panes },
        settingsOpen: true,
        settingsReturnId: nextReturn,
        activeId: SETTINGS_TAB_ID,
        welcomeTabOpen: panes[targetPane].welcomeTabOpen,
        ...(section ? { settingsSection: section } : {}),
      });
    },
    closeSettings: (pane) => {
      useSyncStore.getState().clearOpenRuleRoots();
      const { settingsOpen, docs, activeId, split, welcomeTabOpen, settingsReturnId } = get();
      if (!settingsOpen) return;
      if (!split) {
        const fallback =
          settingsReturnId &&
          settingsReturnId !== SETTINGS_TAB_ID &&
          docs.some((d) => d.id === settingsReturnId)
            ? settingsReturnId
            : settingsReturnId === null && welcomeTabOpen
              ? null
              : (docs.at(-1)?.id ?? (welcomeTabOpen ? null : null));
        set({
          settingsOpen: false,
          settingsReturnId: null,
          activeId: activeId === SETTINGS_TAB_ID ? fallback : activeId,
        });
        return;
      }
      const norm = normalizeSplit(docs, split)!;
      const targetPane: PaneIndex =
        pane ?? (norm.panes[0].settingsTabOpen ? 0 : norm.panes[1].settingsTabOpen ? 1 : 0);
      const target = norm.panes[targetPane];
      if (!target.settingsTabOpen) return;
      if (target.docIds.length === 0 && !target.welcomeTabOpen) {
        const other = norm.panes[targetPane === 0 ? 1 : 0];
        set({
          split: null,
          activeId: other.activeId,
          welcomeTabOpen: other.welcomeTabOpen,
          settingsOpen: false,
          settingsReturnId: null,
        });
        return;
      }
      const returnId =
        settingsReturnId && target.docIds.includes(settingsReturnId) ? settingsReturnId : null;
      const nextPaneActive =
        target.activeId === SETTINGS_TAB_ID
          ? settingsReturnId === null && target.welcomeTabOpen
            ? null
            : (returnId ?? target.docIds.at(-1) ?? null)
          : target.activeId;
      const panes: [PaneState, PaneState] = [
        { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
        { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
      ];
      panes[targetPane] = {
        ...target,
        settingsTabOpen: false,
        activeId: nextPaneActive,
      };
      set({
        split: { ...norm, panes },
        settingsOpen: false,
        settingsReturnId: null,
        activeId: targetPane === norm.activePane ? nextPaneActive : activeId,
        welcomeTabOpen: panes[norm.activePane].welcomeTabOpen,
      });
    },
    setSettingsSection: (section) => set({ settingsSection: section }),
    markdownPrint: null,
    openMarkdownPrint: (docId) => {
      const state = get();
      if (hasBlockingDialog(state)) return;
      const targetId = typeof docId === 'string' ? docId : state.activeId;
      const doc = state.docs.find((entry) => entry.id === targetId);
      if (doc?.kind !== 'markdown' || doc.paged) return;
      set({
        markdownPrint: {
          documentId: doc.id,
          text: flushEditor(doc.id, 'snapshot') ?? doc.canonicalText,
        },
      });
    },
    closeMarkdownPrint: () => set({ markdownPrint: null }),
    appUpdate: INITIAL_UPDATE_STATE,
    updateConfig: null,
    updateConfigError: null,

    openPaths: async (paths, opts) => {
      const epoch = workspaceEpoch;
      const canOpen = () =>
        !closingWindow &&
        !updateLocksEditing(get().appUpdate) &&
        epoch === workspaceEpoch &&
        opts?.canOpen?.() !== false;
      const restored = opts?.restoredTab;
      const preview = restored?.preview ?? opts?.preview ?? false;
      const navigate = (id: string) => {
        if (opts?.markdownFragment) get().requestMarkdownNavigation(id, opts.markdownFragment);
        const location = opts?.textLocation;
        if (!location) return;
        const doc = get().docs.find((entry) => entry.id === id);
        if (!doc || doc.paged || !isTextDocument(doc)) return;
        if (doc.kind === 'markdown') get().setMode(id, 'source');
        if (doc.kind === 'json') get().setJsonMode(id, 'raw');
        const epoch = activationEpoch;
        set((s) => ({
          docs: updateDoc(s.docs, id, {
            textNavigation: {
              location: { ...location },
              isCurrent: () => epoch === activationEpoch,
            },
          }),
        }));
      };
      const activateExisting = (doc: DocRecord) => {
        if (restored) return;
        // An explicit open upgrades the preview even if it races the first read.
        if (!preview && doc.preview) get().keepPreview(doc.id);
        if (opts?.editNewMarkdown && doc.mode === 'read') get().setMode(doc.id, 'wysiwyg');
        get().activate(doc.id);
        navigate(doc.id);
      };
      for (const path of paths) {
        if (!canOpen()) return;
        if (isMutatingPath(path)) continue;
        if (targetIsBeingSaved(path, !!restored)) continue;
        const existing = get().docs.find((d) => d.file?.path === path);
        if (existing) {
          activateExisting(existing);
          continue;
        }
        try {
          const open = await openDocumentOnce(path, opts?.exactPath);
          if (!canOpen()) return;
          if (isMutatingPath(open.identity.path)) continue;
          if (targetIsBeingSaved(open.identity.path, !!restored)) continue;
          const moved = await followMovedDocument(open, canOpen);
          if (!canOpen()) return;
          if (moved) {
            activateExisting(moved);
            if (!restored) recordRecent(open.identity.path, false, moved.file!.path);
            await rebindMovedDocument(moved, open.identity.path);
            continue;
          }
          if (isMutatingPath(open.identity.path)) continue;
          if (targetIsBeingSaved(open.identity.path, !!restored)) continue;
          // Re-check duplicates AFTER the await (G02): an equivalent path
          // (different string, same file → same canonical identity) may have
          // created a tab while this request was in flight — the pre-await
          // check could not see it. Focus the existing tab; no second buffer,
          // no second root bind / asset registration for the same file.
          const dup = get().docs.find((d) => d.file?.path === open.identity.path);
          if (dup) {
            activateExisting(dup);
            continue;
          }
          // VSCode semantics: a preview tab replaces the previous preview tab
          // in the active pane. Flush first and judge dirty AFTER, so the last
          // debounce input is never silently dropped (R05); an edited preview
          // gets pinned instead of deleted.
          if (preview && restored && get().docs.some((doc) => doc.preview)) continue;
          let stalePreviewIds: string[] = [];
          if (preview) {
            const activePanePreviewDocs = () => {
              const current = get();
              const paneDocs = getPaneDocs(current, getActivePaneIndex(current));
              return paneDocs.filter((doc) => doc.preview);
            };
            for (const cand of activePanePreviewDocs()) {
              const flushed = flushEditor(cand.id);
              if (flushed !== null) get().applyEdit(cand.id, flushed);
            }
            const candidates = activePanePreviewDocs();
            const dirtyPreviewIds = new Set(
              candidates.filter((doc) => isDirty(doc)).map((doc) => doc.id),
            );
            stalePreviewIds = candidates
              .filter((doc) => !dirtyPreviewIds.has(doc.id))
              .map((doc) => doc.id);
            if (dirtyPreviewIds.size > 0) {
              set((s) => ({
                docs: s.docs.map((doc) =>
                  dirtyPreviewIds.has(doc.id) ? { ...doc, preview: false } : doc,
                ),
              }));
            }
          }
          const id = nextId();
          const doc = docFromOpenResult(id, open);
          doc.preview = preview;
          doc.pinned = restored?.pinned ?? false;
          if (
            opts?.editNewMarkdown &&
            doc.kind === 'markdown' &&
            !doc.paged &&
            !doc.mixedEol &&
            doc.richEligibility.allowed
          ) {
            doc.mode = 'wysiwyg';
          }
          const removableIds = new Set(
            stalePreviewIds.filter((staleId) => {
              const existingDoc = get().docs.find((entry) => entry.id === staleId);
              return existingDoc && !isDirty(existingDoc);
            }),
          );
          for (const staleId of removableIds) {
            releaseDoc(staleId);
          }
          set((s) => {
            const firstRemovedIdx =
              removableIds.size > 0 ? s.docs.findIndex((entry) => removableIds.has(entry.id)) : -1;
            const remainingDocs = s.docs.filter((entry) => !removableIds.has(entry.id));
            const nextDocs =
              firstRemovedIdx >= 0
                ? [
                    ...remainingDocs.slice(0, firstRemovedIdx),
                    doc,
                    ...remainingDocs.slice(firstRemovedIdx),
                  ]
                : [...remainingDocs, doc];
            if (!s.split) {
              return { docs: nextDocs, activeId: restored ? s.activeId : id };
            }
            const norm = normalizeSplit(s.docs, s.split)!;
            const targetPane = norm.activePane;
            const panes: [PaneState, PaneState] = [
              { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
              { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
            ];
            const pane = panes[targetPane];
            const firstPaneRemovedIdx =
              removableIds.size > 0
                ? pane.docIds.findIndex((entryId) => removableIds.has(entryId))
                : -1;
            const remainingPaneIds = pane.docIds.filter((entryId) => !removableIds.has(entryId));
            pane.docIds =
              firstPaneRemovedIdx >= 0
                ? [
                    ...remainingPaneIds.slice(0, firstPaneRemovedIdx),
                    id,
                    ...remainingPaneIds.slice(firstPaneRemovedIdx),
                  ]
                : [...remainingPaneIds, id];
            if (!restored) pane.activeId = id;
            const nextSplit: DocumentSplit = { ...norm, panes };
            return {
              docs: nextDocs,
              split: nextSplit,
              activeId: restored ? s.activeId : id,
              welcomeTabOpen: panes[nextSplit.activePane].welcomeTabOpen,
            };
          });
          if (!restored) navigate(id);
          if (open.kind === 'image') {
            try {
              await invoke('bind_document_root', { documentId: id, path });
              const asset = await invoke('register_asset', { documentId: id, reference: path });
              set((s) => ({
                docs: updateDoc(s.docs, id, { assetId: asset.assetId, imageMime: asset.mime }),
              }));
            } catch (e) {
              set((s) => ({
                docs: updateDoc(s.docs, id, {
                  assetError: isFileError(e) ? describeFileError(e) : String(e),
                }),
              }));
            }
          }
          if (open.kind === 'markdown') {
            // Relative image references resolve against the document's own
            // directory (R09: previously only image docs bound a root). A
            // failed bind just leaves relative images unresolved.
            void rebindDocumentRoot(id, open.identity.path).then((bound) => {
              const current = get().docs.find((entry) => entry.id === id);
              if (bound && current?.file?.path === open.identity.path) {
                set((s) => ({
                  docs: updateDoc(s.docs, id, { assetRootRevision: current.assetRootRevision + 1 }),
                }));
              }
            });
          }
          if (!restored) recordRecent(open.identity.path, false);
        } catch (e) {
          if (restored || !canOpen()) continue;
          get().pushToast(
            t('openNamedFailed', {
              name: path.split(/[\\/]/).pop() ?? path,
              error: isFileError(e) ? describeFileError(e) : String(e),
            }),
          );
        }
      }
    },

    openNewMarkdown: (pane) => get().openNewDocument('markdown', pane),

    openNewDocument: (kind, targetPane) => {
      const id = nextId();
      const doc = newUntitledDocument(id, kind);
      set((s) => {
        const docs = [...s.docs, doc];
        if (!s.split) return { docs, activeId: id };
        const norm = normalizeSplit(s.docs, s.split)!;
        const paneIndex = targetPane ?? norm.activePane;
        const panes: [PaneState, PaneState] = [
          { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
          { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
        ];
        panes[paneIndex].docIds.push(id);
        panes[paneIndex].activeId = id;
        return {
          docs,
          split: { ...norm, activePane: paneIndex, panes },
          activeId: id,
          welcomeTabOpen: panes[paneIndex].welcomeTabOpen,
        };
      });
    },

    openTextDoc: (name, text) => {
      const id = nextId();
      const doc = newUntitledMarkdown(id);
      doc.file = {
        path: `virtual:/${name}`,
        displayName: name,
        kind: 'markdown',
        fileToken: 'virtual',
        sizeBytes: text.length,
        modifiedAtMs: 0,
      };
      doc.canonicalText = text;
      const guard = assessRichEditEligibility(text);
      doc.richEligibility = { allowed: guard.allowed, reasons: guard.reasons };
      if (!guard.allowed) {
        doc.mode = 'source';
        doc.guardBanner = 'richUnavailableSource';
      }
      set((s) => {
        const docs = [...s.docs, doc];
        if (!s.split) return { docs, activeId: id };
        const norm = normalizeSplit(s.docs, s.split)!;
        const paneIndex = norm.activePane;
        const panes: [PaneState, PaneState] = [
          { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
          { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
        ];
        panes[paneIndex].docIds.push(id);
        panes[paneIndex].activeId = id;
        return {
          docs,
          split: { ...norm, panes },
          activeId: id,
          welcomeTabOpen: panes[paneIndex].welcomeTabOpen,
        };
      });
      return id;
    },

    openFromExplorer: async (path, pin) => {
      // Single-click previews; double-click pins. An existing tab is focused
      // and pinned on double-click; a preview is replaced on next preview.
      const existing = get().docs.find((d) => d.file?.path === path);
      if (existing) {
        if (pin && existing.preview) {
          set((s) => ({ docs: updateDoc(s.docs, existing.id, { preview: false }) }));
        }
        get().activate(existing.id);
        return;
      }
      await get().openPaths([path], { preview: !pin });
    },

    openFolder: async () => {
      const dir = await invoke('pick_folder');
      if (!dir) return; // cancelled
      await get().switchFolder(dir);
    },

    setAppUpdate: (appUpdate) => {
      const previous = get().appUpdate;
      if (
        isUpdateState(appUpdate) &&
        (appUpdate.revision === undefined || appUpdate.revision > (previous.revision ?? -1))
      ) {
        updateRevision++;
        set({ appUpdate });
      }
    },

    setUpdateConfigSnapshot: (updateConfig) => {
      if (
        isUpdateConfig(updateConfig) &&
        updateConfig.revision > (get().updateConfig?.revision ?? -1)
      ) {
        set({ updateConfig, updateConfigError: null });
      }
    },

    initializeUpdateConfig: (main) => {
      initializeAsMain = main;
      if (initializingUpdateConfig) return initializingUpdateConfig;
      set({ updateConfigError: null });
      initializingUpdateConfig = (async () => {
        try {
          const next = main
            ? await invoke('initialize_update_config', { legacyAutoCheck: get().prefs.autoUpdate })
            : await invoke('get_update_config');
          if (isUpdateConfig(next)) get().setUpdateConfigSnapshot(next);
          else if (main || next !== null) throw new Error('Invalid update configuration snapshot.');
        } catch (error) {
          if (!get().updateConfig) set({ updateConfigError: String(error) });
        }
        await get().syncUpdateState();
        if (main && get().updateConfig) await get().checkForUpdate(false);
      })().finally(() => {
        initializingUpdateConfig = null;
      });
      return initializingUpdateConfig;
    },

    retryUpdateConfig: () => get().initializeUpdateConfig(initializeAsMain),

    saveUpdateConfig: async ({ revision, ...config }) => {
      if (!get().updateConfig) throw new Error(t('updateConfigWaiting'));
      const next = await invoke('set_update_config', {
        config,
        expectedRevision: revision,
      });
      get().setUpdateConfigSnapshot(next);
      await get().syncUpdateState();
    },

    syncUpdateState: async () => {
      const rev = updateRevision;
      try {
        const next = await invoke('get_update_state');
        if (next?.revision !== undefined || rev === updateRevision) get().setAppUpdate(next);
      } catch {
        /* ignore when updater state is unavailable */
      }
    },

    checkForUpdate: async (manual = false) => {
      const config = get().updateConfig;
      if (!config || (!manual && !config.autoCheck)) return;
      const rev = updateRevision;
      try {
        const next = await invoke('check_for_update', manual ? { manual: true } : undefined);
        if (next?.revision !== undefined || rev === updateRevision) get().setAppUpdate(next);
      } catch (error) {
        if (manual) {
          const message = isFileError(error)
            ? describeFileError(error)
            : error instanceof Error
              ? error.message
              : String(error);
          get().pushToast(t('updateCheckFailed', { error: message }));
        }
      }
    },

    installUpdate: async (candidate) => {
      try {
        await invoke('install_update', candidate);
      } catch (error) {
        await get().syncUpdateState();
        get().pushToast(
          t('updateInstallFailed', {
            error: isFileError(error) ? describeFileError(error) : String(error),
          }),
        );
      }
    },

    prepareUpdateWindow: async (installationId) => {
      if (preparedInstallationId === installationId) return;
      preparedInstallationId = installationId;
      const isCurrent = () => {
        const { status, installationId: active } = get().appUpdate;
        return status === 'preparing' && active === installationId;
      };
      preparingUpdateWindow = preparingUpdateWindow.then(async () => {
        await Promise.allSettled(saveQueues.values());
        if (!isCurrent()) return;
        let error: string | undefined;
        try {
          await persistUnsavedSession(true);
        } catch (failure) {
          error = isFileError(failure) ? describeFileError(failure) : String(failure);
        }
        if (isCurrent()) {
          await invoke('confirm_update_window', { installationId, error }).catch(console.error);
        }
      });
      await preparingUpdateWindow;
    },

    restoreUnsavedSession: async (canRestore) => {
      if (!canRestore()) return false;
      const raw = await invoke('load_unsaved_session').catch(() => null);
      const snapshot = parseUnsavedSession(raw);
      if (!snapshot || !canRestore()) return false;
      if (snapshot.workspaceDir && !get().workspaceDir) {
        const [authorizedDir] = await invoke('authorize_paths', {
          paths: [snapshot.workspaceDir],
        }).catch(() => []);
        if (!canRestore()) return false;
        if (
          authorizedDir &&
          (await invoke('path_is_directory', { path: authorizedDir }).catch(() => false)) &&
          canRestore()
        ) {
          await enterFolder(authorizedDir);
          if (!canRestore()) return false;
        }
      }

      let activeRestoredId: string | null = null;
      let firstRestoredId: string | null = null;

      for (const tab of snapshot.tabs) {
        if (!canRestore()) return false;

        const id = tab.tabId ?? nextId();
        if (get().docs.some((doc) => doc.id === id)) continue;

        const clean = (path: string) =>
          get().docs.find((doc) => doc.file?.path === path && !isDirty(doc));
        let change: DiskChange | null = null;
        if (tab.path) {
          const [authorized] = await invoke('authorize_paths', { paths: [tab.path] }).catch(
            () => [],
          );
          if (!canRestore()) return false;
          if (authorized === tab.path) change = await readDisk(authorized);
          if (!canRestore()) return false;
        }

        const opened = change?.kind === 'changed' ? change.disk : null;
        const base = opened ? docFromOpenResult(id, opened) : newUntitledMarkdown(id);
        base.kind = tab.kind;
        const existing = opened && clean(opened.identity.path);
        const fresh = applyUnsavedOverlay(base, tab, change);
        sessionTabs.add(id);
        const current = existing ? acquireWritableSnapshot(existing.id) : null;
        if (current && !isDirty(current)) {
          releaseDoc(current.id);
          set((state) => {
            const nextDocs = state.docs.map((doc) => (doc.id === current.id ? fresh : doc));
            if (!state.split) {
              return {
                docs: nextDocs,
                activeId: state.activeId === current.id ? fresh.id : state.activeId,
              };
            }
            const norm = normalizeSplit(state.docs, state.split)!;
            const replaceInPane = (pane: PaneState): PaneState => ({
              ...pane,
              docIds: pane.docIds.map((entryId) => (entryId === current.id ? fresh.id : entryId)),
              activeId: pane.activeId === current.id ? fresh.id : pane.activeId,
            });
            const panes: [PaneState, PaneState] = [
              replaceInPane(norm.panes[0]),
              replaceInPane(norm.panes[1]),
            ];
            return {
              docs: nextDocs,
              activeId: state.activeId === current.id ? fresh.id : state.activeId,
              split: { ...norm, panes },
            };
          });
        } else {
          set((state) => {
            const nextDocs = [...state.docs, fresh];
            if (!state.split) return { docs: nextDocs };
            const norm = normalizeSplit(state.docs, state.split)!;
            const panes: [PaneState, PaneState] = [
              { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
              { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
            ];
            panes[norm.activePane].docIds.push(fresh.id);
            return { docs: nextDocs, split: { ...norm, panes } };
          });
        }
        if (opened && fresh.kind === 'markdown') {
          void rebindDocumentRoot(id, opened.identity.path).then((bound) => {
            const current = get().docs.find(
              (doc) => doc.id === id && doc.file?.path === opened.identity.path,
            );
            if (bound && current)
              set((state) => ({
                docs: updateDoc(state.docs, id, {
                  assetRootRevision: current.assetRootRevision + 1,
                }),
              }));
          });
        }
        firstRestoredId ??= id;
        if (tab.active) activeRestoredId = id;
      }

      const targetId = activeRestoredId ?? firstRestoredId;
      if (targetId) get().activate(targetId);
      return firstRestoredId !== null;
    },

    restoreLastSession: async (canRestore, canOpenLast = () => true) => {
      if (await get().restoreUnsavedSession(canRestore)) return;
      const entry = loadLastOpen() ?? (get().prefs.recentFilesEnabled ? loadRecent()[0] : null);
      const canOpen = () =>
        canRestore() && canOpenLast() && !get().workspaceDir && get().docs.length === 0;
      if (!entry || !canOpen()) return;
      const [path] = await invoke('authorize_paths', { paths: [entry.path] }).catch(() => []);
      if (!path || !canOpen()) return;
      if (entry.directory) {
        if ((await invoke('path_is_directory', { path }).catch(() => false)) && canOpen())
          await get().switchFolder(path);
      } else {
        await get().openPaths([path], { canOpen });
      }
    },

    openNativeBatches: async (batches) => {
      for (const { source, items } of batches) {
        await waitUntilModalCloses();
        if (closingWindow) return;
        const files: string[] = [];
        // Resolve workspace choices first so switching projects cannot close
        // files already opened from this batch. Files keep their input order.
        for (const item of items) {
          if (item.kind === 'error') {
            onOpenError(item.path, item.error);
          } else if (item.kind === 'file') {
            files.push(item.path);
          } else {
            const { path } = item;
            try {
              await ensureFolder(path);
              await waitUntilModalCloses();
              if (closingWindow) return;
              if (path === get().workspaceDir || (!get().workspaceDir && !get().docs.length)) {
                await switchFolder(path);
              } else if (source === 'launch') {
                await invoke('open_folder_window', { path });
              } else {
                set({ modal: { kind: 'open-folder-window', docId: '', targetPath: path } });
              }
              await waitUntilModalCloses();
              if (closingWindow) return;
            } catch (error) {
              onOpenError(path, error);
            }
          }
        }
        await get().openPaths(files);
      }
    },

    switchFolder,

    closeFolder: () => {
      if (!get().workspaceDir && !get().explorerReveal) return;
      workspaceEpoch++;
      restoringWorkspace = false;
      set(({ modal }) => ({
        workspaceDir: null,
        explorerReveal: null,
        folderSearch: null,
        modal: modal?.kind === 'quick-open' || modal?.kind === 'move-entry' ? null : modal,
      }));
    },
    setExplorerVisible: (explorerVisible) => set({ explorerVisible }),
    revealInExplorer: async (path) => {
      const { workspaceDir } = get();
      const parent = parentPath(path);
      if (!parent) return;
      const [root] =
        workspaceDir && isPathWithin(path, workspaceDir)
          ? [workspaceDir]
          : await invoke('authorize_paths', { paths: [parent] });
      if (
        root &&
        get().workspaceDir === workspaceDir &&
        get().docs.some((doc) => diskPath(doc) === path)
      ) {
        set({ explorerVisible: true, explorerReveal: { root, path } });
      }
    },

    saveAll: async () => {
      // Flush every text editor first: pending debounced input
      // must land in the store before dirty is judged — filtering first
      // silently skipped clean-but-just-typed docs.
      flushAllEditors();
      let saved = 0;
      for (const doc of get().docs) {
        if (isTextDocument(doc) && isDirty(doc)) {
          const ok = await get().save(doc.id);
          if (ok) saved++;
        }
      }
      return saved;
    },

    activate: (id, pane) => {
      // Flush before switching tabs so the outgoing editor's state is captured.
      const { activeId: outgoing, split, docs } = get();
      if (!split) {
        if (id === outgoing) return;
        if (outgoing && outgoing !== SETTINGS_TAB_ID) {
          const flushed = flushEditor(outgoing);
          if (flushed !== null) get().applyEdit(outgoing, flushed);
        }
        set({ activeId: id });
        return;
      }
      const norm = normalizeSplit(docs, split)!;
      const owner: PaneIndex =
        id === SETTINGS_TAB_ID
          ? norm.panes[0].settingsTabOpen
            ? 0
            : norm.panes[1].settingsTabOpen
              ? 1
              : (pane ?? norm.activePane)
          : id !== null
            ? norm.panes[0].docIds.includes(id)
              ? 0
              : norm.panes[1].docIds.includes(id)
                ? 1
                : (pane ?? norm.activePane)
            : (pane ?? norm.activePane);
      const targetPaneState = norm.panes[owner];
      if (owner === norm.activePane && targetPaneState.activeId === id && outgoing === id) return;
      if (outgoing && outgoing !== id && outgoing !== SETTINGS_TAB_ID) {
        const flushed = flushEditor(outgoing);
        if (flushed !== null) get().applyEdit(outgoing, flushed);
      }
      const panes: [PaneState, PaneState] = [
        { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
        { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
      ];
      panes[owner] = { ...panes[owner], activeId: id };
      set({
        activeId: id,
        welcomeTabOpen: panes[owner].welcomeTabOpen,
        split: { ...norm, activePane: owner, panes },
      });
    },

    splitTab: (id, direction) => {
      flushAllEditors();
      const { docs, activeId, split, welcomeTabOpen, settingsOpen } = get();
      if (id === SETTINGS_TAB_ID || !docs.some((doc) => doc.id === id)) return;

      if (!split) {
        const docIds = docs.map((doc) => doc.id);
        const remainingIds = docIds.filter((entryId) => entryId !== id);
        if (remainingIds.length > 0 || welcomeTabOpen || settingsOpen) {
          const pane0Active =
            activeId &&
            activeId !== id &&
            (remainingIds.includes(activeId) || (activeId === SETTINGS_TAB_ID && settingsOpen))
              ? activeId
              : (neighborDocId(docs, docIds, id, welcomeTabOpen) ??
                (!welcomeTabOpen && settingsOpen ? SETTINGS_TAB_ID : null));
          const unpinIds = new Set<string>([id]);
          if (pane0Active && pane0Active !== SETTINGS_TAB_ID) unpinIds.add(pane0Active);
          const updatedDocs = docs.map((doc) =>
            doc.preview && unpinIds.has(doc.id) ? { ...doc, preview: false } : doc,
          );
          const nextSplit: DocumentSplit = {
            direction,
            activePane: 1,
            panes: [
              {
                docIds: remainingIds,
                activeId: pane0Active,
                welcomeTabOpen,
                settingsTabOpen: settingsOpen,
              },
              { docIds: [id], activeId: id, welcomeTabOpen: false, settingsTabOpen: false },
            ],
          };
          set({
            docs: syncDocsWithSplit(updatedDocs, nextSplit),
            activeId: id,
            welcomeTabOpen: false,
            split: nextSplit,
          });
        } else {
          // Only one document is open with no welcome tab: keep it in pane 0
          // (respecting canonical single-editor ownership) and focus an empty
          // pane 1 ready for the user to open or drag another file.
          const updatedDocs = docs.map((doc) =>
            doc.preview && doc.id === id ? { ...doc, preview: false } : doc,
          );
          const nextSplit: DocumentSplit = {
            direction,
            activePane: 1,
            panes: [
              { docIds: [id], activeId: id, welcomeTabOpen: false, settingsTabOpen: false },
              { docIds: [], activeId: null, welcomeTabOpen: false, settingsTabOpen: false },
            ],
          };
          set({
            docs: updatedDocs,
            activeId: null,
            welcomeTabOpen: false,
            split: nextSplit,
          });
        }
        return;
      }

      const norm = normalizeSplit(docs, split)!;
      const sourcePane: PaneIndex = norm.panes[1].docIds.includes(id) ? 1 : 0;
      const targetPane: PaneIndex = sourcePane === 0 ? 1 : 0;
      const updatedDocs = docs.map((doc) =>
        doc.preview && doc.id === id ? { ...doc, preview: false } : doc,
      );
      const panes: [PaneState, PaneState] = [
        { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
        { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
      ];

      if (direction !== norm.direction) {
        panes[sourcePane].activeId = id;
        set({
          docs: updatedDocs,
          activeId: id,
          welcomeTabOpen: panes[sourcePane].welcomeTabOpen,
          split: { direction, activePane: sourcePane, panes },
        });
        return;
      }

      const source = panes[sourcePane];
      const target = panes[targetPane];
      if (source.docIds.length > 1 || source.welcomeTabOpen || source.settingsTabOpen) {
        const nextSourceIds = source.docIds.filter((entryId) => entryId !== id);
        const nextSourceActive =
          source.activeId === id
            ? (neighborDocId(updatedDocs, source.docIds, id, source.welcomeTabOpen) ??
              (!source.welcomeTabOpen && source.settingsTabOpen ? SETTINGS_TAB_ID : null))
            : source.activeId;
        panes[sourcePane] = {
          ...source,
          docIds: nextSourceIds,
          activeId: nextSourceActive,
        };
        panes[targetPane] = {
          ...target,
          docIds: [...target.docIds, id],
          activeId: id,
        };
        const nextSplit: DocumentSplit = { direction, activePane: targetPane, panes };
        set({
          docs: syncDocsWithSplit(updatedDocs, nextSplit),
          activeId: id,
          welcomeTabOpen: panes[targetPane].welcomeTabOpen,
          split: nextSplit,
        });
        return;
      }

      panes[sourcePane].activeId = id;
      set({
        docs: updatedDocs,
        activeId: id,
        welcomeTabOpen: panes[sourcePane].welcomeTabOpen,
        split: { direction, activePane: sourcePane, panes },
      });
    },

    focusPane: (pane) => {
      const { activeId, split, docs } = get();
      if (!split || pane === split.activePane) return;
      const norm = normalizeSplit(docs, split)!;
      if (activeId && activeId !== SETTINGS_TAB_ID) {
        const flushed = flushEditor(activeId);
        if (flushed !== null) get().applyEdit(activeId, flushed);
      }
      const target = norm.panes[pane];
      set({
        split: { ...norm, activePane: pane },
        activeId: target.activeId,
        welcomeTabOpen: target.welcomeTabOpen,
      });
    },

    closePane: (pane) => {
      if (!get().split) return;
      flushAllEditors();
      const { docs, split } = get();
      if (!split) return;
      set(mergeSplitPanes(docs, split, pane));
    },

    keepPreview: (id) => set((state) => ({ docs: updateDoc(state.docs, id, { preview: false }) })),

    togglePinned: (id) =>
      set((state) => {
        const doc = state.docs.find((entry) => entry.id === id);
        if (!doc) return state;
        const others = state.docs.filter((entry) => entry.id !== id);
        const updated = { ...doc, pinned: !doc.pinned, preview: false };
        const firstRegular = others.findIndex((entry) => !entry.pinned);
        const position = firstRegular < 0 ? others.length : firstRegular;
        const nextDocs = [...others.slice(0, position), updated, ...others.slice(position)];
        if (!state.split) return { docs: nextDocs };
        const norm = normalizeSplit(state.docs, state.split)!;
        const byId = new Map(nextDocs.map((entry) => [entry.id, entry]));
        const panes: [PaneState, PaneState] = [
          { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
          { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
        ];
        const owner: PaneIndex = panes[1].docIds.includes(id) ? 1 : 0;
        const paneOthers = panes[owner].docIds.filter((entryId) => entryId !== id);
        const firstPaneRegular = paneOthers.findIndex((entryId) => !byId.get(entryId)?.pinned);
        const panePos = firstPaneRegular < 0 ? paneOthers.length : firstPaneRegular;
        panes[owner].docIds = [...paneOthers.slice(0, panePos), id, ...paneOthers.slice(panePos)];
        return {
          docs: nextDocs,
          split: { ...norm, panes },
        };
      }),

    moveTab: (id, targetId) =>
      set((state) => {
        const from = state.docs.findIndex((doc) => doc.id === id);
        const to = state.docs.findIndex((doc) => doc.id === targetId);
        const source = state.docs[from];
        const target = state.docs[to];
        if (!source || !target || from === to || source.pinned !== target.pinned) return state;
        if (!state.split) {
          const docs = [...state.docs];
          docs.splice(from, 1);
          docs.splice(to, 0, source);
          return { docs };
        }
        const norm = normalizeSplit(state.docs, state.split)!;
        const sourcePane = norm.panes[0].docIds.includes(id) ? 0 : 1;
        const targetPane = norm.panes[0].docIds.includes(targetId) ? 0 : 1;
        if (sourcePane !== targetPane) return state;
        const panes: [PaneState, PaneState] = [
          { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
          { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
        ];
        const paneIds = panes[sourcePane].docIds;
        const paneFrom = paneIds.indexOf(id);
        const paneTo = paneIds.indexOf(targetId);
        if (paneFrom < 0 || paneTo < 0 || paneFrom === paneTo) return state;
        paneIds.splice(paneFrom, 1);
        paneIds.splice(paneTo, 0, id);
        const nextSplit: DocumentSplit = { ...norm, panes };
        return {
          docs: syncDocsWithSplit(state.docs, nextSplit),
          split: nextSplit,
        };
      }),

    moveTabToPane: (id, targetPane, targetId, edge = 'end') => {
      flushAllEditors();
      set((state) => {
        if (!state.split) return state;
        const norm = normalizeSplit(state.docs, state.split)!;
        const sourceDoc = state.docs.find((doc) => doc.id === id);
        if (!sourceDoc) return state;
        const sourcePane: PaneIndex = norm.panes[1].docIds.includes(id) ? 1 : 0;
        if (sourcePane === targetPane) {
          if (!targetId || targetId === id) return state;
          const targetDoc = state.docs.find((doc) => doc.id === targetId);
          if (!targetDoc || targetDoc.pinned !== sourceDoc.pinned) return state;
          const panes: [PaneState, PaneState] = [
            { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
            { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
          ];
          const ids = panes[sourcePane].docIds;
          const from = ids.indexOf(id);
          const to = ids.indexOf(targetId);
          if (from < 0 || to < 0 || from === to) return state;
          ids.splice(from, 1);
          ids.splice(to, 0, id);
          const nextSplit: DocumentSplit = { ...norm, panes };
          return { docs: syncDocsWithSplit(state.docs, nextSplit), split: nextSplit };
        }
        const panes: [PaneState, PaneState] = [
          { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
          { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
        ];
        const source = panes[sourcePane];
        const target = panes[targetPane];
        const remainingSourceIds = source.docIds.filter((entryId) => entryId !== id);
        const byId = new Map(state.docs.map((doc) => [doc.id, doc]));
        const targetDoc = targetId ? byId.get(targetId) : undefined;
        let insertIndex: number;
        if (targetId && targetDoc && targetDoc.pinned === sourceDoc.pinned) {
          const anchor = target.docIds.indexOf(targetId);
          insertIndex =
            anchor >= 0 ? (edge === 'start' ? anchor : anchor + 1) : target.docIds.length;
        } else if (sourceDoc.pinned) {
          const firstRegular = target.docIds.findIndex((entryId) => !byId.get(entryId)?.pinned);
          insertIndex = firstRegular < 0 ? target.docIds.length : firstRegular;
        } else {
          insertIndex = target.docIds.length;
        }
        const nextTargetIds = [
          ...target.docIds.slice(0, insertIndex),
          id,
          ...target.docIds.slice(insertIndex),
        ];
        // Moving the last tab out of a pane collapses the split cleanly.
        if (remainingSourceIds.length === 0 && !source.welcomeTabOpen && !source.settingsTabOpen) {
          const collapsedSplit: DocumentSplit = {
            ...norm,
            activePane: targetPane,
            panes:
              targetPane === 0
                ? [
                    { ...target, docIds: nextTargetIds, activeId: id },
                    { docIds: [], activeId: null, welcomeTabOpen: false, settingsTabOpen: false },
                  ]
                : [
                    { docIds: [], activeId: null, welcomeTabOpen: false, settingsTabOpen: false },
                    { ...target, docIds: nextTargetIds, activeId: id },
                  ],
          };
          return {
            docs: syncDocsWithSplit(state.docs, collapsedSplit),
            split: null,
            activeId: id,
            welcomeTabOpen: target.welcomeTabOpen,
          };
        }
        panes[sourcePane] = {
          ...source,
          docIds: remainingSourceIds,
          activeId:
            source.activeId === id
              ? (neighborDocId(state.docs, source.docIds, id, source.welcomeTabOpen) ??
                (!source.welcomeTabOpen && source.settingsTabOpen ? SETTINGS_TAB_ID : null))
              : source.activeId,
        };
        panes[targetPane] = {
          ...target,
          docIds: nextTargetIds,
          activeId: id,
        };
        const nextSplit: DocumentSplit = { ...norm, activePane: targetPane, panes };
        return {
          docs: syncDocsWithSplit(state.docs, nextSplit),
          split: nextSplit,
          activeId: id,
          welcomeTabOpen: panes[targetPane].welcomeTabOpen,
        };
      });
    },

    closeWelcome: (pane) => {
      const { activeId, docs, split } = get();
      if (!split) {
        set({ welcomeTabOpen: false });
        if (!activeId) get().activate(docs[0]?.id ?? null);
        return;
      }
      const norm = normalizeSplit(docs, split)!;
      const targetPane = pane ?? norm.activePane;
      const target = norm.panes[targetPane];
      if (!target.welcomeTabOpen) return;
      if (target.docIds.length === 0 && !target.settingsTabOpen) {
        const other = norm.panes[targetPane === 0 ? 1 : 0];
        set({
          split: null,
          activeId: other.activeId,
          welcomeTabOpen: other.welcomeTabOpen,
          settingsOpen: other.settingsTabOpen,
        });
        return;
      }
      const nextPaneActive =
        target.activeId ?? target.docIds[0] ?? (target.settingsTabOpen ? SETTINGS_TAB_ID : null);
      const panes: [PaneState, PaneState] = [
        { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
        { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
      ];
      panes[targetPane] = {
        ...target,
        welcomeTabOpen: false,
        activeId: nextPaneActive,
      };
      set({
        split: { ...norm, panes },
        activeId: targetPane === norm.activePane ? nextPaneActive : activeId,
        welcomeTabOpen: panes[norm.activePane].welcomeTabOpen,
      });
    },

    applyEdit: (id, text) =>
      set((s) => {
        const doc = s.docs.find((d) => d.id === id);
        if (!doc || !isTextDocument(doc) || doc.paged) return s;
        if (text === doc.canonicalText) return s;
        const guard =
          doc.kind === 'markdown' && doc.mode === 'wysiwyg'
            ? assessRichEditEligibility(text)
            : null;
        const fallback: Partial<DocRecord> =
          guard && !guard.allowed
            ? {
                mode: 'source',
                richEligibility: { allowed: false, reasons: guard.reasons },
                guardBanner: 'richUnavailableEdits',
              }
            : {};
        return {
          docs: updateDoc(s.docs, id, {
            canonicalText: text,
            revision: doc.revision + 1,
            ...fallback,
          }),
        };
      }),

    setMode: (id, mode) => {
      let doc = get().docs.find((d) => d.id === id);
      if (!doc || doc.kind !== 'markdown') return { ok: false, reasons: [t('notMarkdown')] };
      if (doc.mode === mode) return { ok: true };
      // Flush any pending editor text BEFORE switching so no mode can observe
      // stale canonicalText (02-ARCHITECTURE.md §4.2).
      const flushed = flushEditor(id);
      if (flushed !== null) get().applyEdit(id, flushed);
      doc = get().docs.find((d) => d.id === id);
      if (!doc || doc.kind !== 'markdown') return { ok: false, reasons: [t('notMarkdown')] };
      if (mode === 'wysiwyg') {
        if (doc.paged) {
          get().setGuardBanner(id, 'richPagedDenied');
          return { ok: false, reasons: [t('fileTooLarge')] };
        }
        if (doc.mixedEol) {
          get().setGuardBanner(id, 'richMixedEolDenied');
          return { ok: false, reasons: [t('mixedLineEndings')] };
        }
        // Re-assess on every entry so source edits that removed unsafe syntax
        // re-enable WYSIWYG (fixture-driven allowlist, 04-03).
        const guard = assessRichEditEligibility(doc.canonicalText);
        set((s) => ({
          docs: updateDoc(s.docs, id, {
            richEligibility: { allowed: guard.allowed, reasons: guard.reasons },
          }),
        }));
        if (!guard.allowed) {
          get().setGuardBanner(id, 'richUnavailableUseSource');
          return { ok: false, reasons: describeGuardReasons(guard.reasons, t) };
        }
      }
      set((s) => ({ docs: updateDoc(s.docs, id, { mode, guardBanner: null }) }));
      return { ok: true };
    },

    setRichEligibility: (id, allowed, reasons) =>
      set((s) => ({ docs: updateDoc(s.docs, id, { richEligibility: { allowed, reasons } }) })),

    setGuardBanner: (id, message) =>
      set((s) => ({ docs: updateDoc(s.docs, id, { guardBanner: message }) })),

    setJsonMode: (id, mode) => {
      const doc = acquireWritableSnapshot(id);
      if (!doc || doc.kind !== 'json' || doc.paged || doc.jsonMode === mode) return;
      set((s) => ({ docs: updateDoc(s.docs, id, { jsonMode: mode }) }));
    },

    formatJson: async (id) => {
      const doc = acquireWritableSnapshot(id);
      if (!doc || doc.kind !== 'json' || doc.jsonMode !== 'raw' || doc.paged) return;
      let client: ReturnType<typeof createJsonClient> | undefined;
      try {
        client = createJsonClient();
        const formatted = await client.format(doc.canonicalText);
        const current = acquireWritableSnapshot(id);
        if (current?.jsonMode !== 'raw') return;
        if (
          !current ||
          current.generation !== doc.generation ||
          current.revision !== doc.revision
        ) {
          get().pushToast(t('formatChanged'));
          return;
        }
        if (formatted === doc.canonicalText) return;
        set((s) => ({
          docs: updateDoc(s.docs, id, {
            canonicalText: formatted,
            revision: current.revision + 1,
            jsonFormatBackup: {
              formatted,
              original: current.canonicalText,
              cleanRevision: isDirty(current) ? null : current.savedRevision,
            },
          }),
        }));
      } catch (error) {
        get().pushToast(error instanceof Error ? error.message : String(error));
      } finally {
        client?.dispose();
      }
    },

    restoreJsonFormat: (id) => {
      const doc = acquireWritableSnapshot(id);
      const backup = doc?.jsonFormatBackup;
      if (doc?.jsonMode !== 'raw' || !backup || doc.canonicalText !== backup.formatted) return;
      const revision = doc.revision + 1;
      set((s) => ({
        docs: updateDoc(s.docs, id, {
          canonicalText: backup.original,
          revision,
          savedRevision: backup.cleanRevision === doc.savedRevision ? revision : doc.savedRevision,
          jsonFormatBackup: undefined,
        }),
      }));
    },

    setZoom: (id, zoom, fitToWindow) =>
      set((s) => ({ docs: updateDoc(s.docs, id, { zoom, fitToWindow }) })),

    zoomBy: (id, factor) =>
      set((s) => {
        const doc = s.docs.find((entry) => entry.id === id);
        if (!doc || (doc.kind !== 'image' && doc.kind !== 'pdf')) return s;
        const min = doc.kind === 'pdf' ? PDF_MIN_ZOOM : 0.05;
        const max = doc.kind === 'pdf' ? PDF_MAX_ZOOM : 8;
        const zoom = Math.min(max, Math.max(min, doc.zoom * factor));
        if (zoom === doc.zoom && !doc.fitToWindow) return s;
        return { docs: updateDoc(s.docs, id, { zoom, fitToWindow: false }) };
      }),

    toggleMarkdownOutline: (id) =>
      set((s) => {
        const doc = s.docs.find((entry) => entry.id === id);
        if (doc?.kind !== 'markdown' || doc.paged || doc.mode === 'wysiwyg') return s;
        return { docs: updateDoc(s.docs, id, { markdownOutlineOpen: !doc.markdownOutlineOpen }) };
      }),

    requestMarkdownNavigation: (id, fragment) => {
      const doc = get().docs.find((entry) => entry.id === id);
      if (doc?.kind !== 'markdown') return;
      if (doc.paged) {
        get().pushToast(t('markdownPagedHeadingUnavailable'));
        return;
      }
      // A freshly edited heading can precede the editor's debounced update.
      // Resolve against the live buffer so a stale source line cannot win.
      const flushed = flushEditor(id);
      if (flushed !== null && flushed !== doc.canonicalText) get().applyEdit(id, flushed);
      set((s) => ({ docs: updateDoc(s.docs, id, { markdownNavigation: { fragment } }) }));
    },

    finishMarkdownNavigation: (id, request) =>
      set((s) => {
        const doc = s.docs.find((entry) => entry.id === id);
        if (doc?.markdownNavigation !== request) return s;
        return { docs: updateDoc(s.docs, id, { markdownNavigation: undefined }) };
      }),

    togglePdfNavigation: (id) =>
      set((s) => {
        const doc = s.docs.find((entry) => entry.id === id);
        if (doc?.kind !== 'pdf') return s;
        return { docs: updateDoc(s.docs, id, { pdfNavigationOpen: !doc.pdfNavigationOpen }) };
      }),

    save: (id, options) => {
      const { docs, prefs, modal, appUpdate } = get();
      if (updateLocksEditing(appUpdate)) return Promise.resolve(false);
      const doc = docs.find((entry) => entry.id === id);
      const path = doc?.file?.path;
      if (path && isMutatingPath(path)) return Promise.resolve(false);
      if (!options?.automatic) return serializeDiskChange(id, () => performSave(id));
      if (!prefs.autoSave || modal || !isAutoSaveCandidate(doc)) return Promise.resolve(false);
      const automatic = {
        path: doc.file.path,
        generation: doc.generation,
        delay: prefs.autoSaveDelay,
      };
      return serializeDiskChange(id, () => performSave(id, { automatic }));
    },

    saveAs: (id, destination) => {
      if (updateLocksEditing(get().appUpdate)) return Promise.resolve(false);
      const path = get().docs.find((doc) => doc.id === id)?.file?.path;
      if (path && isMutatingPath(path)) return Promise.resolve(false);
      return serializeDiskChange(id, () => performSaveAs(id, destination));
    },

    reviewDiskChange,

    resolveDiskChange: async (action, reviewed) => {
      const { modal, appUpdate } = get();
      if (modal?.kind !== 'conflict' || resolvingDiskChange || updateLocksEditing(appUpdate))
        return;
      const id = modal.docId;
      const showMessage = (message: MessageKey) => {
        if (get().modal === modal) set({ modal: { ...modal, message } });
      };
      resolvingDiskChange = true;
      try {
        const resolved = await serializeDiskChange(id, async () => {
          const before = acquireWritableSnapshot(id);
          const path = before?.file?.path;
          if (!before || !path || get().modal !== modal || !isDirty(before)) return false;
          if (isMutatingPath(path)) return false;
          if (action === 'save-as') return performSaveAs(id);
          if (before.externalChanged !== reviewed) {
            showMessage('diskConflictChangedAgain');
            return false;
          }
          if (action === 'retry') {
            await refreshFromDisk(id, path);
            return !get().docs.find((doc) => doc.id === id)?.externalChanged;
          }
          if (action === 'overwrite') {
            if (
              reviewed.kind !== 'changed' ||
              reviewed.disk.kind !== before.kind ||
              reviewed.disk.paged
            )
              return false;
            const ok = await performSave(id, { reviewed: reviewed.disk });
            if (!ok) showMessage('diskConflictSaveRetry');
            return ok;
          }

          if (reviewed.kind === 'unavailable') return false;
          const change = await readDisk(path);
          const current = acquireWritableSnapshot(id);
          if (
            get().modal !== modal ||
            current?.file !== before.file ||
            current.generation !== before.generation
          )
            return false;
          const sameVersion =
            (change.kind === 'missing' && reviewed.kind === 'missing') ||
            (change.kind === 'changed' &&
              reviewed.kind === 'changed' &&
              change.disk.identity.fileToken === reviewed.disk.identity.fileToken);
          if (!sameVersion) setDiskChange(id, change);
          if (!sameVersion || current.revision !== before.revision) {
            showMessage(sameVersion ? 'diskConflictNewInput' : 'diskConflictChangedAgain');
            return false;
          }
          if (change.kind === 'changed') {
            // Replace the reviewed snapshot before awaiting session cleanup.
            replaceFromDisk(current, docFromOpenResult(id, change.disk));
            const cleaned = await forgetSessionTab(id);
            if (!cleaned) get().pushToast(t('sessionCleanupFailed'));
          } else {
            if (!(await forgetSessionTab(id))) {
              showMessage('sessionCleanupFailed');
              return false;
            }
            const latest = acquireWritableSnapshot(id);
            if (
              get().modal !== modal ||
              latest?.revision !== current.revision ||
              latest.generation !== current.generation ||
              latest.file !== current.file
            ) {
              showMessage('sessionDiscardNewInput');
              return false;
            }
            get().closeDoc(id, { keepModal: modal.returnTo?.kind === 'confirm-folder' });
          }
          return true;
        });

        const currentModal = get().modal;
        const closedMissing =
          resolved && action === 'discard' && reviewed.kind === 'missing' && !currentModal;
        if (!resolved || (currentModal !== modal && !closedMissing)) return;
        const pending = modal.returnTo;
        const current = acquireWritableSnapshot(id);
        set({ modal: pending ?? null });
        if (pending && (!current || !isDirty(current))) {
          if (closedMissing && pending.kind === 'confirm-close') {
            set({ modal: null });
            get().requestCloseTabs(pending.remainingCloseIds ?? []);
          } else {
            await get().resolveModal('save');
          }
        }
      } finally {
        resolvingDiskChange = false;
      }
    },

    requestWindowClose: async () => {
      if (closingWindow) return;
      closingWindow = true;
      // A system close persists the current session even when a dialog is open.
      // Quick Open has no pending decision to persist, so cancel its scan now.
      if (get().modal?.kind === 'quick-open') set({ modal: null });
      try {
        await persistUnsavedSession();
        // Invalidate opens only after Hot Exit has persisted the final tabs.
        workspaceEpoch++;
        restoringWorkspace = false;
        await invoke('confirm_close').catch(() => undefined);
      } catch (error) {
        get().pushToast(
          t('saveFailed', {
            error: isFileError(error) ? describeFileError(error) : String(error),
          }),
        );
      } finally {
        closingWindow = false;
      }
    },

    requestClose: (id) => get().requestCloseTabs([id]),

    requestCloseTabs: (ids) => {
      for (let index = 0; index < ids.length; index++) {
        const id = ids[index];
        if (!id) continue;
        const doc = acquireWritableSnapshot(id);
        if (!doc) continue;
        if (isDirty(doc)) {
          set({
            modal: { kind: 'confirm-close', docId: id, remainingCloseIds: ids.slice(index + 1) },
          });
          return;
        }
        get().closeDoc(id);
      }
    },

    closeDoc: (id, options) => {
      releaseDoc(id);
      set((s) => {
        const idx = s.docs.findIndex((d) => d.id === id);
        const docs = s.docs.filter((d) => d.id !== id);
        const modal = options?.keepModal ? s.modal : null;
        if (!s.split) {
          const next = (docs.slice(idx)[0] ?? docs.slice(0, idx).reverse()[0])?.id ?? null;
          return {
            docs,
            activeId: s.activeId === id ? next : s.activeId,
            modal,
          };
        }
        const norm = normalizeSplit(s.docs, s.split)!;
        const owner: PaneIndex = norm.panes[1].docIds.includes(id) ? 1 : 0;
        const other: PaneIndex = owner === 0 ? 1 : 0;
        const ownerState = norm.panes[owner];
        const otherState = norm.panes[other];
        const remainingOwnerIds = ownerState.docIds.filter((entryId) => entryId !== id);
        // Closing the last tab in a split pane collapses back to the remaining pane.
        if (
          remainingOwnerIds.length === 0 &&
          !ownerState.welcomeTabOpen &&
          !ownerState.settingsTabOpen
        ) {
          return {
            docs,
            split: null,
            activeId: otherState.activeId,
            welcomeTabOpen: otherState.welcomeTabOpen,
            settingsOpen: otherState.settingsTabOpen,
            modal,
          };
        }
        const nextOwnerActive =
          ownerState.activeId === id
            ? (neighborDocId(s.docs, ownerState.docIds, id, ownerState.welcomeTabOpen) ??
              (!ownerState.welcomeTabOpen && ownerState.settingsTabOpen ? SETTINGS_TAB_ID : null))
            : ownerState.activeId;
        const panes: [PaneState, PaneState] = [
          { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
          { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
        ];
        panes[owner] = {
          ...ownerState,
          docIds: remainingOwnerIds,
          activeId: nextOwnerActive,
        };
        const nextSplit: DocumentSplit = { ...norm, panes };
        return {
          docs,
          split: nextSplit,
          activeId: owner === norm.activePane ? nextOwnerActive : s.activeId,
          welcomeTabOpen: panes[norm.activePane].welcomeTabOpen,
          modal,
        };
      });
    },

    resolveModal: async (action) => {
      const { modal, appUpdate } = get();
      if (!modal || updateLocksEditing(appUpdate)) return;
      const { kind, docId } = modal;
      if (kind === 'conflict') {
        if (action === 'cancel' && !resolvingDiskChange) set({ modal: modal.returnTo ?? null });
        return;
      }
      if (kind === 'quick-open' || kind === 'move-entry') {
        if (action === 'cancel') set({ modal: null });
        return;
      }
      if (kind === 'about') {
        set({ modal: null });
        return;
      }
      if (kind === 'open-folder-window') {
        const { targetPath } = modal;
        if (resolvingDroppedFolder || !targetPath) return;
        resolvingDroppedFolder = true;
        try {
          if (action === 'currentWindow') {
            await ensureFolder(targetPath);
            if (get().modal === modal) await switchFolder(targetPath, modal);
          } else if (action === 'newWindow') {
            await invoke('open_folder_window', { path: targetPath });
          } else if (action !== 'cancel') {
            return;
          }
        } catch (error) {
          onOpenError(targetPath, error);
        } finally {
          resolvingDroppedFolder = false;
        }
        if (get().modal === modal) set({ modal: null });
        return;
      }
      if (kind === 'confirm-folder') {
        if (action === 'cancel') {
          set({ modal: null });
          return;
        }
        if (action !== 'save' && action !== 'discard') return;
        if (modal.fromDrop && modal.targetPath) {
          try {
            await ensureFolder(modal.targetPath);
          } catch (error) {
            onOpenError(modal.targetPath, error);
            if (get().modal === modal) set({ modal: null });
            return;
          }
          if (get().modal !== modal) return;
        }
        if (action === 'save') {
          if (!(await saveBeforeLeaving()) || get().modal !== modal) return;
        } else if (
          !(await clearSessionTabsBeforeDiscard(get().docs.map((doc) => doc.id))) ||
          get().modal !== modal
        )
          return;
        if (modal.targetPath) await enterFolder(modal.targetPath, modal);
        if (get().modal === modal) set({ modal: null });
        return;
      }
      if (kind === 'confirm-close') {
        if (action === 'cancel') {
          // T-007: cancel keeps tab + edits + disk untouched.
          set({ modal: null });
          return;
        }
        if (action === 'discard') {
          if (!(await clearSessionTabsBeforeDiscard([docId])) || get().modal !== modal) return;
          get().closeDoc(docId);
          get().requestCloseTabs(modal.remainingCloseIds ?? []);
          return;
        }
        if (action === 'save') {
          const ok = await get().save(docId);
          if (!ok || get().modal !== modal) return;
          // Re-check AFTER the save (RR04): a snapshot that wrote
          // successfully is not proof the CURRENT buffer is saved — edits
          // that landed while the request was in flight keep the tab open.
          const current = acquireWritableSnapshot(docId);
          if (!current) return;
          if (isDirty(current)) {
            get().pushToast(t('saveTabChanged'));
            return; // confirm-close stays up for another round
          }
          get().closeDoc(docId);
          get().requestCloseTabs(modal.remainingCloseIds ?? []);
          return;
        }
      }
      if (kind === 'overwrite') {
        const { targetPath, targetToken } = modal;
        const pending = modal.returnTo ?? null;
        if (resolvingOverwrite) return;
        if (action === 'cancel') {
          set({ modal: pending });
          return;
        }
        if (action !== 'overwrite' || !targetPath || !targetToken) return;

        resolvingOverwrite = true;
        try {
          const saved = await serializeDiskChange(docId, async () => {
            if (get().modal !== modal) return false;
            // Flush any input that arrived while the confirmation was open.
            const doc = acquireWritableSnapshot(docId);
            if (!doc || !isTextDocument(doc) || doc.paged || doc.file?.path === targetPath) {
              if (doc?.paged) get().pushToast(t('pagedOverwriteDenied'));
              set({ modal: pending });
              return false;
            }
            try {
              const result = await writeCopy(doc, targetPath, {
                kind: 'overwrite',
                expectedToken: targetToken,
              });
              if (get().modal !== modal) return false;
              if (result?.kind === 'conflict') {
                set({
                  modal: {
                    ...modal,
                    targetToken: result.targetToken,
                    message: result.targetToken ? 'saveAsTargetChanged' : undefined,
                  },
                });
                return false;
              }
              set({ modal: pending });
              return result?.kind === 'saved';
            } catch (error) {
              get().pushToast(
                isFileError(error)
                  ? describeFileError(error)
                  : t('saveFailed', { error: String(error) }),
              );
              if (get().modal === modal) set({ modal: pending });
              return false;
            }
          });
          const current = acquireWritableSnapshot(docId);
          if (saved && pending && get().modal === pending && current && !isDirty(current)) {
            await get().resolveModal('save');
          }
        } finally {
          resolvingOverwrite = false;
        }
        return;
      }
    },

    runMenuAction: async (action) => {
      const store = get();
      if (closingWindow || updateLocksEditing(store.appUpdate) || hasBlockingDialog(store)) return;
      const activeId = store.activeId;
      switch (action) {
        case 'settings':
          store.openSettings();
          break;
        case 'about':
          set({ modal: { kind: 'about', docId: '' } });
          break;
        case 'quick-open':
          set({ modal: { kind: 'quick-open', docId: '' } });
          break;
        case 'open': {
          const paths = await invoke('pick_open_files');
          await store.openPaths(paths as string[]);
          break;
        }
        case 'open-welcome': {
          const split = store.split;
          if (!split) {
            store.activate(null);
            set({ welcomeTabOpen: true });
          } else {
            const norm = normalizeSplit(store.docs, split)!;
            const panes: [PaneState, PaneState] = [
              { ...norm.panes[0], docIds: [...norm.panes[0].docIds] },
              { ...norm.panes[1], docIds: [...norm.panes[1].docIds] },
            ];
            panes[norm.activePane] = {
              ...panes[norm.activePane],
              welcomeTabOpen: true,
              activeId: null,
            };
            if (store.activeId && store.activeId !== SETTINGS_TAB_ID) {
              const flushed = flushEditor(store.activeId);
              if (flushed !== null) store.applyEdit(store.activeId, flushed);
            }
            set({
              split: { ...norm, panes },
              activeId: null,
              welcomeTabOpen: true,
            });
          }
          break;
        }
        case 'split-right':
          if (activeId && activeId !== SETTINGS_TAB_ID) store.splitTab(activeId, 'right');
          break;
        case 'split-down':
          if (activeId && activeId !== SETTINGS_TAB_ID) store.splitTab(activeId, 'down');
          break;
        case 'focus-other-pane':
          if (store.split) store.focusPane(store.split.activePane === 0 ? 1 : 0);
          break;
        case 'close-pane':
          if (store.split) store.closePane(store.split.activePane);
          break;
        case 'open-folder':
          await store.openFolder();
          break;
        case 'close-folder':
          store.closeFolder();
          break;
        case 'toggle-sidebar':
          if (store.workspaceDir || store.explorerReveal)
            store.setExplorerVisible(!store.explorerVisible);
          break;
        case 'search-in-folder':
          store.openFolderSearch({ source: 'shortcut', focusTarget: 'query' });
          break;
        case 'new':
          store.openNewMarkdown();
          break;
        case 'new-json':
          store.openNewDocument('json');
          break;
        case 'new-window':
        case 'quit':
          if (isTauriRuntime()) {
            await invoke('window_menu_action', { action }).catch((error: unknown) =>
              store.pushToast(t('windowActionFailed', { error: String(error) })),
            );
          }
          break;
        case 'save':
          if (activeId && activeId !== SETTINGS_TAB_ID) void store.save(activeId);
          break;
        case 'save-as':
          if (activeId && activeId !== SETTINGS_TAB_ID) void store.saveAs(activeId);
          break;
        case 'save-all':
          void store.saveAll();
          break;
        case 'close-tab': {
          const activePane = getPaneStates(store)[getActivePaneIndex(store)];
          if (activeId === SETTINGS_TAB_ID) store.closeSettings(getActivePaneIndex(store));
          else if (activeId) store.requestClose(activeId);
          else if (activePane?.welcomeTabOpen) store.closeWelcome(getActivePaneIndex(store));
          else if (store.split) store.closePane(store.split.activePane);
          break;
        }
      }
    },

    markExternalChange: async (path) => {
      // Restored session tabs can share a path in this window.
      const docs = get().docs.filter((doc) => doc.file?.path === path);
      await Promise.all(
        docs.map(async ({ id }) => {
          const check = Symbol();
          externalChecks.set(id, check);
          const current = () => get().docs.find((doc) => doc.id === id && doc.file?.path === path);
          try {
            // The save response can arrive after the watcher echo.
            await saveQueues.get(id)?.catch(() => undefined);
            const before = current();
            if (!before || externalChecks.get(id) !== check) return;
            acquireWritableSnapshot(id);
            const isLatest = () =>
              externalChecks.get(id) === check && current()?.file === before.file;
            const disk = await invoke('stat_document', { path }).catch(() => null);
            if (!isLatest()) return;
            if (disk?.path === path && disk.fileToken === before.file?.fileToken) {
              acquireWritableSnapshot(id);
              if (disk.fileKey !== before.file?.fileKey) {
                set((state) => ({ docs: updateDoc(state.docs, id, { file: disk }) }));
              }
              setDiskChange(id, null);
              return;
            }
            await serializeDiskChange(id, async () => {
              if (isLatest()) await refreshFromDisk(id, path, isLatest);
            });
          } finally {
            if (externalChecks.get(id) === check) externalChecks.delete(id);
          }
        }),
      );
    },

    pushToast: (text) =>
      set((s) => ({ toasts: [...s.toasts, { id: Date.now() + Math.random(), text }] })),

    dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

    updatePrefs: (patch) => {
      const prefs = { ...get().prefs, ...patch };
      prefs.fontSize = Math.max(
        10,
        Math.min(40, Number.isFinite(prefs.fontSize) ? prefs.fontSize : 16),
      );
      prefs.autoSaveDelay = Math.max(
        500,
        Math.min(60000, Number.isFinite(prefs.autoSaveDelay) ? prefs.autoSaveDelay : 1500),
      );
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
      } catch {
        /* best-effort */
      }
      set({ prefs });
    },

    syncPrefsFromStorage: () =>
      set((s) => {
        const prefs = loadPrefs();
        // No write-back: the storage event already means the key changed.
        return prefs === s.prefs || JSON.stringify(prefs) === JSON.stringify(s.prefs)
          ? s
          : { prefs };
      }),

    syncRecentFiles: () => set({ recentFiles: loadRecent() }),

    openRecent: async (entry, canOpen) => {
      const epoch = workspaceEpoch;
      const [path] = await invoke('authorize_paths', { paths: [entry.path] });
      if (!path || (canOpen && (epoch !== workspaceEpoch || !canOpen()))) return;
      if (!entry.directory) {
        await get().openPaths([path], { canOpen });
        return;
      }
      if (!(await invoke('path_is_directory', { path }))) throw new Error(t('notFolder'));
      await get().switchFolder(path);
    },

    workspaceAction: async (root, action) => {
      const moves = action.kind === 'rename' || (action.kind === 'transfer' && action.cut);
      if (!moves && action.kind !== 'trash')
        return invoke('workspace_file_action', { root, action });
      if (!('path' in action)) return null;
      const source = action.path;
      const affected = () =>
        get().docs.filter((doc) => doc.file && isPathWithin(doc.file.path, source));
      const targetTextKind = (doc: DocRecord): TextFileKind | null => {
        if (action.kind !== 'rename' || doc.file?.path !== source) return null;
        if (!isTextDocument(doc) || doc.paged) return null;
        const nextKind = fileKindForPath(action.name);
        if (nextKind === 'image' || nextKind === 'pdf') return null;
        return nextKind ?? 'text';
      };
      const changesKind = (doc: DocRecord) => {
        if (action.kind !== 'rename' || doc.file?.path !== source) return false;
        if (targetTextKind(doc) !== null) return false;
        const nextKind = fileKindForPath(action.name);
        return doc.kind === 'text'
          ? nextKind !== null && nextKind !== 'text'
          : nextKind !== doc.kind;
      };
      if (mutatingPaths.length) throw new Error(t('fileActionBusy'));
      mutatingPaths = [source];
      if (action.kind === 'transfer') mutatingPaths.push(joinPath(action.parent, pathName(source)));
      if (action.kind === 'rename') {
        const parent = parentPath(source);
        if (parent) mutatingPaths.push(joinPath(parent, action.name));
      }
      try {
        await Promise.all(affected().map((doc) => saveQueues.get(doc.id)?.catch(() => undefined)));
        flushAllEditors();
        if (
          affected().some((doc) => isDirty(doc) && (action.kind === 'trash' || changesKind(doc)))
        ) {
          throw new Error(t('saveAffectedDocuments'));
        }
        if ((get().explorerReveal?.root ?? get().workspaceDir) !== root)
          throw new Error(t('workspaceChanged'));
        const destination = await invoke('workspace_file_action', { root, action });
        flushAllEditors();
        const bindings: Promise<void>[] = [];
        for (const doc of affected()) {
          const file = doc.file!;
          if (!destination || changesKind(doc)) {
            if (isDirty(doc)) {
              set((state) => ({
                docs: updateDoc(state.docs, doc.id, { file: null, externalChanged: null }),
              }));
            } else {
              get().closeDoc(doc.id);
            }
            continue;
          }
          const path = destination + file.path.slice(source.length);
          const displayName = pathName(path);
          const nextTextKind = targetTextKind(doc);
          if (nextTextKind && nextTextKind !== doc.kind) {
            dropStashedRichEditor(doc.id);
            dropDocumentViewState(doc.id);
            const patch: Partial<DocRecord> = {
              kind: nextTextKind,
              file: { ...file, path, displayName, kind: nextTextKind },
              externalChanged: null,
              generation: doc.generation + 1,
              guardBanner: null,
            };
            if (nextTextKind === 'markdown') {
              const guard = assessRichEditEligibility(doc.canonicalText);
              patch.richEligibility = { allowed: guard.allowed, reasons: guard.reasons };
              patch.mode =
                doc.canonicalText === '' && guard.allowed && !doc.mixedEol ? 'wysiwyg' : 'read';
            } else if (nextTextKind === 'json') {
              patch.jsonMode = 'raw';
              patch.markdownOutlineOpen = false;
            } else {
              patch.markdownOutlineOpen = false;
            }
            set((state) => ({
              docs: updateDoc(state.docs, doc.id, patch),
            }));
            if (nextTextKind === 'markdown') {
              bindings.push(rebindMovedDocument({ ...doc, kind: 'markdown' }, path));
            } else if (doc.kind === 'markdown') {
              bindings.push(
                invoke('release_document_assets', { documentId: doc.id })
                  .then(() => undefined)
                  .catch(() => undefined),
              );
            }
            continue;
          }
          set((state) => ({
            docs: updateDoc(state.docs, doc.id, {
              file: { ...file, path, displayName },
              externalChanged: null,
            }),
          }));
          bindings.push(rebindMovedDocument(doc, path));
        }
        await Promise.all(bindings);
        const history = loadRecent();
        if (history.some((entry) => isPathWithin(entry.path, source))) {
          storeRecent(
            history.flatMap((entry) => {
              if (!isPathWithin(entry.path, source)) return [entry];
              if (!destination) return [];
              return [{ ...entry, path: destination + entry.path.slice(source.length) }];
            }),
          );
        }
        return destination;
      } finally {
        mutatingPaths = [];
      }
    },
    chooseMoveDestination: (path) => {
      if (!hasBlockingDialog(get()))
        set({ modal: { kind: 'move-entry', docId: '', targetPath: path } });
    },

    clearRecentFiles: () => {
      set({ recentFiles: [] });
      try {
        localStorage.removeItem(RECENT_KEY);
      } catch {
        /* ignore */
      }
    },
  };
});
