import type { MessageParams } from './i18n/messages';

// Canonical frontend type definitions (04-INTERFACES-AND-DATA.md).
// Keep in sync with src-tauri/src/types.rs / error.rs; both sides serialize
// with camelCase / SCREAMING_SNAKE_CASE respectively.

export type NewDocumentKind = 'markdown' | 'json';
export type TextFileKind = NewDocumentKind | 'text';
export type FileKind = TextFileKind | 'image' | 'pdf';
export function isTextFileKind(kind: unknown): kind is TextFileKind {
  return kind === 'markdown' || kind === 'json' || kind === 'text';
}

export type MarkdownMode = 'wysiwyg' | 'read' | 'source' | 'split';
export type JsonMode = 'raw' | 'visual';
export type Eol = 'lf' | 'crlf';

export interface OpenBatch {
  source: 'launch' | 'drop';
  items: (
    { kind: 'file' | 'folder'; path: string } | { kind: 'error'; path: string; error: FileError }
  )[];
}

export interface FileIdentity {
  path: string;
  displayName: string;
  kind: FileKind;
  /** Opaque backend version id: hex SHA-256 of file bytes, or 'missing'. */
  fileToken: string;
  /** Opaque native file identity that can survive a rename or move. */
  fileKey?: string;
  sizeBytes: number;
  modifiedAtMs: number;
}

export interface OpenResult {
  identity: FileIdentity;
  kind: FileKind;
  eol: Eol | null;
  hasBom: boolean | null;
  mixedEol: boolean | null;
  text: string | null;
  paged: boolean;
}

export interface PageResult {
  text: string;
  nextByteOffset: number;
  eof: boolean;
}

export type OverwritePolicy =
  { kind: 'failIfExists' } | { kind: 'overwrite'; expectedToken: string };

export type SaveAsResult =
  { kind: 'saved'; identity: FileIdentity } | { kind: 'conflict'; targetToken: string | null };

export interface AssetInfo {
  assetId: string;
  mime: string;
  sizeBytes: number;
}

export type FileErrorCode =
  | 'NOT_FOUND'
  | 'PERMISSION_DENIED'
  | 'UNSUPPORTED_TYPE'
  | 'INVALID_UTF8'
  | 'FILE_TOO_LARGE'
  | 'EXTERNAL_MODIFICATION'
  | 'DISK_FULL'
  | 'ATOMIC_REPLACE_FAILED'
  | 'INVALID_PATH'
  | 'ASSET_OUTSIDE_ROOT'
  | 'ASSET_TYPE_DENIED'
  | 'NOT_AUTHORIZED'
  | 'PATH_EXISTS'
  | 'CONDITION_FAILED'
  | 'AUTH_FAILED'
  | 'NETWORK_ERROR'
  | 'UNKNOWN';

export interface FileError {
  code: FileErrorCode;
  message: string;
  recoverable: boolean;
}

export function isFileError(value: unknown): value is FileError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as FileError).code === 'string' &&
    typeof (value as FileError).message === 'string'
  );
}

// ---------- JSON worker protocol (04-INTERFACES §4) ----------

export type JsonWorkerRequest =
  | { type: 'parse'; requestId: number; text: string }
  | { type: 'validate'; requestId: number; text: string }
  | { type: 'children'; requestId: number; branch: string; offset: number; limit: number }
  | { type: 'format'; requestId: number; text: string }
  | { type: 'dispose'; requestId: number };

export type JsonValueType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export interface JsonEntry {
  key: string;
  type: JsonValueType;
  preview: string;
  editValue?: string;
  keyRange?: { from: number; to: number };
  nextKey?: string;
  hasChildren: boolean;
  childCount: number;
  from: number;
  to: number;
  remove?: { from: number; to: number };
}

export interface JsonPage {
  kind: JsonValueType;
  from: number;
  to: number;
  nodes: JsonEntry[];
  nextKey?: string;
  total: number;
}

export interface JsonErrorLocation {
  /** UTF-16 offsets in the text supplied to the worker. */
  from: number;
  to: number;
  /** One-based line and Unicode code point column. */
  line: number;
  column: number;
}

export interface JsonDiagnostic {
  error: string;
  location?: JsonErrorLocation;
}

export type JsonWorkerResponse =
  | { type: 'parsed'; requestId: number; ok: true }
  | { type: 'parsed'; requestId: number; ok: false; diagnostic: JsonDiagnostic }
  | { type: 'validated'; requestId: number; diagnostic: JsonDiagnostic | null }
  | ({ type: 'children'; requestId: number } & JsonPage)
  | { type: 'format'; requestId: number; text: string }
  | { type: 'error'; requestId: number; message: string };

// ---------- rich-edit guard (04-INTERFACES §3.1) ----------

export type GuardReason = {
  key: 'richGuardSize' | 'richGuardComplexity' | 'richGuardMismatch' | 'richGuardParseFailed';
  params?: MessageParams;
};

export interface RichEditGuardResult {
  allowed: boolean;
  reasons: GuardReason[];
  markdownBody: string;
  headerRaw: string;
  semanticEquivalent: boolean;
}

// ---------- workspace explorer (user report 2026-11-03) ----------

export interface RecentEntry {
  path: string;
  directory: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  fileKind: FileKind | null;
  sizeBytes: number;
}

export interface DirListing {
  path: string;
  entries: DirEntry[];
  truncated: boolean;
}

export interface UnsavedTabSnapshot {
  tabId?: string;
  kind: TextFileKind;
  path: string | null;
  displayName: string | null;
  fileToken: string | null;
  sizeBytes: number | null;
  modifiedAtMs: number | null;
  text: string;
  eol: Eol;
  hasBom: boolean;
  mixedEol: boolean;
  mode: MarkdownMode;
  jsonMode: JsonMode;
  pinned: boolean;
  active: boolean;
}

export interface UnsavedSessionSnapshot {
  version: number;
  workspaceDir: string | null;
  tabs: UnsavedTabSnapshot[];
}

export const JSON_VISUAL_LIMITS = {
  /** Files above this cap can still be edited in raw view without diagnostics. */
  parseMaxBytes: 8 * 1024 * 1024,
  /** Max children fetched per request. */
  childPageLimit: 200,
  /** Maximum drill-down depth. */
  maxDepth: 100,
  /** Preview truncation length. */
  previewLength: 320,
} as const;

export type UpdateStatus =
  'idle' | 'checking' | 'downloading' | 'verifying' | 'ready' | 'preparing' | 'installing';

export const UPDATE_SOURCES = ['npmMirror', 'npm', 'custom', 'github'] as const;
export type UpdateSource = (typeof UPDATE_SOURCES)[number];
export type InstallChannel =
  | 'installed'
  | 'npmCache'
  | 'npmPortable'
  | 'windowsPortable'
  | 'readOnlyApp'
  | 'windowsOtherInstall';

export interface UpdateConfig {
  schema: 1;
  source: UpdateSource;
  customRegistry: string | null;
  autoCheck: boolean;
}

export interface UpdateConfigSnapshot extends UpdateConfig {
  revision: number;
}

export function isUpdateConfig(value: unknown): value is UpdateConfigSnapshot {
  if (typeof value !== 'object' || !value) return false;
  const config = value as Record<string, unknown>;
  return (
    config.schema === 1 &&
    typeof config.revision === 'number' &&
    Number.isSafeInteger(config.revision) &&
    config.revision > 0 &&
    UPDATE_SOURCES.includes(config.source as UpdateSource) &&
    (config.customRegistry === null || typeof config.customRegistry === 'string') &&
    typeof config.autoCheck === 'boolean'
  );
}

export interface UpdateInstallRequest {
  candidateId: number;
  version: string;
}

export interface UpdateState {
  revision?: number;
  channel?: InstallChannel;
  source?: UpdateSource | null;
  fallback?: boolean;
  result?: 'latest' | 'unconfirmed' | 'failed' | 'notConfigured' | null;
  installationId?: number | null;
  candidateId?: number | null;
  status: UpdateStatus;
  version: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  notes: string | null;
  error: string | null;
}

export const INITIAL_UPDATE_STATE: UpdateState = {
  status: 'idle',
  version: null,
  downloadedBytes: 0,
  totalBytes: null,
  percent: null,
  notes: null,
  error: null,
};

const UPDATE_STATUSES = new Set<UpdateStatus>([
  'idle',
  'checking',
  'downloading',
  'verifying',
  'ready',
  'preparing',
  'installing',
]);

export function isUpdateState(value: unknown): value is UpdateState {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.status === 'string' &&
    UPDATE_STATUSES.has(candidate.status as UpdateStatus) &&
    (candidate.version === null || typeof candidate.version === 'string') &&
    typeof candidate.downloadedBytes === 'number' &&
    (candidate.totalBytes === null || typeof candidate.totalBytes === 'number') &&
    (candidate.percent === null || typeof candidate.percent === 'number') &&
    (candidate.notes === null || typeof candidate.notes === 'string') &&
    (candidate.error === null || typeof candidate.error === 'string')
  );
}
