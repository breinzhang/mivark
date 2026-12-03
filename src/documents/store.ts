import { t } from '../shared/i18n/locale';
import type { MessageKey } from '../shared/i18n/messages';
import { create } from 'zustand';
import { draftsSupported, invoke, isTauriRuntime, type WorkspaceAction } from '../shared/ipc';
import {
  isFileError,
  type DraftEntry,
  type JsonMode,
  type GuardReason,
  type MarkdownMode,
  type OpenBatch,
  type OpenResult,
  type OverwritePolicy,
  type RecentEntry,
  type TextFileKind,
  type UnsavedSessionSnapshot,
  type UnsavedTabSnapshot,
} from '../shared/types';
import { describeFileError } from '../shared/errors';
import { getTheme, type ThemeId } from '../shared/themes';
import { assessRichEditEligibility, describeGuardReasons } from '../features/markdown/guard';
import { createJsonClient } from '../features/json/jsonClient';
import { dropStashedRichEditor } from '../features/markdown/richStash';
import { dropDocumentViewState, flushDoc as flushEditor } from './editorRegistry';
import { describeDraftError, DraftWriter, newDraftId, type DraftStatus } from './drafts';
import {
  loadLastOpen,
  loadWorkspaceSession,
  parseUnsavedSession,
  saveLastOpen,
  saveWorkspaceSession,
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
  autoSave: boolean;
  autoSaveDelay: number;
  keepDrafts: boolean;
  showSelectionToolbar: boolean;
  showBlockEditButtons: boolean;
}

const DEFAULT_PREFS: Prefs = {
  theme: 'light',
  maxReadingWidth: 0,
  showLineNumbers: true,
  recentFilesEnabled: true,
  fontFamily: '',
  fontSize: 16,
  autoSave: false,
  autoSaveDelay: 1500,
  keepDrafts: true,
  showSelectionToolbar: true,
  showBlockEditButtons: true,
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
        fontFamily: stored.fontFamily ?? '',
        keepDrafts: stored.keepDrafts !== false,
        theme: getTheme(stored.theme)?.id ?? preferredTheme,
        showSelectionToolbar:
          typeof stored.showSelectionToolbar === 'boolean'
            ? stored.showSelectionToolbar
            : DEFAULT_PREFS.showSelectionToolbar,
        showBlockEditButtons:
          typeof stored.showBlockEditButtons === 'boolean'
            ? stored.showBlockEditButtons
            : DEFAULT_PREFS.showBlockEditButtons,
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

const nextId = newDraftId;

// Serialize disk changes per document so saves and reloads use the latest identity.
const saveQueues = new Map<string, Promise<unknown>>();

function serializeDiskChange<T>(docId: string, task: () => Promise<T>): Promise<T> {
  const prev = saveQueues.get(docId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  saveQueues.set(docId, next);
  void next.finally(() => {
    if (saveQueues.get(docId) === next) saveQueues.delete(docId);
  });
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
  name: string | null;
  text: string;
}

export interface AppStore {
  markdownPrint: MarkdownPrintSnapshot | null;
  openMarkdownPrint(): void;
  closeMarkdownPrint(): void;
  docs: DocRecord[];
  activeId: string | null;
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
  syncUnsavedSession(): Promise<void>;
  restoreUnsavedSession(
    canRestore: () => boolean,
    selection?: { id: string; allowOlder?: boolean },
  ): Promise<boolean>;
  restoreLastSession(canRestore: () => boolean, canOpenLast?: () => boolean): Promise<void>;
  /** Authorized workspace directory for the explorer (VSCode-style). */
  workspaceDir: string | null;
  explorerVisible: boolean;
  settingsOpen: boolean;
  draftStatus: Record<string, DraftStatus>;
  recoveryEntries: DraftEntry[];
  recoveryOpen: boolean;
  recoveryError: string | null;
  draftIsCurrent(doc: DocRecord): boolean;
  retryDraft(id: string): void;
  loadRecovery(open: 'always' | 'when-available', canOpen?: () => boolean): Promise<void>;
  closeRecovery(): void;
  recoverDraft(entry: DraftEntry): Promise<boolean>;
  discardRecoveredDraft(entry: DraftEntry): Promise<boolean>;

  // actions
  openPaths(
    paths: string[],
    opts?: {
      preview?: boolean;
      markdownFragment?: string;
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
  saveAll(): Promise<number>;
  /** Test/E2E-only: open an in-memory markdown document. */
  openTextDoc(name: string, text: string): string;
  openNewMarkdown(): void;
  openNewDocument(kind: TextFileKind): void;
  activate(id: string | null): void;
  closeWelcome(): void;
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
      | 'save-all'
      | 'new-window'
      | 'quit'
      | 'open-welcome',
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
}

export function hasBlockingDialog(
  state: Pick<AppStore, 'modal' | 'settingsOpen' | 'recoveryOpen' | 'markdownPrint'>,
): boolean {
  return Boolean(state.modal || state.settingsOpen || state.recoveryOpen || state.markdownPrint);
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
  saveWorkspaceSession(workspaceDir, {
    tabs,
    activePath: tabs.find((tab) => tab.path === activePath)?.path ?? null,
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
        draftId: doc.id,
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
  let workspaceEpoch = 0;
  let restoringWorkspace = false;
  let mutatingPath: string | null = null;
  let resolvingDiskChange = false;
  let resolvingDroppedFolder = false;
  let discardingDrafts = false;
  let recoveryRequest = 0;
  let closingWindow = false;
  const sessionTabs = new Set<string>();
  const draftWriter = new DraftWriter((id, status) =>
    set((state) => {
      const draftStatus = { ...state.draftStatus };
      if (status) draftStatus[id] = status;
      else delete draftStatus[id];
      return { draftStatus };
    }),
  );

  api.subscribe(({ docs, prefs }, previous) => {
    const toggled = prefs.keepDrafts !== previous.prefs.keepDrafts;
    if ((!toggled && docs === previous.docs) || !draftsSupported()) return;
    if (toggled && !prefs.keepDrafts) draftWriter.pause();
    const before = new Map(previous.docs.map((doc) => [doc.id, doc]));
    for (const doc of docs) {
      const previousDoc =
        toggled && prefs.keepDrafts && isDirty(doc) ? undefined : before.get(doc.id);
      draftWriter.track(doc, previousDoc, prefs.keepDrafts);
    }
  });

  api.subscribe((state, previous) => {
    const { docs, activeId, workspaceDir } = state;
    if (
      docs === previous.docs &&
      activeId === previous.activeId &&
      workspaceDir === previous.workspaceDir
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

  const pathsWithin = (path: string, parent: string) =>
    path === parent || path.startsWith(parent + '/') || path.startsWith(parent + '\\');

  const storeRecent = (entries: RecentEntry[]) => {
    set({ recentFiles: entries });
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(entries));
    } catch {
      /* history is best-effort */
    }
  };

  const recordRecent = (path: string, directory: boolean) => {
    if (!get().prefs.recentFilesEnabled) return;
    const history = loadRecent().filter((entry) => entry.path !== path);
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
      draftWriter.forget(doc.id);
    }
    set({
      docs: [],
      activeId: null,
      workspaceDir: path,
      explorerVisible: true,
      welcomeTabOpen: false,
      modal: keepModal ?? null,
    });
    recordRecent(path, true);
    if (!remembered?.tabs.length) return;

    // Re-authorize each previously opened file through the normal IPC path.
    // A stale path must not prevent the rest of the project from reopening.
    try {
      let activePath: string | null = null;
      for (const tab of remembered.tabs) {
        const [authorized] = await invoke('authorize_paths', { paths: [tab.path] }).catch(() => []);
        if (epoch !== workspaceEpoch) return;
        if (!authorized) continue;
        if (tab.path === remembered.activePath) activePath = authorized;
        await get().openPaths([authorized], { restoredTab: tab });
        if (epoch !== workspaceEpoch) return;
      }
      if (get().activeId === null) {
        const docs = get().docs;
        get().activate(
          docs.find((doc) => doc.file?.path === activePath)?.id ?? docs[0]?.id ?? null,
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
      set({ explorerVisible: true });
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
      const off = api.subscribe((state) => {
        if (!hasBlockingDialog(state)) {
          off();
          resolve();
        }
      });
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
    if (!draftsSupported() || !sessionTabs.has(id)) return true;
    try {
      await invoke('forget_unsaved_tab', { id });
      sessionTabs.delete(id);
      return true;
    } catch {
      return false;
    }
  };

  const flushSavedDraft = async (id: string, savedRevision: number) => {
    const result = get().prefs.keepDrafts
      ? await draftWriter.flush(id)
      : await draftWriter.clear(id, savedRevision);
    const dirty = get().docs.some((doc) => doc.id === id && isDirty(doc));
    const retained = !dirty || (result && get().prefs.keepDrafts);
    const cleaned = !retained || (await forgetSessionTab(id));
    if ((!result && !dirty) || !cleaned) get().pushToast(t('draftSavedCleanupFailed'));
  };

  const clearDraftsBeforeDiscard = async (ids: string[]) => {
    if (!draftsSupported()) return true;
    if (discardingDrafts) return false;
    discardingDrafts = true;
    try {
      await Promise.all(ids.map((id) => saveQueues.get(id)?.catch(() => undefined)));
      const snapshots = ids.map(acquireWritableSnapshot).filter((doc) => doc !== null);
      const results = await Promise.all(
        snapshots.map(
          async (doc) => (await forgetSessionTab(doc.id)) && (await draftWriter.clear(doc.id)),
        ),
      );
      const changed = snapshots.some((before) => {
        const current = acquireWritableSnapshot(before.id);
        return (
          current &&
          isDirty(current) &&
          (current.revision !== before.revision || current.generation !== before.generation)
        );
      });
      if (changed || results.includes(false)) {
        for (const id of ids) {
          const current = acquireWritableSnapshot(id);
          if (current && get().prefs.keepDrafts) draftWriter.retry(current);
        }
        get().pushToast(t(changed ? 'draftDiscardNewInput' : 'draftCleanupFailed'));
        return false;
      }
      return true;
    } finally {
      discardingDrafts = false;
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
        (mutatingPath && pathsWithin(doc.file.path, mutatingPath))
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
      await flushSavedDraft(id, revisionAtSave);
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
    if (get().docs.some((other) => other.id !== doc.id && other.file?.path === target)) {
      get().pushToast(t('saveAsTargetAlreadyOpen'));
      return null;
    }
    if (savingAs.has(target) || (mutatingPath && pathsWithin(target, mutatingPath))) {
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
      await flushSavedDraft(doc.id, doc.revision);
      return result;
    } finally {
      savingAs.delete(target);
    }
  };

  const performSaveAs = async (id: string, destination?: string): Promise<boolean> => {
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
          doc.file?.displayName ?? (doc.kind === 'json' ? 'untitled.json' : 'untitled.md');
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
    removeProject: (path) => storeProjects(loadProjects().filter((project) => project !== path)),
    syncProjects: () => set({ projects: loadProjects() }),
    workspaceDir: null,
    explorerVisible: true,
    settingsOpen: false,
    markdownPrint: null,
    openMarkdownPrint: () => {
      const state = get();
      if (hasBlockingDialog(state)) return;
      const doc = state.docs.find((entry) => entry.id === state.activeId);
      if (doc?.kind !== 'markdown' || doc.paged) return;
      set({
        markdownPrint: {
          documentId: doc.id,
          name: doc.file?.displayName ?? null,
          text: flushEditor(doc.id, 'snapshot') ?? doc.canonicalText,
        },
      });
    },
    closeMarkdownPrint: () => set({ markdownPrint: null }),
    draftStatus: {},
    recoveryEntries: [],
    recoveryOpen: false,
    recoveryError: null,
    draftIsCurrent: (doc) => draftWriter.isCurrent(doc),
    retryDraft: (id) => {
      const doc = acquireWritableSnapshot(id);
      if (doc && isDirty(doc)) {
        if (get().prefs.keepDrafts) draftWriter.retry(doc);
      } else void draftWriter.clear(id);
    },
    loadRecovery: async (open, canOpen = () => true) => {
      if (!draftsSupported()) return;
      const request = ++recoveryRequest;
      if (open === 'always') set({ recoveryOpen: true, recoveryError: null });
      try {
        const entries = await invoke('draft_list');
        if (request === recoveryRequest && canOpen()) {
          set({
            recoveryEntries: entries,
            ...(open === 'when-available' && entries.length > 0 && { recoveryOpen: true }),
          });
        }
      } catch (error) {
        if (request === recoveryRequest && canOpen())
          set({ recoveryOpen: true, recoveryError: describeDraftError(error) });
      }
    },
    closeRecovery: () => {
      recoveryRequest++;
      set({ recoveryOpen: false });
    },
    recoverDraft: async (entry) => {
      if (entry.version === null || entry.savedAtMs === null) return false;
      const openHotExit = async (allowOlder = false) => {
        if (!(await get().restoreUnsavedSession(() => true, { id: entry.id, allowOlder }))) {
          return false;
        }
        set((state) => ({
          recoveryEntries: state.recoveryEntries.filter((other) => other.id !== entry.id),
          recoveryOpen: false,
        }));
        if (allowOlder) get().pushToast(t('draftHotExitFallback'));
        return true;
      };
      // A secondary window may have used Hot Exit since this window started.
      if (await openHotExit()) return true;
      let content;
      try {
        content = await invoke('draft_recover', { id: entry.id, version: entry.version });
      } catch (error) {
        if (await openHotExit(true)) return true;
        set({ recoveryError: describeDraftError(error) });
        return false;
      }
      const { document, text } = content;
      const { file, kind } = document;
      const path = file?.path;
      const change = path ? await readDisk(path) : null;
      const matchesBase =
        change?.kind === 'changed' && change.disk.identity.fileToken === file?.fileToken;
      const doc: DocRecord = {
        ...newUntitledMarkdown(entry.id),
        ...document,
        file: matchesBase ? change.disk.identity : file,
        canonicalText: text,
        revision: 1,
        recovered: true,
        mode: 'source',
        externalChanged: matchesBase ? null : change,
      };
      const alreadyOpen = path && get().docs.find((open) => open.file?.path === path);
      if (alreadyOpen && !saveQueues.has(alreadyOpen.id)) {
        const current = acquireWritableSnapshot(alreadyOpen.id);
        if (current && !isDirty(current)) get().closeDoc(current.id);
      }
      sessionTabs.add(doc.id);
      draftWriter.adopt(doc, entry.savedAtMs);
      recoveryRequest++;
      set((state) => ({
        docs: [...state.docs, doc],
        activeId: doc.id,
        recoveryEntries: state.recoveryEntries.filter((draft) => draft.id !== entry.id),
        recoveryOpen: false,
      }));
      if (path && kind === 'markdown' && change?.kind === 'changed') {
        void rebindDocumentRoot(doc.id, path).then((bound) => {
          const current = get().docs.find((open) => open.id === doc.id && open.file === doc.file);
          if (bound && current)
            set((state) => ({
              docs: updateDoc(state.docs, doc.id, {
                assetRootRevision: current.assetRootRevision + 1,
              }),
            }));
        });
      }
      return true;
    },
    discardRecoveredDraft: async (entry) => {
      try {
        await invoke('draft_discard', { id: entry.id, version: entry.version });
        set((state) => ({
          recoveryEntries: state.recoveryEntries.filter((draft) => draft.id !== entry.id),
          recoveryError: null,
        }));
        return true;
      } catch (error) {
        set({ recoveryError: describeDraftError(error) });
        return false;
      }
    },

    openPaths: async (paths, opts) => {
      const epoch = workspaceEpoch;
      const canOpen = () =>
        !closingWindow && epoch === workspaceEpoch && opts?.canOpen?.() !== false;
      const restored = opts?.restoredTab;
      const preview = restored?.preview ?? opts?.preview ?? false;
      const activateExisting = (doc: DocRecord) => {
        if (restored) return;
        // An explicit open upgrades the preview even if it races the first read.
        if (!preview && doc.preview) get().keepPreview(doc.id);
        if (opts?.editNewMarkdown && doc.mode === 'read') get().setMode(doc.id, 'wysiwyg');
        set({ activeId: doc.id });
        if (opts?.markdownFragment) get().requestMarkdownNavigation(doc.id, opts.markdownFragment);
      };
      for (const path of paths) {
        if (!canOpen()) return;
        const kind = fileKindForPath(path);
        if (mutatingPath && pathsWithin(path, mutatingPath)) continue;
        if (targetIsBeingSaved(path, !!restored)) continue;
        if (!kind) {
          get().pushToast(t('unsupportedPath', { path }));
          continue;
        }
        const existing = get().docs.find((d) => d.file?.path === path);
        if (existing) {
          activateExisting(existing);
          continue;
        }
        try {
          const open = await openDocumentOnce(path, opts?.exactPath);
          if (!canOpen()) return;
          if (mutatingPath && pathsWithin(open.identity.path, mutatingPath)) continue;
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
          // VSCode semantics: a preview tab replaces the previous preview tab.
          // Flush first and judge dirty AFTER, so the last debounce input is
          // never silently dropped (R05); an edited preview gets pinned
          // instead of deleted.
          if (preview && restored && get().docs.some((doc) => doc.preview)) continue;
          if (preview) {
            for (const cand of get().docs.filter((d) => d.preview)) {
              const flushed = flushEditor(cand.id);
              if (flushed !== null) get().applyEdit(cand.id, flushed);
            }
            for (const stale of get().docs.filter((d) => d.preview && !isDirty(d))) {
              get().closeDoc(stale.id);
            }
            set((s) => ({
              docs: s.docs.map((d) => (d.preview && isDirty(d) ? { ...d, preview: false } : d)),
            }));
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
          set((s) => ({ docs: [...s.docs, doc], activeId: restored ? s.activeId : id }));
          if (!restored && opts?.markdownFragment) {
            get().requestMarkdownNavigation(id, opts.markdownFragment);
          }
          if (kind === 'image') {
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
          if (kind === 'markdown') {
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

    openNewMarkdown: () => get().openNewDocument('markdown'),

    openNewDocument: (kind) => {
      const id = nextId();
      const doc = newUntitledDocument(id, kind);
      set((s) => ({ docs: [...s.docs, doc], activeId: id }));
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
      set((s) => ({ docs: [...s.docs, doc], activeId: id }));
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
        set({ activeId: existing.id });
        return;
      }
      await get().openPaths([path], { preview: !pin });
    },

    openFolder: async () => {
      const dir = await invoke('pick_folder');
      if (!dir) return; // cancelled
      await get().switchFolder(dir);
    },

    syncUnsavedSession: async () => {
      const snapshot = buildUnsavedSessionSnapshot(get());
      await invoke('save_unsaved_session', { snapshot }).catch(() => undefined);
    },

    restoreUnsavedSession: async (canRestore, selection) => {
      if (!canRestore()) return false;
      const raw = await invoke('load_unsaved_session').catch(() => null);
      const snapshot = parseUnsavedSession(raw);
      if (!snapshot || !canRestore()) return false;
      const checkpoints = draftsSupported() ? await invoke('draft_list').catch(() => []) : [];
      const checkpointsById = new Map(checkpoints.map((entry) => [entry.id, entry]));
      if (!canRestore()) return false;

      if (!selection && snapshot.workspaceDir && !get().workspaceDir) {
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
      let deferredForCheckpoint = false;

      for (const tab of snapshot.tabs) {
        if (!canRestore()) return false;

        if (selection && tab.draftId !== selection.id) continue;
        const point = tab.draftId ? checkpointsById.get(tab.draftId) : undefined;
        if (selection && !point) continue;
        if (!selection?.allowOlder && point?.version && point.version !== tab.checkpointVersion) {
          // Leave it in the recovery list and avoid reopening it as a recent file.
          deferredForCheckpoint = true;
          continue;
        }
        const id = tab.draftId ?? nextId();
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

        if (point) {
          // The Hot Exit write recorded this checkpoint version. Claim it
          // without reading a second copy of the text.
          try {
            await invoke('draft_claim_session', { id, version: point.version });
          } catch {
            continue;
          }
          if (!canRestore()) return false;
        }
        const opened = change?.kind === 'changed' ? change.disk : null;
        const base = opened ? docFromOpenResult(id, opened) : newUntitledMarkdown(id);
        base.kind = tab.kind;
        const existing = opened && clean(opened.identity.path);
        const fresh = applyUnsavedOverlay(base, tab, change);
        sessionTabs.add(id);
        if (point) draftWriter.adopt(fresh, point.savedAtMs, false);
        const current = existing ? acquireWritableSnapshot(existing.id) : null;
        if (current && !isDirty(current)) {
          releaseDoc(current.id);
          draftWriter.forget(current.id);
          set((state) => ({
            docs: state.docs.map((doc) => (doc.id === current.id ? fresh : doc)),
            activeId: state.activeId === current.id ? fresh.id : state.activeId,
          }));
        } else set((state) => ({ docs: [...state.docs, fresh] }));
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
      return firstRestoredId !== null || (!selection && deferredForCheckpoint);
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
      if (!get().workspaceDir) return;
      workspaceEpoch++;
      restoringWorkspace = false;
      set(({ modal }) => ({
        workspaceDir: null,
        modal: modal?.kind === 'quick-open' ? null : modal,
      }));
    },
    setExplorerVisible: (explorerVisible) => set({ explorerVisible }),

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

    activate: (id) => {
      // Flush before switching tabs so the outgoing editor's state is captured.
      const outgoing = get().activeId;
      if (outgoing) {
        const flushed = flushEditor(outgoing);
        if (flushed !== null) get().applyEdit(outgoing, flushed);
      }
      set({ activeId: id });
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
        return { docs: [...others.slice(0, position), updated, ...others.slice(position)] };
      }),

    moveTab: (id, targetId) =>
      set((state) => {
        const from = state.docs.findIndex((doc) => doc.id === id);
        const to = state.docs.findIndex((doc) => doc.id === targetId);
        const source = state.docs[from];
        const target = state.docs[to];
        if (!source || !target || from === to || source.pinned !== target.pinned) return state;
        const docs = [...state.docs];
        docs.splice(from, 1);
        docs.splice(to, 0, source);
        return { docs };
      }),

    closeWelcome: () =>
      set((state) => ({
        welcomeTabOpen: false,
        activeId: state.activeId ?? state.docs[0]?.id ?? null,
      })),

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
        if (doc?.kind !== 'markdown' || doc.paged) return s;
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
      const { docs, prefs, modal } = get();
      const doc = docs.find((entry) => entry.id === id);
      const path = doc?.file?.path;
      if (path && mutatingPath && pathsWithin(path, mutatingPath)) return Promise.resolve(false);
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
      const path = get().docs.find((doc) => doc.id === id)?.file?.path;
      if (path && mutatingPath && pathsWithin(path, mutatingPath)) return Promise.resolve(false);
      return serializeDiskChange(id, () => performSaveAs(id, destination));
    },

    reviewDiskChange,

    resolveDiskChange: async (action, reviewed) => {
      const { modal } = get();
      if (modal?.kind !== 'conflict' || resolvingDiskChange) return;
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
          if (mutatingPath && pathsWithin(path, mutatingPath)) return false;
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
            // Replace the reviewed snapshot before awaiting draft cleanup.
            replaceFromDisk(current, docFromOpenResult(id, change.disk));
            const cleaned = (await forgetSessionTab(id)) && (await draftWriter.flush(id));
            if (!cleaned) get().pushToast(t('draftCleanupFailed'));
          } else {
            if (!(await forgetSessionTab(id)) || !(await draftWriter.clear(id))) {
              showMessage('draftCleanupFailed');
              return false;
            }
            const latest = acquireWritableSnapshot(id);
            if (
              get().modal !== modal ||
              latest?.revision !== current.revision ||
              latest.generation !== current.generation ||
              latest.file !== current.file
            ) {
              if (latest && get().prefs.keepDrafts) draftWriter.retry(latest);
              showMessage('draftDiscardNewInput');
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
        while (true) {
          flushAllEditors();
          if (draftsSupported()) {
            await Promise.all(get().docs.map((doc) => draftWriter.flush(doc.id)));
            flushAllEditors();
          }
          const state = get();
          const snapshot = buildUnsavedSessionSnapshot(state);
          try {
            await invoke('save_unsaved_session', { snapshot });
          } catch (error) {
            if (snapshot.tabs.length > 0) {
              get().pushToast(
                t('saveFailed', {
                  error: isFileError(error) ? describeFileError(error) : String(error),
                }),
              );
              return;
            }
          }
          if (draftsSupported()) {
            for (const tab of snapshot.tabs) if (tab.draftId) sessionTabs.add(tab.draftId);
          }
          flushAllEditors();
          const current = get();
          if (
            state.docs !== current.docs ||
            state.activeId !== current.activeId ||
            state.workspaceDir !== current.workspaceDir
          )
            continue;
          // Invalidate opens only after Hot Exit has persisted the final tabs.
          workspaceEpoch++;
          restoringWorkspace = false;
          await invoke('confirm_close').catch(() => undefined);
          return;
        }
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
      draftWriter.forget(id);
      set((s) => {
        const idx = s.docs.findIndex((d) => d.id === id);
        const docs = s.docs.filter((d) => d.id !== id);
        let activeId = s.activeId;
        if (s.activeId === id) {
          activeId = docs[Math.min(idx, docs.length - 1)]?.id ?? null;
        }
        return { docs, activeId, modal: options?.keepModal ? s.modal : null };
      });
    },

    resolveModal: async (action) => {
      const { modal } = get();
      if (!modal) return;
      const { kind, docId } = modal;
      if (kind === 'conflict') {
        if (action === 'cancel' && !resolvingDiskChange) set({ modal: modal.returnTo ?? null });
        return;
      }
      if (kind === 'quick-open') {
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
          !(await clearDraftsBeforeDiscard(get().docs.map((doc) => doc.id))) ||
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
          if (!(await clearDraftsBeforeDiscard([docId])) || get().modal !== modal) return;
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
      if (closingWindow || hasBlockingDialog(store)) return;
      const activeId = store.activeId;
      switch (action) {
        case 'settings':
          set({ settingsOpen: true });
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
        case 'open-welcome':
          store.activate(null);
          set({ welcomeTabOpen: true });
          break;
        case 'open-folder':
          await store.openFolder();
          break;
        case 'close-folder':
          store.closeFolder();
          break;
        case 'toggle-sidebar':
          if (store.workspaceDir) store.setExplorerVisible(!store.explorerVisible);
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
          if (activeId) void store.save(activeId);
          break;
        case 'save-as':
          if (activeId) void store.saveAs(activeId);
          break;
        case 'save-all':
          void store.saveAll();
          break;
        case 'close-tab':
          if (activeId) store.requestClose(activeId);
          else if (store.welcomeTabOpen) store.closeWelcome();
          break;
      }
    },

    markExternalChange: async (path) => {
      // Independently recovered drafts can share a path in this window.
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

    updatePrefs: (patch) =>
      set((s) => {
        const prefs = { ...s.prefs, ...patch };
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
        return { prefs };
      }),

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
        get().docs.filter((doc) => doc.file && pathsWithin(doc.file.path, source));
      const changesKind = (doc: DocRecord) =>
        action.kind === 'rename' &&
        doc.file?.path === source &&
        fileKindForPath(action.name) !== doc.kind;
      if (mutatingPath) throw new Error(t('fileActionBusy'));
      mutatingPath = source;
      try {
        await Promise.all(affected().map((doc) => saveQueues.get(doc.id)?.catch(() => undefined)));
        flushAllEditors();
        if (
          affected().some((doc) => isDirty(doc) && (action.kind === 'trash' || changesKind(doc)))
        ) {
          throw new Error(t('saveAffectedDocuments'));
        }
        if (get().workspaceDir !== root) throw new Error(t('workspaceChanged'));
        const destination = await invoke('workspace_file_action', { root, action });
        flushAllEditors();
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
          const displayName = path.split(/[\\/]/).pop() ?? path;
          set((state) => ({
            docs: updateDoc(state.docs, doc.id, {
              file: { ...file, path, displayName },
              externalChanged: null,
            }),
          }));
          if (doc.kind === 'json') continue;
          await rebindDocumentRoot(doc.id, path).then(async (bound) => {
            const current = () =>
              get().docs.find((entry) => entry.id === doc.id && entry.file?.path === path);
            const active = current();
            if (!active) return;
            if (doc.kind === 'markdown') {
              set((state) => ({
                docs: updateDoc(state.docs, doc.id, {
                  assetRootRevision: active.assetRootRevision + 1,
                }),
              }));
            } else {
              try {
                if (!bound) throw new Error(t('movedImageReadFailed'));
                const asset = await invoke('register_asset', {
                  documentId: doc.id,
                  reference: path,
                });
                if (current())
                  set((state) => ({
                    docs: updateDoc(state.docs, doc.id, {
                      assetId: asset.assetId,
                      imageMime: asset.mime,
                      assetError: null,
                    }),
                  }));
              } catch (error) {
                if (current())
                  set((state) => ({
                    docs: updateDoc(state.docs, doc.id, {
                      assetError: isFileError(error) ? describeFileError(error) : String(error),
                    }),
                  }));
              }
            }
          });
        }
        const history = loadRecent();
        if (history.some((entry) => pathsWithin(entry.path, source))) {
          storeRecent(
            history.flatMap((entry) => {
              if (!pathsWithin(entry.path, source)) return [entry];
              if (
                !destination ||
                (!entry.directory &&
                  !fileKindForPath(destination + entry.path.slice(source.length)))
              )
                return [];
              return [{ ...entry, path: destination + entry.path.slice(source.length) }];
            }),
          );
        }
        return destination;
      } finally {
        mutatingPath = null;
      }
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
