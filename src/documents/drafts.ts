import { t } from '../shared/i18n/locale';
import { draftsSupported, invoke } from '../shared/ipc';
import type { DraftContent } from '../shared/types';
import { isDirty, isTextDocument, type DocRecord } from './model';

const CHECKPOINT_INTERVAL_MS = 500;
const MAX_TEXT_LENGTH = 32 * 1024 * 1024;

export interface DraftStatus {
  savedAtMs: number | null;
  error: string | null;
}

type DraftRevision = Pick<DocRecord, 'generation' | 'revision' | 'file'>;

interface PendingDraft {
  checkpoint: DraftRevision | null;
  savedAtMs: number | null;
  pending: DocRecord | null;
  timer: ReturnType<typeof setTimeout> | null;
  queue: Promise<boolean>;
  inFlight: number;
}

export function newDraftId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function eligible(doc: DocRecord): boolean {
  return isTextDocument(doc) && !doc.paged && !doc.file?.path.startsWith('virtual:');
}

function checkpointOf({ generation, revision, file }: DocRecord): DraftRevision {
  return { generation, revision, file };
}

function sameSnapshot(a: DraftRevision | null | undefined, b: DocRecord): boolean {
  return (
    !!a &&
    a.generation === b.generation &&
    a.revision === b.revision &&
    a.file?.path === b.file?.path &&
    a.file?.fileToken === b.file?.fileToken
  );
}

function draftContent(doc: DocRecord): DraftContent {
  if (!isTextDocument(doc)) throw new Error(t('draftTextOnly'));
  if (doc.canonicalText.length > MAX_TEXT_LENGTH) throw new Error(t('draftTooLarge'));
  const { file, kind, eol, hasBom, mixedEol, canonicalText } = doc;
  return { document: { file, kind, eol, hasBom, mixedEol }, text: canonicalText };
}

export function describeDraftError(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error
    ? String(error.message)
    : String(error);
}

export class DraftWriter {
  private readonly entries = new Map<string, PendingDraft>();

  constructor(private readonly report: (id: string, status: DraftStatus | null) => void) {}

  private entry(id: string): PendingDraft {
    let row = this.entries.get(id);
    if (!row) {
      row = {
        checkpoint: null,
        savedAtMs: null,
        pending: null,
        timer: null,
        queue: Promise.resolve(true),
        inFlight: 0,
      };
      this.entries.set(id, row);
    }
    return row;
  }

  track(doc: DocRecord, previous: DocRecord | undefined, enabled: boolean): void {
    if (!draftsSupported()) return;
    if (!isDirty(doc)) {
      if (previous && isDirty(previous)) void this.clear(doc.id);
      return;
    }
    if (
      !enabled ||
      !eligible(doc) ||
      (previous && isDirty(previous) && sameSnapshot(previous, doc))
    )
      return;
    const row = this.entry(doc.id);
    if (sameSnapshot(row.checkpoint, doc) && !row.pending && row.timer === null) return;
    row.pending = doc;
    // Start from the first edit since the last flush. Continuous typing
    // still checkpoints, and quick bursts send only their latest snapshot.
    this.schedule(doc.id, row);
  }

  pause(): void {
    for (const row of this.entries.values()) {
      if (row.timer !== null) clearTimeout(row.timer);
      row.timer = null;
      row.pending = null;
    }
  }

  adopt(doc: DocRecord, savedAtMs: number | null, current = true): void {
    const row = this.entry(doc.id);
    row.savedAtMs = savedAtMs;
    row.checkpoint = { ...checkpointOf(doc), revision: current ? doc.revision : 0 };
    if (savedAtMs !== null) this.report(doc.id, { savedAtMs, error: null });
  }

  retry(doc: DocRecord): void {
    if (!eligible(doc) || !isDirty(doc)) return;
    this.entry(doc.id).pending = doc;
    void this.flush(doc.id);
  }

  flush(id: string): Promise<boolean> {
    const row = this.entries.get(id);
    if (!row) return Promise.resolve(true);
    const pending = row.pending;
    return pending ? this.enqueue(id, row, pending) : row.queue;
  }

  clear(id: string, throughRevision = Infinity): Promise<boolean> {
    const row = this.entries.get(id);
    return row ? this.enqueue(id, row, null, throughRevision) : Promise.resolve(true);
  }

  forget(id: string): void {
    const row = this.entries.get(id);
    if (!row) return;
    if (row.timer !== null) clearTimeout(row.timer);
    this.entries.delete(id);
    this.report(id, null);
  }

  private schedule(id: string, row: PendingDraft): void {
    if (row.inFlight === 0 && row.pending && row.timer === null) {
      row.timer = setTimeout(() => void this.flush(id), CHECKPOINT_INTERVAL_MS);
    }
  }

  private enqueue(
    id: string,
    row: PendingDraft,
    doc: DocRecord | null,
    throughRevision = Infinity,
  ): Promise<boolean> {
    if (row.timer !== null) clearTimeout(row.timer);
    row.timer = null;
    row.pending = null;
    row.inFlight++;
    row.queue = row.queue.then(async () => {
      try {
        if (doc) {
          if (!sameSnapshot(row.checkpoint, doc)) {
            row.savedAtMs = await invoke('draft_checkpoint', { id, content: draftContent(doc) });
            row.checkpoint = checkpointOf(doc);
          }
        } else if (row.checkpoint && row.checkpoint.revision <= throughRevision) {
          await invoke('draft_clear', { id });
          row.savedAtMs = null;
          row.checkpoint = null;
        }
        if (this.entries.get(id) === row) {
          this.report(
            id,
            row.savedAtMs === null ? null : { savedAtMs: row.savedAtMs, error: null },
          );
        }
        return true;
      } catch (error) {
        if (this.entries.get(id) === row) {
          this.report(id, {
            savedAtMs: row.savedAtMs,
            error: describeDraftError(error),
          });
        }
        return false;
      } finally {
        row.inFlight--;
        if (this.entries.get(id) === row) this.schedule(id, row);
      }
    });
    return row.queue;
  }

  isCurrent(doc: DocRecord): boolean {
    return sameSnapshot(this.entries.get(doc.id)?.checkpoint, doc);
  }
}
