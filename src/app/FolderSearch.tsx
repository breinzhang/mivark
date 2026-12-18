import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../documents/store';
import { describeFileError } from '../shared/errors';
import { relativePath } from '../shared/fileActions';
import {
  folderSearchChannel,
  invoke,
  type FolderSearchHit,
  type FolderSearchSummary,
} from '../shared/ipc';
import { useTranslation } from '../shared/i18n/react';
import { isFileError } from '../shared/types';

export const FOLDER_SEARCH_FILTERS_KEY = 'mivark.folderSearchFilters';

interface SavedFolderSearchFilters {
  include: string;
  exclude: string;
}

interface SearchResult {
  key: string;
  hits: FolderSearchHit[];
  pending: boolean;
  preview?: FolderSearchSummary;
  error?: string;
}

interface ReplaceCursor {
  key: string;
  path: string;
  line: number;
  column: number;
  fileOrder: Map<string, number>;
}

function advanceAfterReplace(hits: FolderSearchHit[], cursor: ReplaceCursor): number {
  const rank = (path: string) => cursor.fileOrder.get(path) ?? cursor.fileOrder.size;
  hits.sort((a, b) => rank(a.path) - rank(b.path));
  return hits.findIndex((hit) =>
    hit.path === cursor.path
      ? hit.line > cursor.line || (hit.line === cursor.line && hit.column >= cursor.column)
      : rank(hit.path) > rank(cursor.path),
  );
}

function loadSavedFilters(workspace: string): SavedFolderSearchFilters {
  try {
    const raw = localStorage.getItem(FOLDER_SEARCH_FILTERS_KEY);
    if (!raw) return { include: '', exclude: '' };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { include: '', exclude: '' };
    const entry = (parsed as Record<string, unknown>)[workspace];
    if (!entry || typeof entry !== 'object') return { include: '', exclude: '' };
    const record = entry as Record<string, unknown>;
    return {
      include: typeof record.include === 'string' ? record.include : '',
      exclude: typeof record.exclude === 'string' ? record.exclude : '',
    };
  } catch {
    return { include: '', exclude: '' };
  }
}

function saveFilters(workspace: string, filters: SavedFolderSearchFilters): void {
  try {
    const raw = localStorage.getItem(FOLDER_SEARCH_FILTERS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    const store: Record<string, SavedFolderSearchFilters> =
      parsed && typeof parsed === 'object'
        ? { ...(parsed as Record<string, SavedFolderSearchFilters>) }
        : {};
    delete store[workspace];
    store[workspace] = filters;
    const keys = Object.keys(store);
    if (keys.length > 50) {
      for (const stale of keys.slice(0, keys.length - 50)) delete store[stale];
    }
    localStorage.setItem(FOLDER_SEARCH_FILTERS_KEY, JSON.stringify(store));
  } catch {
    /* filter history is best-effort */
  }
}

function ActionIcon({ path }: { path: string }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

const REGEX_ICON = 'M4 17h.01M14 5v10m-4.3-7.5 8.6 5m0-5-8.6 5';
const REPLACE_ONE_ICON = 'M5 8h9m-3-3 3 3-3 3m-1 5h9m-6-3-3 3 3 3';
const REPLACE_ALL_ICON = 'M5 8h14m-3-3 3 3-3 3M5 16h14m-3-3 3 3-3 3';

function folderInclude(workspace: string, selectedFolder: string): string {
  const path = relativePath(selectedFolder, workspace);
  if (path === '.') return './';
  if (!path) return selectedFolder;
  return `./${path.replace(/[\\,*?]/g, '\\$&')}/`;
}

export function FolderSearch({
  workspace,
  selectedFolder,
  request: focusRequest,
  source,
  focusTarget,
  close,
}: {
  workspace: string;
  selectedFolder: string;
  request: number;
  source: 'shortcut' | 'context-menu';
  focusTarget: 'query' | 'replace';
  close(): void;
}) {
  const t = useTranslation();
  const baseId = useId();
  const showHiddenFiles = useAppStore((s) => s.prefs.showHiddenFiles);
  const replaceInFolder = useAppStore((s) => s.replaceInFolder);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [useRegex, setUseRegex] = useState(false);
  const [include, setInclude] = useState(() =>
    source === 'shortcut'
      ? loadSavedFilters(workspace).include
      : folderInclude(workspace, selectedFolder),
  );
  const [exclude, setExclude] = useState(() =>
    source === 'shortcut' ? loadSavedFilters(workspace).exclude : '',
  );
  const [result, setResult] = useState<SearchResult | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [searchRevision, setSearchRevision] = useState(0);
  const [replacing, setReplacing] = useState(false);
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [replaceNotice, setReplaceNotice] = useState<string | null>(null);

  const queryField = useRef<HTMLInputElement>(null);
  const replaceField = useRef<HTMLInputElement>(null);
  const openToken = useRef(0);
  const immediateSearch = useRef(false);
  const resume = useRef<ReplaceCursor | null>(null);

  const value = query;
  const criteria = JSON.stringify([value, useRegex, include, exclude, showHiddenFiles]);
  const searchKey = `${searchRevision}:${criteria}`;
  const current = result?.key === searchKey ? result : null;
  const hits = current?.hits ?? [];
  const activeIndex = hits.length > 0 ? Math.min(selectedIndex, hits.length - 1) : -1;
  const canReplace =
    Boolean(value) &&
    !replacing &&
    Boolean(current) &&
    !current?.pending &&
    !current?.error &&
    hits.length > 0;
  const canReplaceAll = canReplace && current?.preview?.truncated === false;

  useLayoutEffect(() => {
    const target = focusTarget === 'replace' ? replaceField.current : queryField.current;
    target?.focus();
    target?.select();
  }, [focusRequest, focusTarget]);

  useEffect(() => {
    if (!value) return;
    let active = true;
    let id: string | undefined;
    const cancel = (scanId: string) =>
      void invoke('cancel_folder_search', { id: scanId }).catch(() => undefined);
    const delay = immediateSearch.current ? 0 : 150;
    immediateSearch.current = false;
    const timer = window.setTimeout(async () => {
      setResult({ key: searchKey, hits: [], pending: true });
      try {
        id = await invoke('begin_folder_search', { root: workspace });
        if (!active) {
          cancel(id);
          return;
        }
        const matches: FolderSearchHit[] = [];
        let preview: FolderSearchSummary | null = null;
        const updateResults = () => {
          // Large IPC batches can arrive after the scan summary.
          if (!preview || matches.length < preview.count) {
            setResult({ key: searchKey, hits: [...matches], pending: true });
            return;
          }
          const cursor = resume.current;
          resume.current = null;
          if (cursor?.key === searchKey) {
            setSelectedIndex(advanceAfterReplace(matches, cursor));
          }
          setResult({ key: searchKey, hits: matches, pending: false, preview });
        };
        const channel = folderSearchChannel((batch) => {
          if (!active) return;
          matches.push(...batch);
          updateResults();
        });
        preview = await invoke('scan_folder_search', {
          id,
          query: value,
          results: channel,
          showHiddenFiles,
          useRegex,
          include,
          exclude,
        });
        if (active && preview) updateResults();
      } catch (error) {
        const message = isFileError(error) ? describeFileError(error) : String(error);
        if (active) setResult((state) => state && { ...state, error: message, pending: false });
      }
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (id !== undefined) cancel(id);
    };
  }, [workspace, value, searchKey, showHiddenFiles, useRegex, include, exclude, searchRevision]);

  const updateInclude = (next: string) => {
    setInclude(next);
    setSelectedIndex(0);
    setReplaceError(null);
    setReplaceNotice(null);
    saveFilters(workspace, { include: next, exclude });
  };

  const updateExclude = (next: string) => {
    setExclude(next);
    setSelectedIndex(0);
    setReplaceError(null);
    setReplaceNotice(null);
    saveFilters(workspace, { include, exclude: next });
  };

  const runReplace = async (all: boolean) => {
    if (!canReplace || (all && !canReplaceAll)) return;
    const targetHit = all ? undefined : hits[activeIndex];
    if (!all && !targetHit) return;
    setReplacing(true);
    setReplaceError(null);
    setReplaceNotice(null);
    try {
      const summary = await replaceInFolder({
        root: workspace,
        query: value,
        replacement,
        useRegex,
        include,
        exclude,
        ...(targetHit
          ? {
              target: {
                path: targetHit.path,
                line: targetHit.line,
                column: targetHit.column,
                matched: targetHit.matched,
              },
            }
          : {
              candidatePaths: [...new Set(hits.map((hit) => hit.path))],
              preview: current?.preview,
            }),
      });
      if (summary.replacedCount > 0) {
        setReplaceNotice(
          t('folderSearchReplaced', { count: summary.replacedCount, files: summary.fileCount }),
        );
      }
      if (summary.error) {
        setReplaceError(
          summary.replacedCount > 0
            ? `${t('folderSearchReplaced', { count: summary.replacedCount, files: summary.fileCount })} · ${summary.error}`
            : summary.error,
        );
      }
      if (targetHit && summary.resumeColumn !== undefined) {
        const fileOrder = new Map<string, number>();
        for (const hit of hits) {
          if (!fileOrder.has(hit.path)) fileOrder.set(hit.path, fileOrder.size);
        }
        resume.current = {
          key: `${searchRevision + 1}:${criteria}`,
          path: targetHit.path,
          line: targetHit.line,
          column: summary.resumeColumn,
          fileOrder,
        };
      } else {
        setSelectedIndex(0);
      }
      immediateSearch.current = true;
      setSearchRevision((revision) => revision + 1);
    } catch (error) {
      const message = isFileError(error)
        ? describeFileError(error)
        : error instanceof Error
          ? error.message
          : String(error);
      setReplaceError(message);
    } finally {
      setReplacing(false);
    }
  };

  const statusText = replaceError
    ? replaceError
    : current?.error
      ? current.error
      : value
        ? !current || current.pending
          ? t('folderSearching')
          : replaceNotice
            ? `${replaceNotice} · ${
                current.preview?.truncated
                  ? t('folderSearchPartial', { count: hits.length })
                  : t('folderSearchCount', { count: hits.length })
              }`
            : current.preview?.truncated
              ? t('folderSearchPartial', { count: hits.length })
              : t('folderSearchCount', { count: hits.length })
        : replaceNotice;

  const queryId = `${baseId}-query`;
  const replaceId = `${baseId}-replace`;
  const includeId = `${baseId}-include`;
  const excludeId = `${baseId}-exclude`;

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
      <search className="folder-search-controls" aria-label={t('searchInFolder')}>
        <div className="folder-search-input-row">
          <input
            ref={queryField}
            id={queryId}
            name="query"
            type="search"
            maxLength={256}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-label={t('folderSearchQuery')}
            aria-invalid={Boolean(current?.error) || undefined}
            placeholder={t('folderSearchQuery')}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
              setReplaceError(null);
              setReplaceNotice(null);
            }}
          />
          <button
            type="button"
            className="folder-search-action"
            aria-label={t('regexp')}
            title={t('regexp')}
            aria-pressed={useRegex}
            onClick={() => {
              setUseRegex((previous) => !previous);
              setSelectedIndex(0);
              setReplaceError(null);
              setReplaceNotice(null);
            }}
          >
            <ActionIcon path={REGEX_ICON} />
          </button>
        </div>
        <div className="folder-search-input-row">
          <input
            ref={replaceField}
            id={replaceId}
            name="replacement"
            type="text"
            maxLength={256}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-label={t('replace')}
            placeholder={t('folderSearchReplacePlaceholder')}
            value={replacement}
            onChange={(event) => {
              setReplacement(event.target.value);
              setReplaceError(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              void runReplace(false);
            }}
          />
          <button
            type="button"
            className="folder-search-action"
            aria-label={t('replace')}
            title={t('replace')}
            disabled={!canReplace || activeIndex < 0}
            onClick={() => void runReplace(false)}
          >
            <ActionIcon path={REPLACE_ONE_ICON} />
          </button>
          <button
            type="button"
            className="folder-search-action"
            aria-label={t('replaceAll')}
            title={t(current?.preview?.truncated ? 'folderSearchIncomplete' : 'replaceAll')}
            disabled={!canReplaceAll}
            onClick={() => void runReplace(true)}
          >
            <ActionIcon path={REPLACE_ALL_ICON} />
          </button>
        </div>
        <input
          id={includeId}
          name="include"
          type="text"
          maxLength={512}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-label={t('folderSearchInclude')}
          placeholder={t('folderSearchIncludePlaceholder')}
          value={include}
          onChange={(event) => updateInclude(event.target.value)}
        />
        <input
          id={excludeId}
          name="exclude"
          type="text"
          maxLength={512}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-label={t('folderSearchExclude')}
          placeholder={t('folderSearchExcludePlaceholder')}
          value={exclude}
          onChange={(event) => updateExclude(event.target.value)}
        />
      </search>
      {statusText && (
        <p
          role="status"
          aria-live="polite"
          className={replaceError || current?.error ? 'folder-search-error' : undefined}
        >
          {statusText}
        </p>
      )}
      <ul className="folder-search-results">
        {hits.map((hit, index) => (
          <li key={JSON.stringify([hit.relativePath, hit.line, hit.column])}>
            <button
              type="button"
              title={hit.path}
              aria-current={index === activeIndex ? 'true' : undefined}
              data-selected={index === activeIndex || undefined}
              onClick={(event) => {
                setSelectedIndex(index);
                const token = ++openToken.current;
                const button = event.currentTarget;
                void useAppStore.getState().openPaths([hit.path], {
                  preview: true,
                  exactPath: true,
                  canOpen: () => button.isConnected && token === openToken.current,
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
