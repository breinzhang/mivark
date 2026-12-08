import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAppStore, type ModalState } from '../documents/store';
import { describeFileError } from '../shared/errors';
import { useTranslation } from '../shared/i18n/react';
import { invoke, type QuickOpenIndex } from '../shared/ipc';
import { isFileError, type RecentEntry } from '../shared/types';
import { Dialog } from './Dialog';

type Candidate = { name: string; displayPath: string } & (
  { tabId: string } | { path: string } | { recent: RecentEntry }
);

const DISPLAY_LIMIT = 100;
const byName = new Intl.Collator(undefined, { numeric: true });
const normalize = (value: string) => value.normalize('NFC').toLowerCase();

type ScanProblem = { kind: 'cancelled' } | { kind: 'failed'; error: unknown };

const displayError = (error: unknown) =>
  isFileError(error) ? describeFileError(error) : String(error);

function useProjectIndex(root: string | null, showHiddenFiles: boolean) {
  const [result, setResult] = useState<{
    root: string;
    showHiddenFiles: boolean;
    index?: QuickOpenIndex;
    problem?: ScanProblem;
  } | null>(null);
  useEffect(() => {
    if (!root) return;
    let disposed = false;
    let pendingId: string | undefined;
    const cancel = (id: string) => void invoke('cancel_quick_open', { id }).catch(() => undefined);
    // A begin response may arrive after the dialog closes, before any scan ran.
    const start = async () => {
      if (disposed) return;
      try {
        const id = await invoke('begin_quick_open', { root });
        if (disposed) {
          cancel(id);
          return;
        }
        pendingId = id;
        const index = await invoke('scan_quick_open', { id, showHiddenFiles });
        if (!disposed) {
          setResult(
            index
              ? { root, showHiddenFiles, index }
              : { root, showHiddenFiles, problem: { kind: 'cancelled' } },
          );
        }
      } catch (error) {
        if (!disposed) setResult({ root, showHiddenFiles, problem: { kind: 'failed', error } });
      } finally {
        pendingId = undefined;
      }
    };
    void Promise.resolve().then(start);
    return () => {
      disposed = true;
      if (pendingId !== undefined) cancel(pendingId);
    };
  }, [root, showHiddenFiles]);
  return result?.root === root && result.showHiddenFiles === showHiddenFiles ? result : null;
}

export function QuickOpen({ modal }: { modal: ModalState }): React.ReactElement {
  const root = useAppStore((s) => s.workspaceDir);
  const docs = useAppStore((s) => s.docs);
  const recents = useAppStore((s) => (s.prefs.recentFilesEnabled ? s.recentFiles : null));
  const showHiddenFiles = useAppStore((s) => s.prefs.showHiddenFiles);
  const { index, problem } = useProjectIndex(root, showHiddenFiles) ?? {};
  const t = useTranslation();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const selected = useRef<HTMLLIElement>(null);
  const id = useId();
  const listId = id + '-files';

  const candidates = useMemo(() => {
    const entries: Candidate[] = [];
    if (root) {
      for (const { path, relativePath } of index?.files ?? []) {
        entries.push({
          path,
          name: relativePath.slice(relativePath.lastIndexOf('/') + 1),
          displayPath: relativePath,
        });
      }
      entries.sort(
        (a, b) => byName.compare(a.name, b.name) || byName.compare(a.displayPath, b.displayPath),
      );
    } else {
      const seen = new Set<string>();
      for (const doc of docs) {
        const path = doc.file?.path;
        if (path && seen.has(path)) continue;
        if (path) seen.add(path);
        entries.push({
          tabId: doc.id,
          name: doc.file?.displayName ?? t(doc.kind === 'json' ? 'untitledJsonFile' : 'untitled'),
          displayPath: path ?? '',
        });
      }
      for (const entry of recents ?? []) {
        if (entry.directory || seen.has(entry.path)) continue;
        seen.add(entry.path);
        entries.push({
          recent: entry,
          name: entry.path.split(/[\\/]/).pop() ?? entry.path,
          displayPath: entry.path,
        });
      }
    }
    return entries.map((entry) => ({
      entry,
      name: normalize(entry.name),
      path: normalize(entry.displayPath),
    }));
  }, [root, index, docs, recents, t]);

  const { matches, limited } = useMemo(() => {
    const needle = normalize(query.trim());
    const pathNeedle = needle.replaceAll('\\', '/');
    const matches: Candidate[] = [];
    for (const candidate of candidates) {
      if (
        !candidate.name.includes(needle) &&
        !candidate.path.includes(needle) &&
        !candidate.path.includes(pathNeedle)
      )
        continue;
      if (matches.length === DISPLAY_LIMIT) return { matches, limited: true };
      matches.push(candidate.entry);
    }
    return { matches, limited: false };
  }, [candidates, query]);

  const activeIndex = Math.min(cursor, matches.length - 1);
  const close = () => {
    const store = useAppStore.getState();
    if (store.modal === modal) void store.resolveModal('cancel');
  };
  const choose = async (candidate: Candidate) => {
    const store = useAppStore.getState();
    const sameProject = () => useAppStore.getState().workspaceDir === root;
    if (store.modal !== modal || !sameProject()) return;
    close();
    if ('tabId' in candidate) {
      store.keepPreview(candidate.tabId);
      store.activate(candidate.tabId);
    } else if ('path' in candidate) {
      await store.openPaths([candidate.path], { canOpen: sameProject, exactPath: true });
    } else {
      try {
        await store.openRecent(candidate.recent, sameProject);
      } catch (error) {
        if (sameProject()) store.pushToast(t('openFailed', { error: displayError(error) }));
      }
    }
  };

  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  const loading = Boolean(root && !index && !problem);
  const status = [
    problem?.kind === 'failed'
      ? t('quickOpenFailed', { error: displayError(problem.error) })
      : null,
    problem?.kind === 'cancelled' ? t('quickOpenCancelled') : null,
    loading ? t('quickOpenLoading') : null,
    index?.truncated ? t('quickOpenTruncated') : null,
    index?.skipped ? t('quickOpenSkipped') : null,
    limited ? t('quickOpenDisplayLimit', { count: DISPLAY_LIMIT }) : null,
    !loading && !problem && !matches.length
      ? t(query.trim() ? 'quickOpenNoMatches' : 'quickOpenEmpty')
      : null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Dialog className="quick-open" labelledBy={id} dismiss={close}>
      <h1 id={id}>{t('quickOpen')}</h1>
      <input
        data-dialog-autofocus
        role="combobox"
        aria-label={t('quickOpenQuery')}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={matches.length > 0}
        aria-activedescendant={activeIndex >= 0 ? listId + '-' + activeIndex : undefined}
        placeholder={t(root ? 'quickOpenProjectPlaceholder' : 'quickOpenRecentPlaceholder')}
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setCursor(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !matches.length) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setCursor((activeIndex + step + matches.length) % matches.length);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            const candidate = matches[activeIndex];
            if (candidate) void choose(candidate);
          }
        }}
      />
      <ul id={listId} role="listbox" aria-label={t('menuFile')} hidden={!matches.length}>
        {matches.map((candidate, i) => (
          <li
            key={
              'tabId' in candidate
                ? candidate.tabId
                : 'path' in candidate
                  ? candidate.path
                  : candidate.recent.path
            }
            id={listId + '-' + i}
            role="option"
            aria-selected={i === activeIndex}
            ref={i === activeIndex ? selected : undefined}
            onClick={() => void choose(candidate)}
            title={candidate.displayPath}
          >
            <span>{candidate.name}</span>
            <small>{candidate.displayPath}</small>
          </li>
        ))}
      </ul>
      <footer>
        <div role="status">{status}</div>
        <button type="button" onClick={close}>
          {t('cancel')}
        </button>
      </footer>
    </Dialog>
  );
}
