import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../documents/store';
import { describeFileError } from '../shared/errors';
import { folderSearchChannel, invoke, type FolderSearchHit } from '../shared/ipc';
import { useTranslation } from '../shared/i18n/react';
import { isFileError } from '../shared/types';

interface SearchResult {
  query: string;
  hits: FolderSearchHit[];
  pending: boolean;
  truncated?: boolean;
  error?: string;
}

export function FolderSearch({ root, close }: { root: string; close(): void }) {
  const t = useTranslation();
  const showHiddenFiles = useAppStore((s) => s.prefs.showHiddenFiles);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const value = query.trim();
  const current = result?.query === value ? result : null;

  useLayoutEffect(() => {
    field.current?.focus();
  }, []);

  useEffect(() => {
    if (!value) return;
    let current = true;
    let id: string | undefined;
    const cancel = (id: string) =>
      void invoke('cancel_folder_search', { id }).catch(() => undefined);
    const timer = window.setTimeout(async () => {
      setResult({ query: value, hits: [], pending: true });
      try {
        id = await invoke('begin_folder_search', { root });
        if (!current) {
          cancel(id);
          return;
        }
        const channel = folderSearchChannel((hits) => {
          if (current) setResult((state) => state && { ...state, hits: [...state.hits, ...hits] });
        });
        const summary = await invoke('scan_folder_search', {
          id,
          query: value,
          results: channel,
          showHiddenFiles,
        });
        if (current)
          setResult(
            (state) => state && { ...state, pending: false, truncated: summary?.truncated },
          );
      } catch (error) {
        const message = isFileError(error) ? describeFileError(error) : String(error);
        if (current) setResult((state) => state && { ...state, error: message, pending: false });
      }
    }, 150);
    return () => {
      current = false;
      window.clearTimeout(timer);
      if (id !== undefined) cancel(id);
    };
  }, [root, value, showHiddenFiles]);

  return (
    <aside
      className="folder-search"
      aria-label={t('searchInFolder')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <header>
        <strong>{t('searchInFolder')}</strong>
        <button className="icon-button" type="button" aria-label={t('close')} onClick={close}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4 4 8 8m0-8-8 8" fill="none" stroke="currentColor" strokeLinecap="round" />
          </svg>
        </button>
      </header>
      <div className="folder-search-root" title={root}>
        {root}
      </div>
      <input
        ref={field}
        type="search"
        maxLength={256}
        aria-label={t('folderSearchQuery')}
        placeholder={t('folderSearchQuery')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {value && (
        <p role="status">
          {current?.error ??
            (!current || current.pending
              ? t('folderSearching')
              : current.truncated
                ? t('folderSearchPartial', { count: current.hits.length })
                : t('folderSearchCount', { count: current.hits.length }))}
        </p>
      )}
      <ul className="folder-search-results">
        {current?.hits.map((hit) => (
          <li key={JSON.stringify([hit.relativePath, hit.line, hit.column])}>
            <button
              type="button"
              title={hit.path}
              onClick={(event) => {
                const token = ++request.current;
                const button = event.currentTarget;
                void useAppStore.getState().openPaths([hit.path], {
                  preview: true,
                  exactPath: true,
                  canOpen: () => button.isConnected && token === request.current,
                  textLocation: { line: hit.line, column: hit.column, matched: hit.matched },
                });
              }}
            >
              <span className="folder-hit-path" dir="auto">
                {hit.relativePath}:{hit.line}
              </span>
              <span className="folder-hit-preview" dir="auto">
                {hit.before}
                <mark>{hit.matched}</mark>
                {hit.after}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}
