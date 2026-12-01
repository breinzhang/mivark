import { useEffect, useRef, useState } from 'react';
import { EditorState, StateEffect, type Extension } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorView, drawSelection, keymap } from '@codemirror/view';
import { foldGutter, foldCode, unfoldCode, foldAll, unfoldAll } from '@codemirror/language';
import { searchKeymap } from '@codemirror/search';
import {
  closeCodeMirrorSearch,
  codeMirrorSearch,
  openCodeMirrorSearch,
} from '../search/codeMirrorSearch';
import { registerSearchTarget } from '../search/searchRouting';
import { json } from '@codemirror/lang-json';
import { invoke } from '../../shared/ipc';
import { mivarkCodeMirror } from '../../shared/cmTheme';
import { alignTabNavigationWithGutter, selectableLineNumbers } from '../../shared/cmLineNumbers';
import { loadEditorState, registerFlush, saveEditorState } from '../../documents/editorRegistry';
import { useAppStore } from '../../documents/store';
import type { PageResult } from '../../shared/types';

const PAGE_BYTES = 2 * 1024 * 1024;
/** Cap for a paged raw preview — beyond this the user opens externally. */
const MAX_PAGED_PREVIEW_BYTES = 16 * 1024 * 1024;

const textExtensions: Extension = [
  selectableLineNumbers,
  foldGutter({ openText: '▾', closedText: '▸' }),
  codeMirrorSearch,
  keymap.of([
    { key: 'Mod-Shift-[', run: foldCode },
    { key: 'Mod-Shift-]', run: unfoldCode },
    { key: 'Ctrl-Shift-[', run: foldCode },
    { key: 'Ctrl-Shift-]', run: unfoldCode },
    { key: 'Mod-k Mod-0', run: foldAll },
    { key: 'Mod-k Mod-j', run: unfoldAll },
    { key: 'Ctrl-k Ctrl-0', run: foldAll },
    { key: 'Ctrl-k Ctrl-j', run: unfoldAll },
    ...searchKeymap,
  ]),
  drawSelection(),
  EditorView.lineWrapping,
  mivarkCodeMirror,
];

/** Edit raw text directly, including incomplete or invalid JSON. */
export default function RawViewer({ docId }: { docId: string }): React.ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const host = hostRef.current;
    const app = useAppStore.getState;
    const getDoc = () => app().docs.find((entry) => entry.id === docId);
    const doc = getDoc();
    if (!host || doc?.kind !== 'json' || doc.paged) return;

    const isCurrent = () => getDoc()?.generation === doc.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let syncedText = doc.canonicalText;
    const sync = (view: EditorView) => {
      if (!isCurrent()) return;
      const text = view.state.doc.toString();
      if (text === syncedText) return;
      syncedText = text;
      app().applyEdit(docId, text);
    };

    const extensions = [
      textExtensions,
      json(),
      history(),
      keymap.of([
        // Ctrl-K starts the folding chord, so omit CodeMirror's macOS delete-to-end binding.
        ...defaultKeymap.filter((binding) => binding.mac !== 'Ctrl-k'),
        ...historyKeymap,
      ]),
      EditorView.contentAttributes.of({ 'aria-label': 'JSON 原文' }),
      EditorView.updateListener.of(({ view, docChanged }) => {
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => sync(view), 150);
      }),
    ];
    const cached = loadEditorState(docId);
    const previous = cached?.editorState as EditorState | undefined;
    const reuse = previous?.doc.toString() === doc.canonicalText;
    const state = reuse
      ? previous.update({ effects: StateEffect.reconfigure.of(extensions) }).state
      : EditorState.create({ doc: doc.canonicalText, extensions });
    const view = new EditorView({ state, parent: host });
    const stopGutterAlignment = alignTabNavigationWithGutter(host);
    if (reuse && cached?.scrollTop) view.scrollDOM.scrollTop = cached.scrollTop;

    const offText = useAppStore.subscribe((current, previous) => {
      const next = current.docs.find((entry) => entry.id === docId);
      const prior = previous.docs.find((entry) => entry.id === docId);
      if (next?.generation !== doc.generation || next.canonicalText === prior?.canonicalText)
        return;
      if (next.canonicalText === syncedText) return;
      clearTimeout(timer);
      syncedText = next.canonicalText;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: syncedText } });
    });

    const offSearch = registerSearchTarget(host, (replace) => openCodeMirrorSearch(view, replace));
    const offFlush = registerFlush(docId, () => {
      if (!isCurrent()) return null;
      syncedText = view.state.doc.toString();
      return syncedText;
    });
    return () => {
      clearTimeout(timer);
      offFlush();
      offSearch();
      offText();
      if (isCurrent()) {
        sync(view);
        closeCodeMirrorSearch(view);
        saveEditorState(docId, { editorState: view.state, scrollTop: view.scrollDOM.scrollTop });
      }
      stopGutterAlignment?.();
      view.destroy();
    };
  }, [docId]);

  return <div className="raw-viewer" ref={hostRef} data-testid="json-raw" />;
}

/**
 * Paged raw preview for oversized files (01-PRODUCT-SPEC §6): streams pages
 * from Rust, clearly labelled as partial content. Read-only, bounded memory.
 * Used for >32 MiB JSON and >5 MiB Markdown (R11).
 */
export function PagedJsonViewer(props: {
  path: string;
  fileToken: string;
  banner?: string;
}): React.ReactElement {
  const { path, fileToken, banner } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const [eof, setEof] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [totalShown, setTotalShown] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // Pages are plain text: syntax parsing a growing multi-MiB preview adds
    // unnecessary work and can retain large parse trees.
    const view = new EditorView({
      parent: host,
      extensions: [
        textExtensions,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: '0' }),
      ],
    });
    const stopGutterAlignment = alignTabNavigationWithGutter(host);
    const unregisterSearch = registerSearchTarget(host, () => openCodeMirrorSearch(view, false));
    let alive = true;
    let busy = false;
    let done = false;
    let offset = 0;
    setTotalShown(0);
    setEof(false);
    setError(null);
    const loadMore = async () => {
      if (!alive || busy || done) return;
      busy = true;
      setLoading(true);
      try {
        const page: PageResult = await invoke('read_file_page', {
          path,
          fileToken,
          byteOffset: offset,
          maxBytes: Math.min(PAGE_BYTES, MAX_PAGED_PREVIEW_BYTES - offset),
        });
        if (!alive) return;
        if (page.nextByteOffset <= offset && !page.eof) throw new Error('分页读取未前进');
        view.dispatch({ changes: { from: view.state.doc.length, insert: page.text } });
        offset = page.nextByteOffset;
        done = page.eof || offset >= MAX_PAGED_PREVIEW_BYTES;
        setEof(done);
        setTotalShown(offset);
        if (!page.eof && done) setError('预览达到上限，完整内容请使用外部程序打开');
      } catch (e) {
        if (!alive) return;
        done = true;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        busy = false;
        if (alive) setLoading(false);
      }
    };
    loadRef.current = loadMore;
    void loadMore();
    return () => {
      alive = false;
      loadRef.current = null;
      unregisterSearch();
      stopGutterAlignment?.();
      view.destroy();
      host.innerHTML = '';
    };
  }, [path, fileToken]);

  return (
    <div className="paged-viewer" data-testid="paged-viewer">
      <div className="paged-banner">{banner ?? '文件超过 32 MiB，分页只读预览。'}</div>
      <div className="raw-viewer" ref={hostRef} />
      <div className="paged-controls">
        <span>已显示 {Math.round(totalShown / 1024)} KiB</span>
        <button
          type="button"
          onClick={() => void loadRef.current?.()}
          disabled={loading || eof || !!error}
        >
          {loading ? '加载中…' : eof ? '已到文件末尾' : '加载更多'}
        </button>
        {path ? (
          <button
            type="button"
            onClick={() => {
              void invoke('open_external_file', { path }).catch(() => undefined);
            }}
          >
            在外部程序打开
          </button>
        ) : null}
        {error ? <span className="error-text">{error}</span> : null}
      </div>
    </div>
  );
}
