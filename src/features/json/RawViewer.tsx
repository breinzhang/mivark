import { useEffect, useRef, useState } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, drawSelection, keymap } from '@codemirror/view';
import { foldGutter, foldCode, unfoldCode, foldAll, unfoldAll } from '@codemirror/language';
import { search, searchKeymap, openSearchPanel } from '@codemirror/search';
import { useAppStore } from '../../documents/store';
import { json } from '@codemirror/lang-json';
import { invoke } from '../../shared/ipc';
import { mivarkCodeMirror } from '../../shared/cmTheme';
import { selectableLineNumbers } from '../../shared/cmLineNumbers';
import type { PageResult } from '../../shared/types';

const PAGE_BYTES = 2 * 1024 * 1024;
/** Cap for a paged raw preview — beyond this the user opens externally. */
const MAX_PAGED_PREVIEW_BYTES = 16 * 1024 * 1024;

function readOnlyView(doc: string, parseJson = true): EditorView {
  return new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        selectableLineNumbers,
        foldGutter({ openText: '▾', closedText: '▸' }),
        search({ top: true }),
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
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: '0' }),
        ...mivarkCodeMirror,
        parseJson ? json() : [],
      ],
    }),
  });
}

/** Raw view for files that fit in memory: exact text, never editable. */
export default function RawViewer(props: { rawText: string }): React.ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const { rawText } = props;
  const viewRef = useRef<EditorView | null>(null);
  const request = useAppStore((s) => s.searchRequest);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = readOnlyView(rawText);
    viewRef.current = view;
    host.appendChild(view.dom);
    return () => {
      view.destroy();
      host.innerHTML = '';
    };
  }, [rawText]);
  useEffect(() => {
    if (request && viewRef.current) {
      openSearchPanel(viewRef.current);
      useAppStore.setState({ searchRequest: 0 });
    }
  }, [request]);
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
  const viewRef = useRef<EditorView | null>(null);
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
    const view = readOnlyView('', false);
    viewRef.current = view;
    host.appendChild(view.dom);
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
      viewRef.current = null;
      view.destroy();
      host.innerHTML = '';
    };
  }, [path, fileToken]);

  return (
    <div className="paged-viewer" data-testid="paged-viewer">
      <div className="paged-banner">{banner ?? '分页预览(非完整内容,文件超过 32 MiB)'}</div>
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
