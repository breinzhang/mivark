import { t } from '../shared/i18n/locale';
import { create } from 'zustand';
import { invoke, type WorkspaceAction } from '../shared/ipc';
import {
  INITIAL_UPDATE_STATE,
  isFileError,
  isUpdateState,
  type JsonMode,
  type GuardReason,
  type MarkdownMode,
  type OpenResult,
  type OverwritePolicy,
  type RecentEntry,
  type TextFileKind,
  type UnsavedSessionSnapshot,
  type UnsavedTabSnapshot,
  type UpdateState,
} from '../shared/types';
import { describeFileError } from '../shared/errors';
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
  type RememberedTab,
} from './session';
import {
  docFromOpenResult,
  fileKindForPath,
  isDirty,
  isTextDocument,
  newUntitledMarkdown,
  PDF_MIN_ZOOM,
  PDF_MAX_ZOOM,
  type DocRecord,
  type GuardBannerKey,
} from './model';

export interface ModalState {
  kind: 'about' | 'confirm-close' | 'overwrite' | 'confirm-folder' | 'open-folder-window';
  docId: string;
  /** SaveAs destination awaiting overwrite confirmation (R01). */
  targetPath?: string;
  remainingCloseIds?: string[];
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

let idCounter = 0;
const nextId = () => `doc-${Date.now().toString(36)}-${idCounter++}`;

// Serialize disk changes per document so saves and reloads use the latest identity.
const saveQueues = new Map<string, Promise<unknown>>();
let updateRevision = 0;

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

function openDocumentOnce(path: string): Promise<OpenResult> {
  const existing = openInFlight.get(path);
  if (existing) return existing;
  const call = invoke('open_document', { path }).finally(() => {
    if (openInFlight.get(path) === call) openInFlight.delete(path);
  });
  openInFlight.set(path, call);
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

export interface AppStore {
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
  openLaunchPaths(paths: string[]): Promise<void>;
  syncUnsavedSession(): Promise<void>;
  restoreUnsavedSession(canRestore: () => boolean): Promise<boolean>;
  restoreLastSession(canRestore: () => boolean): Promise<void>;
  /** Authorized workspace directory for the explorer (VSCode-style). */
  workspaceDir: string | null;
  explorerVisible: boolean;
  settingsOpen: boolean;
  appUpdate: UpdateState;
  setAppUpdate(update: UpdateState): void;
  syncUpdateState(): Promise<void>;
  checkForUpdate(manual?: boolean): Promise<void>;
  installUpdate(): Promise<void>;

  // actions
  openPaths(
    paths: string[],
    opts?: {
      preview?: boolean;
      editNewMarkdown?: boolean;
      restoredTab?: RememberedTab;
      canOpen?: () => boolean;
    },
  ): Promise<void>;
  openFromExplorer(path: string, pin: boolean): Promise<void>;
  openFolder(): Promise<void>;
  switchFolder(path: string): Promise<void>;
  dropPaths(paths: string[]): Promise<void>;
  closeFolder(): void;
  setExplorerVisible(visible: boolean): void;
  saveAll(): Promise<number>;
  /** Test/E2E-only: open an in-memory markdown document. */
  openTextDoc(name: string, text: string): string;
  openNewMarkdown(): void;
  activate(id: string | null): void;
  closeWelcome(): void;
  applyEdit(id: string, text: string): void;
  setMode(id: string, mode: MarkdownMode): { ok: boolean; reasons?: string[] };
  setRichEligibility(id: string, allowed: boolean, reasons: GuardReason[]): void;
  setGuardBanner(id: string, message: GuardBannerKey | null): void;
  setJsonMode(id: string, mode: JsonMode): void;
  formatJson(id: string): Promise<void>;
  restoreJsonFormat(id: string): void;
  setZoom(id: string, zoom: number, fitToWindow: boolean): void;
  zoomBy(id: string, factor: number): void;
  togglePdfNavigation(id: string): void;
  save(id: string): Promise<boolean>;
  saveAs(id: string, destination?: string): Promise<boolean>;
  /** Native close/quit request: intercept, protect unsaved edits (R03). */
  requestWindowClose(): Promise<void>;
  requestClose(id: string): void;
  requestCloseTabs(ids: string[]): void;
  keepPreview(id: string): void;
  togglePinned(id: string): void;
  moveTab(id: string, targetId: string): void;
  closeDoc(id: string): void;
  resolveModal(
    action: 'save' | 'discard' | 'cancel' | 'overwrite' | 'newWindow' | 'currentWindow',
  ): Promise<void>;
  runMenuAction(
    action:
      | 'settings'
      | 'about'
      | 'open'
      | 'new'
      | 'save'
      | 'save-as'
      | 'close-tab'
      | 'open-folder'
      | 'close-folder'
      | 'toggle-sidebar'
      | 'save-all'
      | 'new-window'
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
  openRecent(entry: RecentEntry): Promise<void>;
  workspaceAction(root: string, action: WorkspaceAction): Promise<string | null>;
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
  diskToken: string | null,
): DocRecord {
  const next: DocRecord = {
    ...doc,
    canonicalText: tab.text,
    eol: tab.eol,
    hasBom: tab.hasBom,
    mixedEol: tab.mixedEol,
    revision: doc.savedRevision + 1,
    preview: false,
    pinned: tab.pinned,
    jsonMode: tab.jsonMode,
  };
  if (next.file && tab.fileToken) {
    next.externalChanged = diskToken !== null && diskToken !== tab.fileToken;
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

  const enterFolder = async (path: string) => {
    const epoch = ++workspaceEpoch;
    const remembered = loadWorkspaceSession(path);
    restoringWorkspace = !!remembered?.tabs.length;
    for (const doc of get().docs) releaseDoc(doc.id);
    set({
      docs: [],
      activeId: null,
      workspaceDir: path,
      explorerVisible: true,
      welcomeTabOpen: false,
      modal: null,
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

  const externalChecks = new Map<string, symbol>();

  const reloadFromDisk = async (id: string, path: string): Promise<void> => {
    const findCurrent = () => get().docs.find((d) => d.id === id && d.file?.path === path);
    try {
      const open = await invoke('open_document', { path });
      const doc = findCurrent();
      if (!doc) return;
      if (doc.file?.fileToken === open.identity.fileToken) {
        if (doc.externalChanged) {
          set((s) => ({ docs: updateDoc(s.docs, id, { externalChanged: false }) }));
        }
        return;
      }

      const fresh = docFromOpenResult(id, open);
      if (fresh.kind === 'image') {
        // Use a new asset URL so the webview fetches the changed bytes.
        await rebindDocumentRoot(id, path);
        try {
          const asset = await invoke('register_asset', { documentId: id, reference: path });
          fresh.assetId = asset.assetId;
          fresh.imageMime = asset.mime;
        } catch (e) {
          fresh.assetError = isFileError(e) ? describeFileError(e) : String(e);
        }
      }

      const current = findCurrent();
      if (!current) return;
      dropDocumentViewState(id);
      dropStashedRichEditor(id);
      const keepMode =
        current.mode !== 'wysiwyg' ||
        (!fresh.paged && !fresh.mixedEol && fresh.richEligibility.allowed);
      set((s) => ({
        docs: updateDoc(s.docs, id, {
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
        modal: s.modal?.kind === 'confirm-close' && s.modal.docId === id ? null : s.modal,
      }));
    } catch (e) {
      if (!findCurrent()) return;
      set((s) => ({ docs: updateDoc(s.docs, id, { externalChanged: true }) }));
      throw e;
    }
  };

  const performSave = async (id: string): Promise<boolean> => {
    const doc = acquireWritableSnapshot(id);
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
    // Bind the request to the text/revision being written (R02): edits made
    // while the request is in flight keep the document dirty.
    const revisionAtSave = doc.revision;
    const textAtSave = doc.canonicalText;
    try {
      const { identity } = await invoke('save_text_document', {
        path: doc.file.path,
        kind: doc.kind,
        expectedToken: doc.file.fileToken,
        text: textAtSave,
        eol: doc.eol,
        hasBom: doc.hasBom,
      });
      set((s) => ({
        docs: updateDoc(s.docs, id, {
          file: identity,
          savedRevision: revisionAtSave,
          externalChanged: false,
        }),
      }));
      return true;
    } catch (e) {
      if (isFileError(e)) {
        if (e.code === 'EXTERNAL_MODIFICATION') {
          try {
            await reloadFromDisk(id, doc.file.path);
          } catch (error) {
            get().pushToast(isFileError(error) ? describeFileError(error) : String(error));
          }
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
    const identity = await invoke('save_text_document_as', {
      path: target,
      kind: doc.kind,
      text: doc.canonicalText,
      eol: doc.eol,
      hasBom: doc.hasBom,
      overwritePolicy,
    });
    // Relative Markdown images must be re-resolved against the new root.
    const movedRoot = doc.kind === 'markdown';
    const bound = !movedRoot || (await rebindDocumentRoot(doc.id, identity.path));
    set((s) => ({
      docs: updateDoc(s.docs, doc.id, {
        file: identity,
        savedRevision: doc.revision,
        externalChanged: false,
        ...(movedRoot && {
          assetRootRevision: (s.docs.find((d) => d.id === doc.id)?.assetRootRevision ?? 0) + 1,
        }),
      }),
      modal: null,
    }));
    if (!bound) get().pushToast(t('imageRootFailed'));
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
      if (!doc || !isTextDocument(doc)) return false;
      if (doc.paged) {
        get().pushToast(t('pagedSaveAsDenied'));
        return false;
      }
      await writeCopy(doc, target, 'failIfExists');
      return true;
    } catch (e) {
      if (isFileError(e)) {
        if (e.code === 'PATH_EXISTS' && target) {
          // Remember WHICH destination the user chose (R01): the confirm
          // dialog must overwrite the picked target, not the original file.
          set({ modal: { kind: 'overwrite', docId: id, targetPath: target } });
          return false;
        }
        get().pushToast(describeFileError(e));
        return false;
      }
      get().pushToast(t('saveAsFailed', { error: String(e) }));
      return false;
    }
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
    appUpdate: INITIAL_UPDATE_STATE,

    openPaths: async (paths, opts) => {
      const epoch = workspaceEpoch;
      const restored = opts?.restoredTab;
      const preview = restored?.preview ?? opts?.preview ?? false;
      const activateExisting = (doc: DocRecord) => {
        if (restored) return;
        // An explicit open upgrades the preview even if it races the first read.
        if (!preview && doc.preview) get().keepPreview(doc.id);
        if (opts?.editNewMarkdown && doc.mode === 'read') get().setMode(doc.id, 'wysiwyg');
        set({ activeId: doc.id });
      };
      for (const path of paths) {
        if (epoch !== workspaceEpoch || opts?.canOpen?.() === false) return;
        const kind = fileKindForPath(path);
        if (mutatingPath && pathsWithin(path, mutatingPath)) continue;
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
          const open = await openDocumentOnce(path);
          if (epoch !== workspaceEpoch || opts?.canOpen?.() === false) return;
          if (mutatingPath && pathsWithin(open.identity.path, mutatingPath)) continue;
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
          if (restored || epoch !== workspaceEpoch || opts?.canOpen?.() === false) continue;
          get().pushToast(
            t('openNamedFailed', {
              name: path.split(/[\\/]/).pop() ?? path,
              error: isFileError(e) ? describeFileError(e) : String(e),
            }),
          );
        }
      }
    },

    openNewMarkdown: () => {
      const id = nextId();
      const doc = newUntitledMarkdown(id);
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

    setAppUpdate: (appUpdate) => {
      if (isUpdateState(appUpdate)) {
        updateRevision++;
        set({ appUpdate });
      }
    },

    syncUpdateState: async () => {
      const rev = updateRevision;
      try {
        const next = await invoke('get_update_state');
        if (rev === updateRevision && isUpdateState(next)) set({ appUpdate: next });
      } catch {
        /* ignore when updater state is unavailable */
      }
    },

    checkForUpdate: async (manual = false) => {
      const rev = updateRevision;
      try {
        const next = await invoke('check_for_update', manual ? { manual: true } : undefined);
        if (rev === updateRevision && isUpdateState(next)) set({ appUpdate: next });
      } catch (error) {
        if (manual) {
          const message = isFileError(error)
            ? describeFileError(error)
            : error instanceof Error
              ? error.message
              : String(error);
          get().pushToast(t('updateInstallFailed', { error: message }));
        }
      }
    },

    installUpdate: async () => {
      const previous = get().appUpdate;
      if (previous.status !== 'ready') return;
      set({
        appUpdate: {
          ...previous,
          status: 'installing',
          error: null,
        },
      });
      flushAllEditors();
      await get().syncUnsavedSession();
      try {
        await invoke('install_update');
      } catch (error) {
        const message = isFileError(error)
          ? describeFileError(error)
          : error instanceof Error
            ? error.message
            : String(error);
        set({
          appUpdate: {
            ...previous,
            status: 'ready',
            error: message,
          },
        });
        get().pushToast(t('updateInstallFailed', { error: message }));
      }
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

        if (tab.path) {
          const existing = get().docs.find((d) => d.file?.path === tab.path);
          if (existing) {
            const overlaid = applyUnsavedOverlay(existing, tab, existing.file?.fileToken ?? null);
            set((s) => ({
              docs: updateDoc(s.docs, existing.id, {
                ...overlaid,
                generation: existing.generation + 1,
              }),
            }));
            firstRestoredId ??= existing.id;
            if (tab.active) activeRestoredId = existing.id;
            continue;
          }

          const [authorized] = await invoke('authorize_paths', { paths: [tab.path] }).catch(
            () => [],
          );
          if (!canRestore()) return false;
          const open = authorized ? await openDocumentOnce(authorized).catch(() => null) : null;
          if (!canRestore()) return false;

          if (open) {
            const dup = get().docs.find((d) => d.file?.path === open.identity.path);
            if (dup) {
              const overlaid = applyUnsavedOverlay(dup, tab, open.identity.fileToken);
              set((s) => ({
                docs: updateDoc(s.docs, dup.id, {
                  ...overlaid,
                  generation: dup.generation + 1,
                }),
              }));
              firstRestoredId ??= dup.id;
              if (tab.active) activeRestoredId = dup.id;
              continue;
            }
            const id = nextId();
            const doc = applyUnsavedOverlay(
              docFromOpenResult(id, open),
              tab,
              open.identity.fileToken,
            );
            set((s) => ({ docs: [...s.docs, doc] }));
            if (doc.kind === 'markdown') {
              void rebindDocumentRoot(id, open.identity.path).then((bound) => {
                const current = get().docs.find((entry) => entry.id === id);
                if (bound && current?.file?.path === open.identity.path) {
                  set((s) => ({
                    docs: updateDoc(s.docs, id, {
                      assetRootRevision: current.assetRootRevision + 1,
                    }),
                  }));
                }
              });
            }
            firstRestoredId ??= id;
            if (tab.active) activeRestoredId = id;
            continue;
          }
        }

        const id = nextId();
        const fallback = newUntitledMarkdown(id);
        fallback.kind = tab.kind;
        const doc = applyUnsavedOverlay(fallback, tab, null);
        set((s) => ({ docs: [...s.docs, doc] }));
        firstRestoredId ??= id;
        if (tab.active) activeRestoredId = id;
      }

      const targetId = activeRestoredId ?? firstRestoredId;
      if (targetId) get().activate(targetId);
      return firstRestoredId !== null;
    },

    restoreLastSession: async (canRestore) => {
      if (await get().restoreUnsavedSession(canRestore)) return;
      const entry = loadLastOpen() ?? (get().prefs.recentFilesEnabled ? loadRecent()[0] : null);
      const canOpen = () => canRestore() && !get().workspaceDir && get().docs.length === 0;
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

    openLaunchPaths: async (paths) => {
      const files: string[] = [];
      for (const path of new Set(paths)) {
        try {
          if (!(await invoke('path_is_directory', { path }))) {
            files.push(path);
          } else if (path === get().workspaceDir || (!get().workspaceDir && !get().docs.length)) {
            await get().switchFolder(path);
          } else {
            await invoke('open_folder_window', { path });
          }
        } catch (error) {
          get().pushToast(isFileError(error) ? describeFileError(error) : String(error));
        }
      }
      await get().openPaths(files);
    },

    dropPaths: async (paths) => {
      const authorized = await invoke('authorize_paths', { paths });
      for (const path of authorized) {
        if (await invoke('path_is_directory', { path })) {
          if (get().workspaceDir || get().docs.length) {
            set({ modal: { kind: 'open-folder-window', docId: '', targetPath: path } });
            return;
          }
          await get().switchFolder(path);
        } else await get().openPaths([path]);
      }
    },

    switchFolder: async (path) => {
      if (path === get().workspaceDir) {
        set({ explorerVisible: true });
        saveLastOpen({ path, directory: true });
        recordRecent(path, true);
        return;
      }
      flushAllEditors();
      if (get().docs.some(isDirty)) {
        set({ modal: { kind: 'confirm-folder', docId: get().activeId ?? '', targetPath: path } });
        return;
      }
      await enterFolder(path);
    },

    closeFolder: () => {
      if (!get().workspaceDir) return;
      workspaceEpoch++;
      restoringWorkspace = false;
      set({ workspaceDir: null });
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

    togglePdfNavigation: (id) =>
      set((s) => {
        const doc = s.docs.find((entry) => entry.id === id);
        if (doc?.kind !== 'pdf') return s;
        return { docs: updateDoc(s.docs, id, { pdfNavigationOpen: !doc.pdfNavigationOpen }) };
      }),

    save: (id) => {
      const path = get().docs.find((doc) => doc.id === id)?.file?.path;
      if (path && mutatingPath && pathsWithin(path, mutatingPath)) return Promise.resolve(false);
      return serializeDiskChange(id, () => performSave(id));
    },

    saveAs: (id, destination) => {
      const path = get().docs.find((doc) => doc.id === id)?.file?.path;
      if (path && mutatingPath && pathsWithin(path, mutatingPath)) return Promise.resolve(false);
      return serializeDiskChange(id, () => performSaveAs(id, destination));
    },

    requestWindowClose: async () => {
      // Hot Exit: flush every mounted editor, persist any unsaved tabs, and
      // let the window close without prompting.
      flushAllEditors();
      const snapshot = buildUnsavedSessionSnapshot(get());
      try {
        await invoke('save_unsaved_session', { snapshot });
      } catch (e) {
        if (snapshot.tabs.length > 0) {
          get().pushToast(
            t('saveFailed', { error: isFileError(e) ? describeFileError(e) : String(e) }),
          );
          return;
        }
      }
      await invoke('confirm_close').catch(() => undefined);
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

    closeDoc: (id) => {
      releaseDoc(id);
      set((s) => {
        const idx = s.docs.findIndex((d) => d.id === id);
        const docs = s.docs.filter((d) => d.id !== id);
        let activeId = s.activeId;
        if (s.activeId === id) {
          activeId = docs[Math.min(idx, docs.length - 1)]?.id ?? null;
        }
        return { docs, activeId, modal: null };
      });
    },

    resolveModal: async (action) => {
      const { modal } = get();
      if (!modal) return;
      const { kind, docId } = modal;
      if (kind === 'about') {
        set({ modal: null });
        return;
      }
      if (kind === 'open-folder-window') {
        if (action === 'currentWindow' && modal.targetPath) {
          set({ modal: null });
          await get().switchFolder(modal.targetPath);
          return;
        }
        if (action === 'newWindow' && modal.targetPath) {
          try {
            await invoke('open_folder_window', { path: modal.targetPath });
          } catch (e) {
            get().pushToast(
              t('openWindowFailed', { error: isFileError(e) ? describeFileError(e) : String(e) }),
            );
            return;
          }
        }
        set({ modal: null });
        return;
      }
      if (kind === 'confirm-folder') {
        if (action === 'cancel') {
          set({ modal: null });
          return;
        }
        if (action === 'save') {
          await get().saveAll();
          flushAllEditors();
          if (get().docs.some(isDirty)) return;
        } else if (action !== 'discard') return;
        if (modal.targetPath) await enterFolder(modal.targetPath);
        return;
      }
      if (kind === 'confirm-close') {
        if (action === 'cancel') {
          // T-007: cancel keeps tab + edits + disk untouched.
          set({ modal: null });
          return;
        }
        if (action === 'discard') {
          get().closeDoc(docId);
          get().requestCloseTabs(modal.remainingCloseIds ?? []);
          return;
        }
        if (action === 'save') {
          const ok = await get().save(docId);
          if (!ok) return;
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
        // Overwrite the destination the user actually picked in the save
        // dialog (R01) — falling back to the current file only when the
        // modal carries no target (should not happen).
        const target =
          modal.targetPath ?? get().docs.find((d) => d.id === docId)?.file?.path ?? null;
        if (action === 'overwrite' && target) {
          await serializeDiskChange(docId, async () => {
            // Snapshot AFTER the modal await (F03): late editor input must be
            // part of the overwritten file, not left behind in the buffer.
            const doc = acquireWritableSnapshot(docId);
            if (!doc || !isTextDocument(doc)) {
              set({ modal: null });
              return;
            }
            // Defensive (RR03): paged docs can no longer reach the overwrite
            // dialog, but the write entry stays guarded anyway.
            if (doc.paged) {
              get().pushToast(t('pagedOverwriteDenied'));
              set({ modal: null });
              return;
            }
            try {
              await writeCopy(doc, target, 'overwrite');
            } catch (e) {
              get().pushToast(
                isFileError(e) ? describeFileError(e) : t('saveFailed', { error: String(e) }),
              );
              set({ modal: null });
            }
          });
        } else {
          set({ modal: null });
        }
        return;
      }
    },

    runMenuAction: async (action) => {
      const store = get();
      const activeId = store.activeId;
      switch (action) {
        case 'settings':
          set({ settingsOpen: true });
          break;
        case 'about':
          set({ modal: { kind: 'about', docId: '' } });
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
          if (store.workspaceDir && !store.settingsOpen && !store.modal)
            store.setExplorerVisible(!store.explorerVisible);
          break;
        case 'new':
          store.openNewMarkdown();
          break;
        case 'new-window':
          // Handled natively by the Rust menu handler; nothing to do here.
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
      const doc = get().docs.find((d) => d.file?.path === path);
      if (!doc) return;
      const check = Symbol();
      externalChecks.set(path, check);
      const current = () => get().docs.find((d) => d.id === doc.id && d.file?.path === path);
      try {
        // The save response can arrive after the watcher echo.
        await saveQueues.get(doc.id)?.catch(() => undefined);
        const before = current();
        if (!before || externalChecks.get(path) !== check) return;
        let disk;
        try {
          disk = await invoke('stat_document', { path });
        } catch {
          if (externalChecks.get(path) === check && current()?.file === before.file) {
            set((s) => ({ docs: updateDoc(s.docs, doc.id, { externalChanged: true }) }));
          }
          return;
        }
        if (externalChecks.get(path) !== check || current()?.file !== before.file) return;
        if (disk.fileToken === before.file?.fileToken) {
          if (before.externalChanged) {
            set((s) => ({ docs: updateDoc(s.docs, doc.id, { externalChanged: false }) }));
          }
          return;
        }
        await serializeDiskChange(doc.id, async () => {
          if (externalChecks.get(path) !== check || current()?.file !== before.file) return;
          await reloadFromDisk(doc.id, path).catch(() => undefined);
        });
      } finally {
        if (externalChecks.get(path) === check) externalChecks.delete(path);
      }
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

    openRecent: async (entry) => {
      const [path] = await invoke('authorize_paths', { paths: [entry.path] });
      if (!path) return;
      if (!entry.directory) {
        await get().openPaths([path]);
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
                docs: updateDoc(state.docs, doc.id, { file: null, externalChanged: false }),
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
              externalChanged: false,
            }),
          }));
          void invoke('stat_document', { path, watch: true })
            .then((identity) => {
              if (identity.fileToken !== file.fileToken) void get().markExternalChange(path);
            })
            .catch(() => void get().markExternalChange(path));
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
