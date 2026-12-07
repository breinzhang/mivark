import { getLocale, t as currentTranslation } from '../../shared/i18n/locale';
import { useLocale, useTranslation } from '../../shared/i18n/react';
import type { Locale, Translator } from '../../shared/i18n/messages';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChangeSet } from '@codemirror/state';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  JSON_VISUAL_LIMITS,
  type JsonEntry,
  type JsonErrorLocation,
  type JsonPage,
  type JsonValueType,
} from '../../shared/types';
import { installIndexedSearch, searchText } from '../search/indexedSearch';
import { staysInSearchScope } from '../search/searchRouting';
import { visualJsonViewStates } from '../../documents/editorRegistry';
import { useDocumentScroll } from '../../documents/useDocumentScroll';
import { createJsonClient, type JsonClient } from './jsonClient';
import { AddJsonField, DEFAULT_TOKENS, JsonFormRow, TYPE_LABELS } from './JsonFormRow';

const PAGE_SIZE = 50;
type Branch = { result: JsonPage; offset: number } | { error: string; offset: number };
type Snapshot = {
  text: string;
  locale: Locale;
  branches: Map<string, Branch>;
  error?: { text: string; location?: JsonErrorLocation };
};
type TextRange = { from: number; to: number };

async function readPage(client: JsonClient, parent: string, offset: number): Promise<Branch> {
  try {
    return { result: await client.children(parent, offset, PAGE_SIZE), offset };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), offset };
  }
}
type Row =
  | {
      kind: 'value';
      id: string;
      parent: string;
      depth: number;
      label: string;
      pointer: string;
      entry: JsonEntry;
    }
  | { kind: 'page'; id: string; depth: number; parent: string; total: number; offset: number }
  | { kind: 'loading' | 'error'; id: string; depth: number; message: string };

function countLabel(type: JsonValueType, count: number, locale: Locale, t: Translator): string {
  const label = t(TYPE_LABELS[type]);
  if (type !== 'array' && type !== 'object') return label;
  const size = t(type === 'array' ? 'jsonItems' : 'jsonFields', {
    count: count.toLocaleString(locale),
  });
  return `${label} · ${size}`;
}

function childPointer(parent: string, key: string): string {
  return `${parent}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

/** Paths use member ordinals, including object fields with duplicate names. */
function branchAfterRemoval(path: string, removed: string): string | null {
  const parentEnd = removed.lastIndexOf('/') + 1;
  const prefix = removed.slice(0, parentEnd);
  if (!path.startsWith(prefix)) return path;

  const nextSlash = path.indexOf('/', parentEnd);
  const member = Number(path.slice(parentEnd, nextSlash === -1 ? undefined : nextSlash));
  const deletedMember = Number(removed.slice(parentEnd));
  if (member < deletedMember) return path;
  if (member === deletedMember) return null;
  return prefix + (member - 1) + (nextSlash === -1 ? '' : path.slice(nextSlash));
}

function visibleRows(branches: Map<string, Branch>, expanded: Set<string>, t: Translator): Row[] {
  const rows: Row[] = [];

  const visit = (parent: string, depth: number, pointer = '') => {
    const branch = branches.get(parent);
    if (!branch || 'error' in branch) {
      rows.push({
        kind: branch ? 'error' : 'loading',
        id: `status:${parent}`,
        depth,
        message: branch?.error ?? t('jsonLoading'),
      });
      return;
    }

    const { result, offset } = branch;
    if (result.total > PAGE_SIZE) {
      rows.push({
        kind: 'page',
        id: `page:${parent}`,
        depth,
        parent,
        total: result.total,
        offset,
      });
    }
    for (const [index, entry] of result.nodes.entries()) {
      const { key } = entry;
      const id =
        parent === '' && result.kind !== 'array' && result.kind !== 'object'
          ? ''
          : `${parent}/${offset + index}`;
      const label =
        result.kind === 'array'
          ? `[${key}]`
          : key.length > JSON_VISUAL_LIMITS.previewLength
            ? `${key.slice(0, JSON_VISUAL_LIMITS.previewLength)}…`
            : key || (id ? '""' : t('jsonValue'));
      const fieldPointer = id ? childPointer(pointer, key) : '';
      rows.push({ kind: 'value', id, parent, depth, label, entry, pointer: fieldPointer });
      if (entry.hasChildren && expanded.has(id)) visit(id, depth + 1, fieldPointer);
    }
  };

  if (branches.has('')) visit('', 0);
  return rows;
}

export default function VisualViewer({
  docId,
  generation,
  rawText,
  onEdit,
  onChange,
}: {
  docId: string;
  generation: number;
  rawText: string;
  onEdit: (location?: JsonErrorLocation) => void;
  onChange: (text: string, previous: string) => boolean;
}): React.ReactElement {
  const t = useTranslation();
  const locale = useLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<{ client: JsonClient; text: string; ready: boolean } | null>(null);
  const [savedView] = useState(() => visualJsonViewStates.get(docId));
  const pages = useRef(savedView?.pages ?? new Map<string, number>([['', 0]]));
  const searchRef = useRef<ReturnType<typeof installIndexedSearch> | null>(null);
  const indexedRows = useRef<Row[]>([]);
  const editBuffer = useRef<{ base: string; text: string; changes: ChangeSet } | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [structuralEdit, setStructuralEdit] = useState<string>();
  const pendingRemoval = useRef<{ text: string; path: string } | null>(null);
  const [removedCount, setRemovedCount] = useState(0);
  const [addedField, setAddedField] = useState<{ id: string; text: string }>();
  const [expanded, setExpanded] = useState(() => savedView?.expanded ?? new Set<string>());
  const [copied, setCopied] = useState<string | null>(null);
  const [matches, setMatches] = useState(new Set<string>());
  const [activeMatch, setActiveMatch] = useState<string>();
  useDocumentScroll(docId, 'json-visual', scrollRef, !!snapshot, undefined);

  useLayoutEffect(() => {
    if (staysInSearchScope(docId, generation, 'visual')) {
      visualJsonViewStates.set(docId, { expanded, pages: pages.current });
    }
    return () => {
      if (!staysInSearchScope(docId, generation, 'visual')) visualJsonViewStates.delete(docId);
    };
  }, [docId, generation, expanded]);

  const loadPage = useCallback(async (parent: string, offset: number) => {
    pages.current.set(parent, offset);
    const session = clientRef.current;
    if (!session?.ready) return;
    const branch = await readPage(session.client, parent, offset);
    if (clientRef.current !== session || pages.current.get(parent) !== offset) return;
    setSnapshot((previous) =>
      previous?.text === session.text
        ? { ...previous, branches: new Map(previous.branches).set(parent, branch) }
        : previous,
    );
  }, []);

  useEffect(() => {
    let session: typeof clientRef.current = null;
    // Keep mounted rows and their input focus while the worker indexes new ranges.
    const timer = setTimeout(
      () => {
        let client: JsonClient;
        try {
          client = createJsonClient();
        } catch (error) {
          setSnapshot({
            text: rawText,
            locale,
            branches: new Map(),
            error: { text: String(error) },
          });
          return;
        }
        const request = { client, text: rawText, ready: false };
        session = request;
        clientRef.current = request;
        void client
          .parse(rawText)
          .then(async (response) => {
            if (clientRef.current !== request) return;
            if (!response.ok) {
              setSnapshot({
                text: rawText,
                locale,
                branches: new Map(),
                error: {
                  text: response.diagnostic.error,
                  location: response.diagnostic.location,
                },
              });
              return;
            }
            const offsets = new Map(pages.current);
            const entries = await Promise.all(
              Array.from(
                offsets,
                async ([parent, offset]) =>
                  [parent, await readPage(client, parent, offset)] as const,
              ),
            );
            if (clientRef.current !== request) return;
            request.ready = true;
            const removal = pendingRemoval.current;
            if (removal?.text === rawText) {
              // Apply the shifted paths together with the worker's new rows.
              setExpanded((previous) => {
                const next = new Set<string>();
                for (const path of previous) {
                  const shifted = branchAfterRemoval(path, removal.path);
                  if (shifted !== null) next.add(shifted);
                }
                return next;
              });
              setCopied((path) => (path === null ? null : branchAfterRemoval(path, removal.path)));
              setRemovedCount((count) => count + 1);
              pendingRemoval.current = null;
            }
            setSnapshot({ text: rawText, locale, branches: new Map(entries) });
            for (const [parent, offset] of pages.current) {
              if (offsets.get(parent) !== offset) void loadPage(parent, offset);
            }
          })
          .catch((error: Error) => {
            if (clientRef.current === request) {
              setSnapshot({
                text: rawText,
                locale,
                branches: new Map(),
                error: { text: error.message },
              });
            }
          });
      },
      editBuffer.current ? 80 : 0,
    );
    return () => {
      clearTimeout(timer);
      if (clientRef.current === session) clientRef.current = null;
      session?.client.dispose();
    };
  }, [loadPage, rawText, locale]);

  const rows = useMemo(
    () => (snapshot ? visibleRows(snapshot.branches, expanded, t) : []),
    [snapshot, expanded, t],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 42,
    getItemKey: (index) => rows[index]!.id,
    overscan: 10,
  });

  useLayoutEffect(() => {
    indexedRows.current = rows;
    searchRef.current?.refresh();
  }, [rows]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const search = installIndexedSearch<string>(host, {
      focus: () => scrollRef.current?.focus({ preventScroll: true }),
      *matches(query) {
        for (const row of indexedRows.current) {
          if (row.kind !== 'value') continue;
          const { entry } = row;
          const value = entry.hasChildren
            ? countLabel(entry.type, entry.childCount, getLocale(), currentTranslation)
            : entry.preview;
          if (!query.getCursor(searchText(`${row.label}\n${value}`)).next().done) yield row.id;
        }
      },
      highlight(found, active) {
        setMatches(new Set(found));
        setActiveMatch(active);
      },
      reveal(id) {
        const index = indexedRows.current.findIndex((row) => row.id === id);
        if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
      },
    });
    searchRef.current = search;
    return () => {
      searchRef.current = null;
      search.destroy();
    };
  }, [virtualizer]);

  useLayoutEffect(() => {
    if (!addedField || snapshot?.text !== addedField.text) return;
    const index = rows.findIndex((row) => row.id === addedField.id);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
  }, [addedField, rows, snapshot, virtualizer]);

  const locked = structuralEdit === rawText && snapshot?.text !== rawText;
  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (next.delete(id)) {
      setExpanded(next);
      return;
    }
    next.add(id);
    setExpanded(next);
    const branch = snapshot?.branches.get(id);
    if (!branch || 'error' in branch) void loadPage(id, pages.current.get(id) ?? 0);
  };

  const replace = ({ from, to }: TextRange, insert: string, structural = false) => {
    if (!snapshot || locked) return null;
    const base = snapshot.text;
    let buffer = editBuffer.current;
    if (!buffer || buffer.base !== base) {
      buffer = { base, text: base, changes: ChangeSet.empty(base.length) };
    }
    const start = buffer.changes.mapPos(from, 1);
    const end = from === to ? start : buffer.changes.mapPos(to, -1);
    if (buffer.text.slice(start, end) === insert) return null;
    const next = buffer.text.slice(0, start) + insert + buffer.text.slice(end);
    if (!onChange(next, buffer.text)) return null;
    editBuffer.current = {
      base,
      text: next,
      changes: buffer.changes.compose(
        ChangeSet.of({ from: start, to: end, insert }, buffer.text.length),
      ),
    };
    if (structural) setStructuralEdit(next);
    return next;
  };

  const resetChildren = (branch: string, includeBranch = false) => {
    const affected = (id: string) =>
      id.startsWith(branch + '/') || (includeBranch && id === branch);
    for (const id of pages.current.keys()) {
      if (affected(id)) pages.current.delete(id);
    }
    setExpanded((previous) => new Set([...previous].filter((id) => !affected(id))));
  };

  const removeField = (row: Extract<Row, { kind: 'value' }>) => {
    if (!row.entry.remove) return;
    const next = replace(row.entry.remove, '', true);
    if (!next) return;
    pendingRemoval.current = { text: next, path: row.id };
    const shiftedPages = new Map<string, number>();
    for (const [path, offset] of pages.current) {
      const shifted = branchAfterRemoval(path, row.id);
      if (shifted !== null) shiftedPages.set(shifted, offset);
    }
    const parent = snapshot?.branches.get(row.parent);
    if (parent && 'result' in parent) {
      const lastOffset = Math.floor(Math.max(0, parent.result.total - 2) / PAGE_SIZE) * PAGE_SIZE;
      const offset = shiftedPages.get(row.parent) ?? parent.offset;
      shiftedPages.set(row.parent, Math.min(offset, lastOffset));
    }
    pages.current = shiftedPages;
  };

  const addField = (id: string, to: number, total: number, nextKey?: string) => {
    if (snapshot?.text !== rawText) return;
    const end = to - 1;
    let insertion = end;
    while (insertion > 0 && /\s/.test(rawText.charAt(insertion - 1))) insertion--;
    const space = rawText.slice(insertion, end);
    const indent = space.includes('\n') ? space + '  ' : total ? ' ' : '';
    const field = nextKey === undefined ? '""' : `${JSON.stringify(nextKey)}: ""`;
    const next = replace(
      { from: insertion, to: insertion },
      `${total ? ',' : ''}${indent}${field}`,
      true,
    );
    if (!next) return;
    pages.current.set(id, Math.floor(total / PAGE_SIZE) * PAGE_SIZE);
    if (id) setExpanded((previous) => new Set(previous).add(id));
    setAddedField({ id: `${id}/${total}`, text: next });
  };

  const root = snapshot?.branches.get('');
  const rootPage = root && 'result' in root ? root.result : null;
  const parseError =
    snapshot?.error ?? (root && 'error' in root ? { text: root.error } : undefined);
  const location = snapshot?.text === rawText ? parseError?.location : undefined;
  const addingDisabled = locked || snapshot?.text !== rawText || snapshot.locale !== locale;

  return (
    <div className="json-visual-viewer" data-testid="json-visual" ref={hostRef}>
      {rootPage ? (
        <div className="json-visual-header">
          <strong>{t('jsonRoot')}</strong>
          <span>{countLabel(rootPage.kind, rootPage.total, locale, t)}</span>
          {rootPage.kind === 'object' || rootPage.kind === 'array' ? (
            <AddJsonField
              object={rootPage.kind === 'object'}
              disabled={addingDisabled}
              onClick={() => addField('', rootPage.to, rootPage.total, rootPage.nextKey)}
            />
          ) : null}
        </div>
      ) : null}
      <div
        className="json-visual-scroll"
        ref={scrollRef}
        tabIndex={0}
        aria-label={t('jsonFormFields')}
      >
        {parseError ? (
          <div className="json-visual-message" data-testid="json-visual-error" role="alert">
            <p>{t('jsonParseFailed', { error: parseError.text })}</p>
            {location ? (
              <p>{t('jsonErrorLocation', { line: location.line, column: location.column })}</p>
            ) : null}
            <button type="button" onClick={() => onEdit(location)}>
              {t(location ? 'locateJsonErrorInRaw' : 'backToRaw')}
            </button>
          </div>
        ) : !root ? (
          <p className="json-visual-empty" role="status">
            {t('jsonParsing')}
          </p>
        ) : rootPage?.total === 0 ? (
          <p className="json-visual-empty">
            {rootPage.kind === 'array' ? t('emptyArray') : t('emptyObject')}
          </p>
        ) : (
          <div className="json-visual-list" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index]!;
              return (
                <div
                  key={item.key}
                  className="json-visual-row"
                  data-depth={row.depth}
                  data-index={item.index}
                  data-match={
                    activeMatch === row.id ? 'active' : matches.has(row.id) ? 'match' : undefined
                  }
                  style={
                    {
                      '--indent': `${row.depth * 16}px`,
                      transform: `translateY(${item.start}px)`,
                    } as React.CSSProperties
                  }
                  ref={virtualizer.measureElement}
                >
                  {row.kind === 'value' ? (
                    <JsonFormRow
                      key={removedCount}
                      entry={row.entry}
                      label={row.label}
                      open={expanded.has(row.id)}
                      locked={locked}
                      addDisabled={addingDisabled}
                      atDepthLimit={row.depth >= JSON_VISUAL_LIMITS.maxDepth}
                      focusNewField={
                        addedField?.id === row.id && addedField.text === snapshot?.text
                      }
                      onFocusNewField={() => setAddedField(undefined)}
                      copied={copied === row.id}
                      onToggle={() => toggle(row.id)}
                      onKeyChange={(value) => {
                        if (row.entry.keyRange) replace(row.entry.keyRange, JSON.stringify(value));
                      }}
                      onValueChange={(value) => {
                        replace(
                          row.entry,
                          row.entry.type === 'string' ? JSON.stringify(value) : value,
                        );
                      }}
                      onTypeChange={(type) => {
                        if (type === row.entry.type) return;
                        if (replace(row.entry, DEFAULT_TOKENS[type], true))
                          resetChildren(row.id, !!row.id);
                      }}
                      onAdd={() =>
                        addField(row.id, row.entry.to, row.entry.childCount, row.entry.nextKey)
                      }
                      onRemove={() => removeField(row)}
                      onCopy={
                        row.id
                          ? () => {
                              void navigator.clipboard?.writeText(row.pointer).then(
                                () => setCopied(row.id),
                                () => setCopied(null),
                              );
                            }
                          : undefined
                      }
                    />
                  ) : row.kind === 'page' ? (
                    <div className="json-visual-page">
                      <button
                        type="button"
                        disabled={locked || row.offset === 0}
                        onClick={() => void loadPage(row.parent, row.offset - PAGE_SIZE)}
                      >
                        {t('previousPage')}
                      </button>
                      <span>
                        {(row.offset + 1).toLocaleString()}–
                        {Math.min(row.offset + PAGE_SIZE, row.total).toLocaleString()} /{' '}
                        {row.total.toLocaleString()}
                      </span>
                      <button
                        type="button"
                        disabled={locked || row.offset + PAGE_SIZE >= row.total}
                        onClick={() => void loadPage(row.parent, row.offset + PAGE_SIZE)}
                      >
                        {t('nextPage')}
                      </button>
                    </div>
                  ) : (
                    <span
                      className="json-visual-summary"
                      role={row.kind === 'error' ? 'alert' : 'status'}
                    >
                      {row.message}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
