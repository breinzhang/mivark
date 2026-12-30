import { useEffect, useLayoutEffect, useRef } from 'react';
import type { MarkdownHeadingTarget } from './headings';
import type { EditorState } from '@codemirror/state';
import {
  createSourceMarkdownAdapter,
  type SourceMarkdownAdapterLike,
  type SourceViewState,
} from './sourceAdapter';
import {
  loadEditorState,
  registerFlush,
  registerImageInserter,
  saveEditorState,
} from '../../documents/editorRegistry';
import { useAppStore } from '../../documents/store';
import { alignTabNavigationWithGutter } from '../../shared/cmLineNumbers';
import { watchTextNavigation } from '../search/folderSearchNavigation';
import { registerSearchTarget, staysInSearchScope } from '../search/searchRouting';

/**
 * Source mode: CodeMirror 6. Uncontrolled — mounts once per (docId, mode)
 * entry, pushes edits to the store debounced, and registers a synchronous
 * flush so saves never lose the last keystroke. Undo history, selection and
 * scroll survive mode/tab switches via the editor-state cache (R13).
 */
export default function SourceEditor(props: {
  sourceMode: boolean;
  docId: string;
  text: string;
  headingTarget(target: MarkdownHeadingTarget | null): void;
}): React.ReactElement {
  const { docId, text, headingTarget, sourceMode } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<SourceMarkdownAdapterLike | null>(null);
  const viewState = useRef<SourceViewState | undefined>(undefined);
  const vimMode = useAppStore((s) => s.prefs.vimMode);
  const applyEdit = useAppStore((s) => s.applyEdit);

  useLayoutEffect(
    () => () => {
      // The scroller still has layout here. The passive cleanup runs after detach.
      viewState.current = adapterRef.current?.getViewState();
    },
    [docId],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const scope = host.closest<HTMLElement>('[data-search-scope]')?.dataset.searchScope;
    const adapter = createSourceMarkdownAdapter(sourceMode);
    const unregisterSearch = registerSearchTarget(
      host,
      (replace) => adapter.openSearch(replace),
      () => adapter.closeSearch(),
    );
    const cached = loadEditorState(docId);
    adapter.mount(host, text, cached ?? undefined, cached?.editorState as EditorState | undefined);
    adapterRef.current = adapter;
    headingTarget(adapter);
    const stopGutterAlignment = alignTabNavigationWithGutter(host);

    // Track what has already been pushed to the store: on unmount only
    // genuinely unsynced input is applied, and only while this editor is
    // still current — a reloaded/replaced document (generation bump) must
    // never be clobbered by a stale editor (T-002/T-008, R07).
    const mountedGeneration =
      useAppStore.getState().docs.find((d) => d.id === docId)?.generation ?? 0;
    const stopNavigation = watchTextNavigation(docId, mountedGeneration, (location) =>
      adapter.revealLocation(location),
    );
    const isStale = () => {
      const cur = useAppStore.getState().docs.find((d) => d.id === docId);
      return !cur || cur.generation !== mountedGeneration;
    };
    let lastPushed = text;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const push = (doc: string) => {
      if (isStale()) return;
      lastPushed = doc;
      applyEdit(docId, doc);
    };
    // A stale editor (document reloaded underneath) flushes to null: the
    // store's canonical text is already the fresh disk version (R07).
    const unregisterFlush = registerFlush(docId, () => (isStale() ? null : adapter.flush()));
    const unregisterImage = registerImageInserter(docId, (reference, alt) => {
      if (isStale() || !adapter.insertImage(reference, alt)) return false;
      if (timer) clearTimeout(timer);
      timer = null;
      push(adapter.flush());
      return true;
    });
    const off = adapter.onTransaction((doc) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        push(doc);
      }, 150);
    });

    return () => {
      stopNavigation();
      headingTarget(null);
      if (timer) clearTimeout(timer);
      const final = adapter.flush();
      if (final !== null && final !== lastPushed && !isStale()) {
        push(final);
      }
      // Keep undo history / view state for the next mount of this document.
      if (!scope || !staysInSearchScope(docId, mountedGeneration, scope)) adapter.closeSearch();
      const st = adapter.exportState();
      if (st && !isStale()) saveEditorState(docId, { editorState: st, ...viewState.current });
      adapterRef.current = null;
      viewState.current = undefined;
      off();
      unregisterFlush();
      unregisterImage();
      stopGutterAlignment?.();
      adapter.dispose();
      unregisterSearch();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount exactly once per key
  }, [docId, headingTarget, sourceMode]);

  useEffect(() => {
    adapterRef.current?.setVim(vimMode, () => void useAppStore.getState().save(docId));
  }, [docId, headingTarget, sourceMode, vimMode]);

  return <div className="source-editor-wrap" data-search-pane="source" ref={hostRef} />;
}
