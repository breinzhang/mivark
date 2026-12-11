import { localizedCodeMirror } from '../../shared/i18n/codeMirror';
import { t as currentTranslation } from '../../shared/i18n/locale';
import { isFileError } from '../../shared/types';
import { describeFileError } from '../../shared/errors';
import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Compartment, EditorState, StateEffect, type Extension } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorView, drawSelection, keymap } from '@codemirror/view';
import {
  bracketMatching,
  foldGutter,
  foldCode,
  unfoldCode,
  foldAll,
  unfoldAll,
  indentOnInput,
} from '@codemirror/language';
import { searchKeymap } from '@codemirror/search';
import {
  closeCodeMirrorSearch,
  codeMirrorSearch,
  openCodeMirrorSearch,
  restoreCodeMirrorSearch,
} from '../search/codeMirrorSearch';
import { revealTextLocation, watchTextNavigation } from '../search/folderSearchNavigation';
import { registerSearchTarget } from '../search/searchRouting';
import { json } from '@codemirror/lang-json';
import { invoke } from '../../shared/ipc';
import { mivarkCodeMirror } from '../../shared/cmTheme';
import { alignTabNavigationWithGutter, selectableLineNumbers } from '../../shared/cmLineNumbers';
import {
  captureEditorScroll,
  loadEditorState,
  registerFlush,
  saveEditorState,
} from '../../documents/editorRegistry';
import { useAppStore } from '../../documents/store';
import { textFileTypeForPath } from '../../shared/textFileTypes';
import { loadTextLanguage } from '../text/loadTextLanguage';
import type { JsonDiagnostic, JsonErrorLocation, PageResult } from '../../shared/types';
import {
  installRawDiagnostics,
  jumpToCurrentJsonError,
  jumpToJsonError,
  rawDiagnosticsExtension,
} from './rawDiagnostics';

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

const languageCompartment = new Compartment();

/** Edit plain text, syntax-highlighted source, or raw JSON. */
export default function RawViewer({
  docId,
  takeJump,
}: {
  docId: string;
  takeJump?: (text: string) => JsonErrorLocation | undefined;
}): React.ReactElement {
  const t = useTranslation();
  const language = useAppStore((s) => {
    const doc = s.docs.find((entry) => entry.id === docId);
    return doc?.kind === 'text' ? textFileTypeForPath(doc.file?.path ?? '')?.language : undefined;
  });
  const editorRef = useRef<EditorView | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const jumpRef = useRef<(() => void) | null>(null);
  const openingJump = useRef<JsonErrorLocation | undefined>(undefined);
  const [diagnostic, setDiagnostic] = useState<JsonDiagnostic | null>(null);
  const statusId = useId();
  const captureScroll = useRef<(() => StateEffect<unknown> | undefined) | null>(null);
  const scrollSnapshot = useRef<StateEffect<unknown> | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      scrollSnapshot.current = captureScroll.current?.();
    },
    [docId],
  );

  useEffect(() => {
    const host = hostRef.current;
    const app = useAppStore.getState;
    const getDoc = () => app().docs.find((entry) => entry.id === docId);
    const doc = getDoc();
    if (!host || !doc || (doc.kind !== 'json' && doc.kind !== 'text') || doc.paged) return;
    const isJson = doc.kind === 'json';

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
      isJson
        ? [json(), rawDiagnosticsExtension(statusId)]
        : [languageCompartment.of([]), bracketMatching(), indentOnInput()],
      history(),
      keymap.of([
        // Ctrl-K starts the folding chord, so omit CodeMirror's macOS delete-to-end binding.
        ...defaultKeymap.filter((binding) => binding.mac !== 'Ctrl-k'),
        ...historyKeymap,
      ]),
      localizedCodeMirror(isJson ? 'jsonRaw' : 'textEditor'),
      EditorView.updateListener.of(({ view, docChanged }) => {
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => sync(view), 150);
        diagnostics?.schedule();
      }),
    ];
    const cached = loadEditorState(docId);
    const previous = cached?.editorState as EditorState | undefined;
    const reuse = previous?.doc.toString() === doc.canonicalText;
    const state = reuse
      ? previous.update({ effects: StateEffect.reconfigure.of(extensions) }).state
      : EditorState.create({ doc: doc.canonicalText, extensions });
    // Preserve the requested caret across React's development-only effect remount.
    openingJump.current ??= takeJump?.(doc.canonicalText);
    const initialScroll = reuse && !openingJump.current ? cached?.scrollSnapshot : undefined;
    const view = new EditorView({
      state: restoreCodeMirrorSearch(state),
      parent: host,
      scrollTo: initialScroll,
    });
    editorRef.current = view;
    const stopNavigation = watchTextNavigation(docId, doc.generation, (location) =>
      revealTextLocation(view, location),
    );
    captureScroll.current = captureEditorScroll(view, initialScroll);
    const stopGutterAlignment = alignTabNavigationWithGutter(host);
    const diagnostics = isJson ? installRawDiagnostics(view, setDiagnostic) : undefined;
    if (openingJump.current) jumpToJsonError(view, openingJump.current);
    if (isJson) jumpRef.current = () => jumpToCurrentJsonError(view);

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

    const offSearch = registerSearchTarget(
      host,
      (replace) => openCodeMirrorSearch(view, replace),
      () => closeCodeMirrorSearch(view),
    );
    const offFlush = registerFlush(docId, () => {
      if (!isCurrent()) return null;
      syncedText = view.state.doc.toString();
      return syncedText;
    });
    return () => {
      clearTimeout(timer);
      stopNavigation();
      diagnostics?.dispose();
      jumpRef.current = null;
      offFlush();
      offSearch();
      offText();
      if (isCurrent()) {
        sync(view);
        if (isJson && getDoc()?.jsonMode !== 'raw') closeCodeMirrorSearch(view);
        saveEditorState(docId, { editorState: view.state, scrollSnapshot: scrollSnapshot.current });
      }
      captureScroll.current = null;
      editorRef.current = null;
      scrollSnapshot.current = undefined;
      stopGutterAlignment?.();
      view.destroy();
    };
  }, [docId, statusId, takeJump]);

  useEffect(() => {
    const view = editorRef.current;
    if (!view || languageCompartment.get(view.state) === undefined) return;
    // A rename or Save As can change syntax while the same editor remains mounted.
    view.dispatch({ effects: languageCompartment.reconfigure([]) });
    if (!language) return;
    let cancelled = false;
    void loadTextLanguage(language)
      .then((support) => {
        if (support && !cancelled) {
          view.dispatch({ effects: languageCompartment.reconfigure(support) });
        }
      })
      .catch(() => {
        // Keep the buffer editable if a language chunk is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [docId, language, takeJump]);

  if (!takeJump) return <div className="raw-viewer" data-testid="text-editor" ref={hostRef} />;

  const location = diagnostic?.location;
  const position =
    location && t('jsonErrorLocation', { line: location.line, column: location.column });
  return (
    <div className="json-view" data-testid="json-raw">
      <div className="raw-viewer" ref={hostRef} />
      <div className="json-raw-status" data-invalid={!!diagnostic}>
        <span id={statusId} role="status" data-testid="json-raw-diagnostic">
          {diagnostic ? [t('jsonSyntaxError'), position].filter(Boolean).join(' · ') : ''}
        </span>
        {location ? (
          <button type="button" onClick={() => jumpRef.current?.()}>
            {t('locateJsonError')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Paged raw preview for oversized files (01-PRODUCT-SPEC §6): streams pages
 * from Rust, clearly labelled as partial content. Read-only, bounded memory.
 * Used for oversized Markdown, JSON and other text files.
 */
export function PagedTextViewer(props: {
  path: string;
  fileToken: string;
  banner?: string;
}): React.ReactElement {
  const t = useTranslation();
  const { path, fileToken, banner } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const [eof, setEof] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [previewLimit, setPreviewLimit] = useState(false);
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
        localizedCodeMirror(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: '0' }),
      ],
    });
    const stopGutterAlignment = alignTabNavigationWithGutter(host);
    const unregisterSearch = registerSearchTarget(
      host,
      () => openCodeMirrorSearch(view, false),
      () => closeCodeMirrorSearch(view),
    );
    let alive = true;
    let busy = false;
    let done = false;
    let offset = 0;
    setTotalShown(0);
    setEof(false);
    setError(null);
    setPreviewLimit(false);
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
        if (page.nextByteOffset <= offset && !page.eof)
          throw new Error(currentTranslation('pagingStalled'));
        view.dispatch({ changes: { from: view.state.doc.length, insert: page.text } });
        offset = page.nextByteOffset;
        done = page.eof || offset >= MAX_PAGED_PREVIEW_BYTES;
        setEof(done);
        setTotalShown(offset);
        if (!page.eof && done) setPreviewLimit(true);
      } catch (e) {
        if (!alive) return;
        done = true;
        setError(e);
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
      <div className="paged-banner">{banner ?? t('pagedJson')}</div>
      <div className="raw-viewer" ref={hostRef} />
      <div className="paged-controls">
        <span>{t('shownKiB', { size: Math.round(totalShown / 1024) })}</span>
        <button
          type="button"
          onClick={() => void loadRef.current?.()}
          disabled={loading || eof || !!error}
        >
          {loading ? t('loading') : eof ? t('endOfFile') : t('loadMore')}
        </button>
        {path ? (
          <button
            type="button"
            onClick={() => {
              void invoke('open_external_file', { path }).catch(() => undefined);
            }}
          >
            {t('openExternal')}
          </button>
        ) : null}
        {previewLimit ? <span className="error-text">{t('previewLimit')}</span> : null}
        {error ? (
          <span className="error-text">
            {isFileError(error)
              ? describeFileError(error)
              : error instanceof Error
                ? error.message
                : String(error)}
          </span>
        ) : null}
      </div>
    </div>
  );
}
