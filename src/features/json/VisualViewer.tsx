import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  JSON_VISUAL_LIMITS,
  type JsonEntry,
  type JsonPage,
  type JsonValueType,
} from '../../shared/types';
import { installIndexedSearch, searchText } from '../search/indexedSearch';
import { createJsonClient, type JsonClient } from './jsonClient';

const PAGE_SIZE = 50;
const TYPE_LABELS: Record<JsonValueType, string> = {
  object: '对象',
  array: '数组',
  string: '字符串',
  number: '数字',
  boolean: '布尔值',
  null: '空值',
};

type Branch = { result: JsonPage; offset: number } | { error: string; offset: number };
type Row =
  | { kind: 'value'; id: string; depth: number; label: string; entry: JsonEntry }
  | { kind: 'page'; id: string; depth: number; parent: string; total: number; offset: number }
  | { kind: 'loading' | 'error'; id: string; depth: number; message: string };

function countLabel(type: JsonValueType, count: number): string {
  const label = TYPE_LABELS[type];
  if (type === 'array') return `${label} · ${count.toLocaleString()} 项`;
  if (type === 'object') return `${label} · ${count.toLocaleString()} 个字段`;
  return label;
}

function childPointer(parent: string, key: string): string {
  return `${parent}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function visibleRows(branches: Map<string, Branch>, expanded: Set<string>): Row[] {
  const rows: Row[] = [];

  const visit = (parent: string, depth: number) => {
    const branch = branches.get(parent);
    if (!branch || 'error' in branch) {
      rows.push({
        kind: branch ? 'error' : 'loading',
        id: `status:${parent}`,
        depth,
        message: branch?.error ?? '正在加载…',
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
    for (const entry of result.nodes) {
      const { key } = entry;
      const id =
        parent === '' && result.kind !== 'array' && result.kind !== 'object'
          ? ''
          : childPointer(parent, key);
      const label =
        result.kind === 'array'
          ? `[${key}]`
          : key.length > JSON_VISUAL_LIMITS.previewLength
            ? `${key.slice(0, JSON_VISUAL_LIMITS.previewLength)}…`
            : key || (id ? '""' : '值');
      rows.push({ kind: 'value', id, depth, label, entry });
      if (expanded.has(id)) visit(id, depth + 1);
    }
  };

  if (branches.has('')) visit('', 0);
  return rows;
}

export default function VisualViewer({
  rawText,
  onEdit,
}: {
  rawText: string;
  onEdit: () => void;
}): React.ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<JsonClient | null>(null);
  const pending = useRef(new Set<string>());
  const searchRef = useRef<ReturnType<typeof installIndexedSearch> | null>(null);
  const indexedRows = useRef<Row[]>([]);
  const [branches, setBranches] = useState(new Map<string, Branch>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [parseError, setParseError] = useState<{ text: string; line?: number } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [matches, setMatches] = useState(new Set<string>());
  const [activeMatch, setActiveMatch] = useState<string>();

  const loadPage = useCallback(async (parent: string, offset: number) => {
    const client = clientRef.current;
    if (!client || pending.current.has(parent)) return;
    pending.current.add(parent);
    let branch: Branch;
    try {
      const result = await client.children(parent, offset, PAGE_SIZE);
      branch = { result, offset };
    } catch (error) {
      branch = { error: error instanceof Error ? error.message : String(error), offset };
    }
    if (clientRef.current !== client) return;
    pending.current.delete(parent);
    setBranches((previous) => new Map(previous).set(parent, branch));
  }, []);

  useEffect(() => {
    const client = createJsonClient();
    clientRef.current = client;
    const requests = pending.current;
    void client
      .parse(rawText)
      .then((response) => {
        if (clientRef.current !== client) return;
        if (response.ok) {
          void loadPage('', 0);
        } else {
          setParseError({
            text: `JSON 解析失败：${response.error}`,
            line:
              response.offset === undefined ? undefined : offsetToLine(rawText, response.offset),
          });
        }
      })
      .catch((error: Error) => {
        if (clientRef.current === client) setParseError({ text: error.message });
      });
    return () => {
      clientRef.current = null;
      requests.clear();
      client.dispose();
    };
  }, [loadPage, rawText]);

  const rows = useMemo(() => visibleRows(branches, expanded), [branches, expanded]);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 36,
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
            ? countLabel(entry.type, entry.childCount)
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

  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (next.delete(id)) {
      setExpanded(next);
      return;
    }
    next.add(id);
    setExpanded(next);
    if (!branches.has(id) || 'error' in branches.get(id)!) void loadPage(id, 0);
  };

  const root = branches.get('');
  const rootPage = root && 'result' in root ? root.result : null;

  return (
    <div className="json-visual-viewer" data-testid="json-visual" ref={hostRef}>
      {rootPage ? (
        <div className="json-visual-header">
          <strong>根数据</strong>
          <span>{countLabel(rootPage.kind, rootPage.total)}</span>
        </div>
      ) : null}
      <div className="json-visual-scroll" ref={scrollRef} tabIndex={0} aria-label="JSON 可视化树">
        {parseError ? (
          <div className="json-visual-message" data-testid="json-visual-error" role="alert">
            <p>{parseError.text}</p>
            {parseError.line !== undefined ? <p>约第 {parseError.line} 行</p> : null}
            <button type="button" onClick={onEdit}>
              回到原文
            </button>
          </div>
        ) : !root ? (
          <p className="json-visual-empty" role="status">
            正在解析 JSON…
          </p>
        ) : rootPage?.total === 0 ? (
          <p className="json-visual-empty">{rootPage.kind === 'array' ? '空数组' : '空对象'}</p>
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
                      '--indent': `${row.depth * 18}px`,
                      transform: `translateY(${item.start}px)`,
                    } as React.CSSProperties
                  }
                  ref={virtualizer.measureElement}
                >
                  {row.kind === 'value' ? (
                    <>
                      {row.entry.hasChildren ? (
                        <button
                          className="json-visual-branch"
                          type="button"
                          disabled={
                            row.depth >= JSON_VISUAL_LIMITS.maxDepth || row.entry.childCount === 0
                          }
                          onClick={() => toggle(row.id)}
                          aria-expanded={expanded.has(row.id)}
                          aria-label={`${expanded.has(row.id) ? '收起' : '展开'} ${row.label}`}
                        >
                          <span className="json-visual-chevron" aria-hidden="true" />
                          <span className="json-visual-key">{row.label}</span>
                          <span className="json-visual-summary">
                            {countLabel(row.entry.type, row.entry.childCount)}
                          </span>
                        </button>
                      ) : (
                        <div className="json-visual-leaf">
                          <span className="json-visual-key">{row.label}</span>
                          <span className="json-visual-value" data-type={row.entry.type}>
                            {row.entry.preview || '""'}
                            {row.entry.precisionWarning ? (
                              <span className="json-visual-summary" title="可在原文中查看准确值">
                                {' '}
                                · 精度受限
                              </span>
                            ) : null}
                          </span>
                        </div>
                      )}
                      {row.id ? (
                        <button
                          type="button"
                          className="json-visual-copy"
                          onClick={() => {
                            void navigator.clipboard?.writeText(row.id).then(
                              () => setCopied(row.id),
                              () => setCopied(null),
                            );
                          }}
                        >
                          {copied === row.id ? '已复制' : '复制路径'}
                        </button>
                      ) : null}
                    </>
                  ) : row.kind === 'page' ? (
                    <div className="json-visual-page">
                      <button
                        type="button"
                        disabled={row.offset === 0}
                        onClick={() => void loadPage(row.parent, row.offset - PAGE_SIZE)}
                      >
                        上一页
                      </button>
                      <span>
                        {(row.offset + 1).toLocaleString()}–
                        {Math.min(row.offset + PAGE_SIZE, row.total).toLocaleString()} /{' '}
                        {row.total.toLocaleString()}
                      </span>
                      <button
                        type="button"
                        disabled={row.offset + PAGE_SIZE >= row.total}
                        onClick={() => void loadPage(row.parent, row.offset + PAGE_SIZE)}
                      >
                        下一页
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

function offsetToLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}
