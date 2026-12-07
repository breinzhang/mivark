import type { StateEffect } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { SearchQuery } from '@codemirror/search';

// Editor flush registry: heavyweight editors (CodeMirror / Milkdown) keep
// their own in-memory state and push edits to the store debounced; before any
// save / mode switch / close the store pulls the final text through here so
// the last input is never lost (02-ARCHITECTURE.md §9).

type FlushIntent = 'flush' | 'snapshot';
type FlushFn = (intent: FlushIntent) => string | null;

const flushers = new Map<string, FlushFn>();

export function registerFlush(docId: string, flush: FlushFn): () => void {
  flushers.set(docId, flush);
  return () => {
    if (flushers.get(docId) === flush) flushers.delete(docId);
  };
}

/** Snapshot reads leave the editor's normal synchronization pending. */
export function flushDoc(docId: string, intent: FlushIntent = 'flush'): string | null {
  return flushers.get(docId)?.(intent) ?? null;
}

export function isEditorMounted(docId: string): boolean {
  return flushers.has(docId);
}

type InsertImage = (reference: string, alt: string) => boolean;

const imageInserters = new Map<string, InsertImage>();

export function registerImageInserter(docId: string, insert: InsertImage): () => void {
  imageInserters.set(docId, insert);
  return () => {
    if (imageInserters.get(docId) === insert) imageInserters.delete(docId);
  };
}

export function getImageInserter(docId: string): InsertImage | undefined {
  return imageInserters.get(docId);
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
  scrollSnapshot?: StateEffect<unknown>;
}

const editorStates = new Map<string, CachedEditorState>();
export type ScrollPane = 'read' | 'split' | 'wysiwyg' | 'pdf' | 'json-visual';
interface ScrollPosition {
  top: number;
  left: number;
}

const scrollPositions = new Map<string, Partial<Record<ScrollPane, ScrollPosition>>>();

export interface VisualJsonViewState {
  expanded: Set<string>;
  pages: Map<string, number>;
}
export const visualJsonViewStates = new Map<string, VisualJsonViewState>();

export interface CachedSearchState {
  query: SearchQuery;
  index: number;
  replaceOpen?: boolean;
}

const searchStates = new Map<string, Map<string, CachedSearchState>>();

export function documentSearchCache(docId: string, pane: string) {
  return {
    load: () => searchStates.get(docId)?.get(pane),
    save(state: CachedSearchState) {
      const panes = searchStates.get(docId) ?? new Map<string, CachedSearchState>();
      panes.set(pane, state);
      searchStates.set(docId, panes);
    },
    clear: () => searchStates.get(docId)?.delete(pane),
  };
}

export interface SelectionPoint {
  root: string;
  path: number[];
  offset: number;
}
export interface CachedTextSelection {
  scope: string;
  anchor: SelectionPoint;
  focus: SelectionPoint;
  text: string;
}
const textSelections = new Map<string, CachedTextSelection>();

type DismissSelection = (target: Node | null, force: boolean) => void;
const editorSelections = new WeakMap<HTMLElement, DismissSelection>();

export function registerEditorSelection(host: HTMLElement, dismiss: DismissSelection) {
  editorSelections.set(host, dismiss);
  return () => editorSelections.delete(host);
}

export function dismissEditorSelection(
  host: HTMLElement,
  target: EventTarget | null,
  force = false,
) {
  const node = target instanceof Node ? target : null;
  for (const editor of host.querySelectorAll<HTMLElement>('.cm-editor')) {
    editorSelections.get(editor)?.(node, force);
  }
}

export function documentSelectionCache(docId: string, scope: string) {
  return {
    load() {
      const saved = textSelections.get(docId);
      return saved?.scope === scope ? saved : undefined;
    },
    save: (state: Omit<CachedTextSelection, 'scope'>) =>
      textSelections.set(docId, { ...state, scope }),
    clear: () => textSelections.delete(docId),
  };
}

export function saveEditorState(docId: string, entry: CachedEditorState): void {
  editorStates.set(docId, entry);
}

export function loadEditorState(docId: string): CachedEditorState | null {
  return editorStates.get(docId) ?? null;
}

export function captureEditorScroll(
  view: EditorView,
  initialScroll?: StateEffect<unknown>,
): () => StateEffect<unknown> | undefined {
  let measured = false;
  view.requestMeasure({
    read: () => undefined,
    write: () => {
      measured = true;
    },
  });
  // An immediate remount can happen before CodeMirror applies its initial scroll target.
  return () => (measured ? view.scrollSnapshot() : initialScroll);
}

export function saveScrollPosition(
  docId: string,
  pane: ScrollPane,
  position: ScrollPosition,
): void {
  const positions = scrollPositions.get(docId) ?? {};
  positions[pane] = position;
  scrollPositions.set(docId, positions);
}

export function loadScrollPosition(docId: string, pane: ScrollPane): ScrollPosition | undefined {
  return scrollPositions.get(docId)?.[pane];
}

export function dropDocumentViewState(docId: string): void {
  editorStates.delete(docId);
  scrollPositions.delete(docId);
  searchStates.delete(docId);
  textSelections.delete(docId);
  visualJsonViewStates.delete(docId);
}
