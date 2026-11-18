// Editor flush registry: heavyweight editors (CodeMirror / Milkdown) keep
// their own in-memory state and push edits to the store debounced; before any
// save / mode switch / close the store pulls the final text through here so
// the last input is never lost (02-ARCHITECTURE.md §9).

type FlushFn = () => string | null;

const flushers = new Map<string, FlushFn>();

export function registerFlush(docId: string, flush: FlushFn): () => void {
  flushers.set(docId, flush);
  return () => {
    if (flushers.get(docId) === flush) flushers.delete(docId);
  };
}

/** Pull the latest text from a mounted editor, or null when none mounted. */
export function flushDoc(docId: string): string | null {
  const flush = flushers.get(docId);
  return flush ? flush() : null;
}

export function isEditorMounted(docId: string): boolean {
  return flushers.has(docId);
}

// ---------- editor state cache (R13) ----------
// Undo history / selection / scroll survive mode and tab switches for the
// source editor: the CodeMirror EditorState is immutable and view-independent,
// so it is cached per document here and reconfigured (not recreated) on the
// next mount while the document text is unchanged.

export interface CachedEditorState {
  /** CodeMirror EditorState (typed as unknown to avoid a circular import). */
  editorState: unknown;
  anchor?: number;
  scrollTop?: number;
}

const editorStates = new Map<string, CachedEditorState>();

export function saveEditorState(docId: string, entry: CachedEditorState): void {
  editorStates.set(docId, entry);
}

export function loadEditorState(docId: string): CachedEditorState | null {
  return editorStates.get(docId) ?? null;
}

export function dropEditorState(docId: string): void {
  editorStates.delete(docId);
}
