/**
 * Stash of detached-but-alive WYSIWYG editors (R13).
 *
 * ProseMirror undo history lives inside the Crepe instance and cannot be
 * transplanted into a freshly built editor without fragile state surgery.
 * Instead, when the component unmounts (mode/tab switch) the whole adapter is
 * kept alive with its DOM detached and re-attached on the next mount when the
 * document text still matches — undo history, selection and scroll survive.
 *
 * The stash is dropped (adapter disposed) whenever the text moved on (edited
 * in another mode / reloaded) or the document is closed.
 */

export interface StashableRichEditor {
  /** Full text this editor can resume from without content drift. */
  matchesFullText(text: string): boolean;
  /** Detach the DOM while keeping the editor alive (called on stash). */
  detach(): void;
  reattach(el: HTMLElement): void;
  exportMarkdownBody(): string;
  dispose(): void;
}

export const MAX_STASHED_RICH_EDITORS = 2;

const stash = new Map<string, StashableRichEditor>();

export function stashRichEditor(docId: string, editor: StashableRichEditor): void {
  stash.get(docId)?.dispose(); // a newer stash always wins
  editor.detach();
  stash.delete(docId);
  stash.set(docId, editor);
  while (stash.size > MAX_STASHED_RICH_EDITORS) {
    const oldest = stash.keys().next().value;
    if (oldest !== undefined) dropStashedRichEditor(oldest);
  }
}

/**
 * Take the stashed editor for `docId` — returns null (and disposes the stash)
 * when nothing is stashed or its content no longer matches `text`.
 */
export function takeStashedRichEditor(docId: string, text: string): StashableRichEditor | null {
  const editor = stash.get(docId);
  if (!editor) return null;
  stash.delete(docId);
  if (!editor.matchesFullText(text)) {
    editor.dispose();
    return null;
  }
  return editor;
}

export function dropStashedRichEditor(docId: string): void {
  const editor = stash.get(docId);
  if (editor) {
    stash.delete(docId);
    editor.dispose();
  }
}
