import { Channel } from '@tauri-apps/api/core';
import { t } from './i18n/locale';
// Typed IPC layer. In the packaged Tauri app this forwards to
// window.__TAURI_INTERNALS__.invoke. In plain-browser mode (vite dev without
// Tauri, Playwright E2E, unit tests) a pluggable backend implementing the
// exact same command surface is used, so app logic is testable end-to-end.
import type {
  AssetInfo,
  DirListing,
  Eol,
  FileIdentity,
  NewDocumentKind,
  OpenBatch,
  OpenResult,
  OverwritePolicy,
  PageResult,
  RecentEntry,
  SaveAsResult,
  TextFileKind,
  UnsavedSessionSnapshot,
  UpdateConfig,
  UpdateConfigSnapshot,
  UpdateInstallRequest,
  UpdateState,
} from './types';

import type { Locale } from './i18n/messages';
import type {
  PreviewResult,
  RuleSettings,
  ProjectBinding,
  ProjectSyncStatus,
  SourceInput,
  SourceView,
  SyncConfigView,
  SyncMode,
  TestReport,
} from '../features/sync/syncApi';

export type WorkspaceAction =
  | { kind: 'create'; parent: string; entry: NewDocumentKind | 'file' | 'directory' }
  | { kind: 'rename'; path: string; name: string }
  | { kind: 'transfer'; path: string; parent: string; cut: boolean }
  | { kind: 'trash'; path: string };

export interface QuickOpenIndex {
  files: { path: string; relativePath: string }[];
  truncated: boolean;
  skipped: number;
}

export interface FolderSearchHit {
  path: string;
  relativePath: string;
  line: number;
  column: number;
  before: string;
  matched: string;
  after: string;
}

export interface FolderSearchSummary {
  truncated: boolean;
  count: number;
  files: Record<string, { token: string; count: number }>;
}

export interface FolderReplaceTarget {
  path: string;
  line: number;
  column: number;
  matched: string;
}

export interface FolderReplaceFileResult {
  path: string;
  identity: FileIdentity;
  text: string;
  eol: Eol;
  hasBom: boolean;
  mixedEol: boolean;
  replacements: number;
}

export interface FolderReplaceSummary {
  resumeColumn?: number;
  replacedCount: number;
  fileCount: number;
  files: FolderReplaceFileResult[];
  error?: string | null;
}

interface FolderSearchIpcBackend {
  begin_folder_search(args: { root: string }): Promise<string>;
  scan_folder_search(args: {
    id: string;
    query: string;
    showHiddenFiles: boolean;
    useRegex?: boolean;
    include?: string;
    exclude?: string;
    results: { onmessage(hits: FolderSearchHit[]): void };
  }): Promise<FolderSearchSummary | null>;
  cancel_folder_search(args: { id: string }): Promise<void>;
  replace_folder_search(args: {
    root: string;
    query: string;
    replacement: string;
    showHiddenFiles: boolean;
    useRegex?: boolean;
    include?: string;
    exclude?: string;
    target?: FolderReplaceTarget;
    preview?: FolderSearchSummary;
    dirtyPaths?: string[];
  }): Promise<FolderReplaceSummary>;
}

export function folderSearchChannel(onmessage: (hits: FolderSearchHit[]) => void) {
  return isTauriRuntime() ? new Channel(onmessage) : { onmessage };
}

interface QuickOpenIpcBackend {
  begin_quick_open(args: { root: string }): Promise<string>;
  scan_quick_open(args: { id: string; showHiddenFiles: boolean }): Promise<QuickOpenIndex | null>;
  cancel_quick_open(args: { id: string }): Promise<void>;
}

interface WindowMenuIpcBackend {
  window_menu_action(args: { action: 'new-window' | 'quit' }): Promise<void>;
  start_window_drag(): Promise<void>;
  print_markdown(): Promise<void>;
}

interface MarkdownImageIpcBackend {
  pick_markdown_image(): Promise<string | null>;
  pick_markdown_file(): Promise<string | null>;
  import_markdown_image(args: {
    documentId: string;
    documentPath: string;
    sourcePath: string;
  }): Promise<string>;
}

interface AutomaticUpdateIpcBackend {
  initialize_update_config(args: { legacyAutoCheck: boolean }): Promise<UpdateConfigSnapshot>;
  get_update_config(): Promise<UpdateConfigSnapshot | null>;
  set_update_config(args: {
    config: UpdateConfig;
    expectedRevision: number;
  }): Promise<UpdateConfigSnapshot>;
  confirm_update_window(args: { installationId: number; error?: string }): Promise<void>;
}

export interface SyncIpcBackend {
  sync_get_config(): Promise<SyncConfigView>;
  sync_save_source(args: { source: SourceInput; secret: string | null }): Promise<SourceView>;
  sync_delete_source(args: { id: string }): Promise<void>;
  sync_set_default_source(args: { id: string | null }): Promise<void>;
  sync_test_source(args: { source: SourceInput; secret: string | null }): Promise<TestReport>;
  sync_set_project(args: {
    root: string;
    enabled: boolean;
    remoteName: string;
    autoIntervalSec: number;
  }): Promise<ProjectBinding>;
  sync_project_opened(args: { root: string }): Promise<void>;
  sync_run(args: { root: string; sourceId: string | null; mode: SyncMode }): Promise<string>;
  sync_cancel(args: { jobId: string }): Promise<void>;
  sync_confirm(args: { jobId: string; accept: boolean }): Promise<void>;
  sync_pending_confirms(): Promise<import('../features/sync/syncApi').SyncConfirmRequest[]>;
  sync_status(args: { root: string }): Promise<ProjectSyncStatus>;
  sync_read_rules(args: { root: string }): Promise<RuleSettings>;
  sync_save_rules(args: {
    root: string;
    expected: string | null;
    text: string;
  }): Promise<RuleSettings>;
  sync_preview(args: { root: string }): Promise<PreviewResult>;
  sync_reveal_backups(args: { root: string; backupRelPath: string | null }): Promise<void>;
}

export interface IpcBackend extends Partial<
  QuickOpenIpcBackend &
    FolderSearchIpcBackend &
    WindowMenuIpcBackend &
    MarkdownImageIpcBackend &
    AutomaticUpdateIpcBackend &
    SyncIpcBackend
> {
  list_system_fonts(): Promise<string[]>;
  sync_app_menu(args: {
    locale: Locale;
    entries: RecentEntry[];
    projects: string[];
  }): Promise<void>;
  path_is_directory(args: { path: string }): Promise<boolean>;
  open_folder_window(args: { path: string }): Promise<void>;
  take_pending_folder(): Promise<string | null>;
  authorize_paths(args: { paths: string[] }): Promise<string[]>;
  pick_open_files(): Promise<string[]>;
  pick_save_destination(args: { defaultName: string; kind: TextFileKind }): Promise<string | null>;
  open_document(args: { path: string; exactPath?: boolean }): Promise<OpenResult>;
  read_pdf(args: { path: string; fileToken: string }): Promise<ArrayBuffer>;
  reveal_path(args: { path: string }): Promise<void>;
  read_file_page(args: {
    path: string;
    fileToken: string;
    byteOffset: number;
    maxBytes: number;
  }): Promise<PageResult>;
  save_text_document(args: {
    path: string;
    kind: TextFileKind;
    expectedToken: string;
    text: string;
    eol: Eol;
    hasBom: boolean;
  }): Promise<{ identity: FileIdentity }>;
  save_text_document_as(args: {
    path: string;
    kind: TextFileKind;
    text: string;
    eol: Eol;
    hasBom: boolean;
    overwritePolicy: OverwritePolicy;
  }): Promise<SaveAsResult>;
  stat_document(args: { path: string }): Promise<FileIdentity>;
  sync_document_watches(args: { paths: string[] }): Promise<string[]>;
  /**
   * Resolve a relative link against the document's directory ON THE RUST
   * side (RR08): fragment/query stripped, percent-decoded, joined and
   * canonicalized with real path semantics (Windows backslashes, UNC, drive
   * letters). NOT authorized here — authorization happens on open.
   */
  resolve_relative_target(args: {
    documentPath: string;
    reference: string;
  }): Promise<string | null>;
  bind_document_root(args: { documentId: string; path: string }): Promise<void>;
  register_asset(args: { documentId: string; reference: string }): Promise<AssetInfo>;
  release_document_assets(args: { documentId: string }): Promise<void>;
  open_external_url(args: { url: string }): Promise<void>;
  open_external_file(args: { path: string }): Promise<void>;
  take_pending_open_paths(): Promise<OpenBatch[]>;
  /** Let the native close through after saving any unsaved session (Hot Exit). */
  confirm_close(): Promise<void>;
  save_unsaved_session(args: { snapshot: UnsavedSessionSnapshot }): Promise<void>;
  forget_unsaved_tab(args: { id: string }): Promise<void>;
  load_unsaved_session(): Promise<UnsavedSessionSnapshot | null>;
  pick_folder(): Promise<string | null>;
  list_directory(args: {
    path: string;
    revealChild?: string;
    showHiddenFiles?: boolean;
  }): Promise<DirListing>;
  workspace_file_action(args: { root: string; action: WorkspaceAction }): Promise<string | null>;
  get_update_state(): Promise<UpdateState>;
  check_for_update(args?: { manual?: boolean }): Promise<UpdateState>;
  install_update(args: UpdateInstallRequest): Promise<void>;
}

type Commands = IpcBackend &
  QuickOpenIpcBackend &
  FolderSearchIpcBackend &
  WindowMenuIpcBackend &
  MarkdownImageIpcBackend &
  AutomaticUpdateIpcBackend &
  SyncIpcBackend;
export type IpcCommand = keyof Commands;

let injected: IpcBackend | null = null;

/** Install a mock backend (tests / browser dev mode). Pass null to reset. */
export function setIpcBackend(backend: IpcBackend | null): void {
  injected = backend;
}

export function hasInjectedBackend(): boolean {
  return injected !== null;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

// Dev/E2E seam: Playwright installs window.__MIVARK_MOCK_IPC__ via an init
// script that runs before this module loads. Never active in Tauri builds.
if (import.meta.env.DEV && typeof window !== 'undefined' && !isTauriRuntime()) {
  const mock = (window as unknown as Record<string, unknown>).__MIVARK_MOCK_IPC__;
  if (mock) injected = mock as IpcBackend;
}

export async function invoke<C extends IpcCommand>(
  cmd: C,
  ...args: Parameters<Commands[C]> extends [] ? [] : [Parameters<Commands[C]>[0]]
): Promise<Awaited<ReturnType<Commands[C]>>> {
  if (injected) {
    const fn = injected[cmd];
    if (!fn) throw new Error(`mock backend missing command: ${cmd}`);
    return (fn as (a: unknown) => Promise<unknown>)(args[0]) as Awaited<ReturnType<Commands[C]>>;
  }
  if (isTauriRuntime()) {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> };
      }
    ).__TAURI_INTERNALS__;
    return internals.invoke(cmd, args[0]) as Awaited<ReturnType<Commands[C]>>;
  }
  throw new Error(t('ipcUnavailable'));
}
