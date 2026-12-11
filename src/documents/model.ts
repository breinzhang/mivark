import type { Translator } from '../shared/i18n/messages';
import { assessRichEditEligibility, describeGuardReasons } from '../features/markdown/guard';
import { fileNameAndExtension, textFileTypeForPath } from '../shared/textFileTypes';
import { isTextFileKind } from '../shared/types';
import type {
  Eol,
  FileError,
  FileIdentity,
  FileKind,
  GuardReason,
  JsonMode,
  MarkdownMode,
  OpenResult,
  TextFileKind,
} from '../shared/types';

export interface TextLocation {
  line: number;
  column: number;
  matched: string;
}

export type GuardBannerKey =
  | 'richUnavailableSource'
  | 'richUnavailableEdits'
  | 'richUnavailableUseSource'
  | 'richUnavailableBack'
  | 'richPagedDenied'
  | 'richMixedEolDenied';

export type DiskChange =
  | { kind: 'changed'; disk: OpenResult }
  | { kind: 'missing' }
  | { kind: 'unavailable'; error?: FileError | string };

/** Editor views share one buffer per text document. */
export interface DocRecord {
  id: string;
  kind: FileKind;
  /** null for a new untitled text document. */
  file: FileIdentity | null;

  // ---- text documents ----
  /** The editable UTF-8 buffer, normalized to LF. */
  canonicalText: string;
  textNavigation?: { location: TextLocation; isCurrent(): boolean };
  eol: Eol;
  hasBom: boolean;
  mixedEol: boolean;
  revision: number;
  savedRevision: number;
  /** Recovery must wait for an explicit save even when auto-save is enabled. */
  recovered: boolean;
  /** Large text documents can open as a paged preview. */
  paged: boolean;

  // ---- markdown ----
  mode: MarkdownMode;
  markdownOutlineOpen?: boolean;
  markdownNavigation?: { fragment: string };
  richEligibility: { allowed: boolean; reasons: GuardReason[] };

  // ---- json ----
  jsonMode: JsonMode;
  jsonFormatBackup?: { original: string; formatted: string; cleanRevision: number | null };

  // ---- image and PDF viewing ----
  assetId: string | null;
  imageMime: string | null;
  zoom: number;
  fitToWindow: boolean;
  pdfNavigationOpen: boolean;

  // ---- ui ----
  /** Bumped on reload/replacement; stale editors must not push updates. */
  generation: number;
  /**
   * Bumped when the document's asset root directory changed (saveAs to a
   * different folder, untitled → first save). Reader images and WYSIWYG
   * image rewrites key off it so caches resolved against the OLD root are
   * invalidated and re-resolved (RR09).
   */
  assetRootRevision: number;
  /**
   * VSCode-style preview tab: opened by a single click in the explorer and
   * replaced by the next preview; a double-click pins the tab (preview=false).
   */
  preview: boolean;
  pinned: boolean;
  /** Disk snapshot awaiting review, or the reason it could not be read. */
  externalChanged: DiskChange | null;
  guardBanner: GuardBannerKey | null;
  assetError: string | null;
}

export const PDF_MIN_ZOOM = 0.25;
export const PDF_MAX_ZOOM = 4;

export function isTextDocument(doc: DocRecord): doc is DocRecord & { kind: TextFileKind } {
  return isTextFileKind(doc.kind);
}

export function isDirty(doc: DocRecord): boolean {
  return doc.revision !== doc.savedRevision;
}

export function isAutoSaveCandidate(
  doc: DocRecord | null | undefined,
): doc is DocRecord & { kind: TextFileKind; file: FileIdentity } {
  return (
    !!doc &&
    isTextDocument(doc) &&
    doc.file !== null &&
    !doc.file.path.startsWith('virtual:') &&
    !doc.paged &&
    !doc.externalChanged &&
    !doc.recovered &&
    isDirty(doc)
  );
}

export function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function fileKindForPath(path: string): FileKind | null {
  const { extension: ext } = fileNameAndExtension(path);
  if (['md', 'markdown', 'mdown'].includes(ext)) return 'markdown';
  if (ext === 'json') return 'json';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
  if (textFileTypeForPath(path)) return 'text';
  return null;
}

export function newUntitledDocument(id: string, kind: TextFileKind): DocRecord {
  return {
    id,
    kind,
    file: null,
    canonicalText: kind === 'json' ? '{}\n' : '',
    eol: 'lf',
    hasBom: false,
    mixedEol: false,
    revision: 0,
    savedRevision: 0,
    recovered: false,
    mode: 'wysiwyg',
    richEligibility: { allowed: true, reasons: [] },
    paged: false,
    jsonMode: 'raw',
    assetId: null,
    imageMime: null,
    zoom: 1,
    fitToWindow: true,
    pdfNavigationOpen: true,
    generation: 0,
    assetRootRevision: 0,
    preview: false,
    pinned: false,
    externalChanged: null,
    guardBanner: null,
    assetError: null,
  };
}

export function newUntitledMarkdown(id: string): DocRecord {
  return newUntitledDocument(id, 'markdown');
}

export function docFromOpenResult(
  id: string,
  open: {
    identity: FileIdentity;
    kind: FileKind;
    eol: Eol | null;
    hasBom: boolean | null;
    mixedEol: boolean | null;
    text: string | null;
    paged: boolean;
  },
): DocRecord {
  const base = newUntitledMarkdown(id);
  const record: DocRecord = {
    ...base,
    kind: open.kind,
    file: open.identity,
    paged: open.paged,
  };
  switch (open.kind) {
    case 'json':
    case 'text':
    case 'markdown':
      record.canonicalText = normalizeToLf(open.text ?? '');
      record.eol = open.eol ?? 'lf';
      record.hasBom = open.hasBom ?? false;
      record.mixedEol = open.mixedEol ?? false;
      if (open.kind !== 'markdown') break;
      record.mode = 'read';
      if (!record.paged) {
        const guard = assessRichEditEligibility(record.canonicalText);
        record.richEligibility = { allowed: guard.allowed, reasons: guard.reasons };
      }
      break;
    case 'pdf':
      break;
    case 'image':
      record.zoom = 1;
      record.fitToWindow = true;
      break;
  }
  return record;
}

export function describeLoadError(err: FileError): string {
  return err.message;
}

export function describeGuardBanner(doc: DocRecord, t: Translator): string | null {
  if (!doc.guardBanner) return null;
  if (doc.guardBanner === 'richPagedDenied' || doc.guardBanner === 'richMixedEolDenied') {
    return t(doc.guardBanner);
  }
  const reasons = describeGuardReasons(doc.richEligibility.reasons, t).join(
    t('guardReasonSeparator'),
  );
  return t(doc.guardBanner, { reasons });
}
