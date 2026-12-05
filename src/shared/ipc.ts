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
  OpenResult,
  OverwritePolicy,
  PageResult,
  RecentEntry,
  TextFileKind,
  UnsavedSessionSnapshot,
  UpdateState,
} from './types';

import type { Locale } from './i18n/messages';

export type WorkspaceAction =
  | { kind: 'create'; parent: string; directory: boolean }
  | { kind: 'rename'; path: string; name: string }
  | { kind: 'transfer'; path: string; parent: string; cut: boolean }
  | { kind: 'trash'; path: string };

export interface IpcBackend {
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
  open_document(args: { path: string }): Promise<OpenResult>;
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
  }): Promise<FileIdentity>;
  stat_document(args: { path: string; watch?: boolean }): Promise<FileIdentity>;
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
  take_pending_open_paths(): Promise<string[]>;
  /** Let the native close through after saving any unsaved session (Hot Exit). */
  confirm_close(): Promise<void>;
  save_unsaved_session(args: { snapshot: UnsavedSessionSnapshot }): Promise<void>;
  load_unsaved_session(): Promise<UnsavedSessionSnapshot | null>;
  pick_folder(): Promise<string | null>;
  list_directory(args: { path: string }): Promise<DirListing>;
  workspace_file_action(args: { root: string; action: WorkspaceAction }): Promise<string | null>;
  get_update_state(): Promise<UpdateState>;
  check_for_update(args?: { manual?: boolean }): Promise<UpdateState>;
  install_update(): Promise<void>;
}

export type IpcCommand = keyof IpcBackend;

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
  ...args: Parameters<IpcBackend[C]> extends [] ? [] : [Parameters<IpcBackend[C]>[0]]
): Promise<Awaited<ReturnType<IpcBackend[C]>>> {
  if (injected) {
    const fn = injected[cmd];
    if (!fn) throw new Error(`mock backend missing command: ${cmd}`);
    return (fn as (a: unknown) => Promise<unknown>)(args[0]) as Awaited<ReturnType<IpcBackend[C]>>;
  }
  if (isTauriRuntime()) {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: { invoke: (c: string, a?: unknown) => Promise<unknown> };
      }
    ).__TAURI_INTERNALS__;
    return internals.invoke(cmd, args[0]) as Awaited<ReturnType<IpcBackend[C]>>;
  }
  throw new Error(t('ipcUnavailable'));
}
