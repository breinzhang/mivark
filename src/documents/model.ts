import { assessRichEditEligibility } from '../features/markdown/guard';
import type {
  Eol,
  FileError,
  FileIdentity,
  FileKind,
  JsonMode,
  MarkdownMode,
  TextFileKind,
} from '../shared/types';

/** Markdown editor views and the JSON raw editor share one buffer per document. */
export interface DocRecord {
  id: string;
  kind: FileKind;
  /** null for a new untitled Markdown document. */
  file: FileIdentity | null;

  // ---- text documents ----
  /** The editable UTF-8 buffer, normalized to LF. */
  canonicalText: string;
  eol: Eol;
  hasBom: boolean;
  mixedEol: boolean;
  revision: number;
  savedRevision: number;
  /** Large text documents can open as a paged preview. */
  paged: boolean;

  // ---- markdown ----
  mode: MarkdownMode;
  richEligibility: { allowed: boolean; reasons: string[] };

  // ---- json ----
  jsonMode: JsonMode;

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
  /** The disk version could not be read. Suspend autosave until it is available. */
  externalChanged: boolean;
  guardBanner: string | null;
  assetError: string | null;
}

export const PDF_MIN_ZOOM = 0.25;
export const PDF_MAX_ZOOM = 4;

export function isTextDocument(doc: DocRecord): doc is DocRecord & { kind: TextFileKind } {
  return doc.kind === 'markdown' || doc.kind === 'json';
}

export function isDirty(doc: DocRecord): boolean {
  return doc.revision !== doc.savedRevision;
}

export function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function fileKindForPath(path: string): FileKind | null {
  const name = path.split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (['md', 'markdown', 'mdown'].includes(ext)) return 'markdown';
  if (ext === 'json') return 'json';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) return 'image';
  return null;
}

export function newUntitledMarkdown(id: string): DocRecord {
  return {
    id,
    kind: 'markdown',
    file: null,
    canonicalText: '',
    eol: 'lf',
    hasBom: false,
    mixedEol: false,
    revision: 0,
    savedRevision: 0,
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
    externalChanged: false,
    guardBanner: null,
    assetError: null,
  };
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
    case 'markdown':
      record.canonicalText = normalizeToLf(open.text ?? '');
      record.eol = open.eol ?? 'lf';
      record.hasBom = open.hasBom ?? false;
      record.mixedEol = open.mixedEol ?? false;
      if (open.kind === 'json') break;
      // First-open admission must match switch admission (N4): mixed-EOL and
      // paged documents start in source mode — editing them in WYSIWYG would
      // silently normalize line endings on save.
      {
        const guard = assessRichEditEligibility(record.canonicalText);
        record.richEligibility = { allowed: guard.allowed, reasons: guard.reasons };
        record.mode = record.mixedEol || record.paged || !guard.allowed ? 'source' : 'wysiwyg';
        if (!guard.allowed && !record.paged) {
          record.guardBanner = `富文本编辑不可用：${guard.reasons.join('；')}。已使用源码模式。`;
        }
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
