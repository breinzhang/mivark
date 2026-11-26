// Canonical frontend type definitions (04-INTERFACES-AND-DATA.md).
// Keep in sync with src-tauri/src/types.rs / error.rs; both sides serialize
// with camelCase / SCREAMING_SNAKE_CASE respectively.

export type FileKind = 'markdown' | 'json' | 'image' | 'pdf';
export type MarkdownMode = 'wysiwyg' | 'read' | 'source' | 'split';
export type JsonMode = 'raw' | 'tree';
export type Eol = 'lf' | 'crlf';

export interface FileIdentity {
  path: string;
  displayName: string;
  kind: FileKind;
  /** Opaque backend version id: hex SHA-256 of file bytes, or 'missing'. */
  fileToken: string;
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

export type OverwritePolicy = 'failIfExists' | 'overwrite';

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
  | { type: 'children'; requestId: number; pointer: string; offset: number; limit: number }
  | { type: 'dispose'; requestId: number };

export interface JsonTreeNode {
  pointer: string;
  key: string;
  type: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  preview: string;
  hasChildren: boolean;
  childCount: number;
  /** Present for numbers that lost safe-integer precision. */
  precisionWarning?: boolean;
}

export type JsonWorkerResponse =
  | { type: 'parsed'; requestId: number; ok: true; rootType: string; precisionLoss?: boolean }
  | { type: 'parsed'; requestId: number; ok: false; error: string; offset?: number }
  | { type: 'children'; requestId: number; nodes: JsonTreeNode[]; total: number }
  | { type: 'error'; requestId: number; message: string };

// ---------- rich-edit guard (04-INTERFACES §3.1) ----------

export interface RichEditGuardResult {
  allowed: boolean;
  reasons: string[];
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

export const JSON_TREE_LIMITS = {
  /** Files above this size never build a tree (01-PRODUCT-SPEC §6). */
  parseMaxBytes: 8 * 1024 * 1024,
  /** Max children fetched per request. */
  childPageLimit: 200,
  /** Walk/expand depth guard. */
  maxDepth: 100,
  /** Preview truncation length. */
  previewLength: 160,
} as const;
