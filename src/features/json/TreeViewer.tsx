import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { JSON_TREE_LIMITS, type JsonTreeNode } from '../../shared/types';
import { createJsonClient, type JsonClient } from './jsonClient';

interface Row {
  key: string;
  rowKey: string; // unique per position: parentPointer + key
  node: JsonTreeNode;
  depth: number;
  isLoadMore: boolean;
  loadMoreFor?: { pointer: string; nextOffset: number };
}

const CHILD_PAGE = JSON_TREE_LIMITS.childPageLimit;

/**
 * Virtualized lazy JSON tree (05-04/05-05): children are fetched from the
 * worker in pages of ≤200, rows render through @tanstack/react-virtual, so a
 * 100k-element array never materializes as DOM.
 */
export default function TreeViewer(props: { rawText: string }): React.ReactElement {
  const { rawText } = props;
  const clientRef = useRef<JsonClient | null>(null);
  const [root, setRoot] = useState<JsonTreeNode[] | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parseOffset, setParseOffset] = useState<number | null>(null);
  const [precisionBanner, setPrecisionBanner] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [childrenCache, setChildrenCache] = useState<Map<string, JsonTreeNode[]>>(new Map());
  const [totals, setTotals] = useState<Map<string, number>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [copyTick, setCopyTick] = useState<string | null>(null);

  useEffect(() => {
    const client = createJsonClient();
    clientRef.current = client;
    let cancelled = false;

    void client
      .parse(rawText)
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          if (res.precisionLoss) setPrecisionBanner(true);
          return client.children('', 0, CHILD_PAGE).then((c) => {
            if (cancelled) return;
            setRoot(c.nodes);
            setChildrenCache(new Map([['', c.nodes]]));
            setTotals(new Map([['', c.total]]));
          });
        }
        setParseError(res.error);
        setParseOffset(res.offset ?? null);
        return undefined;
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message);
      });

    return () => {
      cancelled = true;
      client.dispose();
      clientRef.current = null;
    };
  }, [rawText]);

  const loadPage = useCallback(async (pointer: string, offset: number) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.children(pointer, offset, CHILD_PAGE);
      setChildrenCache((prev) => {
        const nextMap = new Map(prev);
        const existing = nextMap.get(pointer) ?? [];
        if (offset === 0) {
          nextMap.set(pointer, res.nodes);
        } else {
          nextMap.set(pointer, [...existing, ...res.nodes]);
        }
        return nextMap;
      });
      setTotals((prev) => new Map(prev).set(pointer, res.total));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const toggleExpand = useCallback(
    (pointer: string) => {
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(pointer)) {
          next.delete(pointer);
        } else {
          next.add(pointer);
        }
        return next;
      });
      if (!childrenCache.has(pointer)) {
        void loadPage(pointer, 0);
      }
    },
    [childrenCache, loadPage],
  );

  const copyText = useCallback((text: string, tick: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopyTick(tick);
      setTimeout(() => setCopyTick(null), 1200);
    });
  }, []);

  // Flatten visible rows iteratively (never recursive — depth-safe).
  const rows = useMemo(() => {
    const out: Row[] = [];
    const pushLevel = (pointer: string, nodes: JsonTreeNode[], depth: number) => {
      const cache = childrenCache.get(pointer) ?? nodes;
      const total = totals.get(pointer) ?? nodes.length;
      for (const node of cache) {
        out.push({
          key: node.key,
          rowKey: `${pointer}|${node.key}`,
          node,
          depth,
          isLoadMore: false,
        });
        if (node.hasChildren && expanded.has(node.pointer)) {
          const childCache = childrenCache.get(node.pointer);
          if (childCache) {
            pushLevel(node.pointer, childCache, depth + 1);
            const totalChild = totals.get(node.pointer) ?? 0;
            if (childCache.length < totalChild) {
              out.push({
                key: '…',
                rowKey: `${node.pointer}|load-more`,
                node: {
                  ...node,
                  pointer: node.pointer,
                  key: node.key,
                  type: node.type,
                  preview: '',
                  hasChildren: true,
                  childCount: node.childCount,
                },
                depth: depth + 1,
                isLoadMore: true,
                loadMoreFor: { pointer: node.pointer, nextOffset: childCache.length },
              });
            }
          }
        }
      }
      // Root-level load-more
      if (pointer === '' && cache.length < total) {
        out.push({
          key: '…',
          rowKey: 'root|load-more',
          node: {
            pointer: '',
            key: '',
            type: 'array',
            preview: '',
            hasChildren: true,
            childCount: total,
          },
          depth: 0,
          isLoadMore: true,
          loadMoreFor: { pointer: '', nextOffset: cache.length },
        });
      }
    };
    if (root) pushLevel('', root, 0);
    return out;
  }, [root, childrenCache, totals, expanded]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 28,
    overscan: 12,
  });

  if (parseError) {
    return (
      <div className="tree-error" data-testid="json-tree-error">
        <p>JSON 解析失败:{parseError}</p>
        {parseOffset !== null ? <p>位置:约第 {offsetToLine(rawText, parseOffset)} 行</p> : null}
        <p className="muted">原文视图仍可查看,文件未被修改。</p>
      </div>
    );
  }

  if (!root) {
    return <div className="tree-loading">{error ?? '正在解析 JSON…'}</div>;
  }

  return (
    <div className="tree-viewer" data-testid="json-tree">
      {precisionBanner ? (
        <div className="precision-banner">
          ⚠ 包含超出安全整数范围的大数值,树中显示可能有精度损失;原文始终保真。
        </div>
      ) : null}
      <div className="tree-scroll" ref={scrollRef}>
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map((vi) => {
            const row = rows[vi.index];
            if (!row) return null;
            if (row.isLoadMore) {
              return (
                <div
                  key={row.rowKey}
                  className="tree-row load-more"
                  style={{ transform: `translateY(${vi.start}px)`, paddingLeft: row.depth * 16 }}
                  ref={virtualizer.measureElement}
                  data-index={vi.index}
                >
                  <button
                    type="button"
                    onClick={() =>
                      void loadPage(
                        row.loadMoreFor?.pointer ?? '',
                        row.loadMoreFor?.nextOffset ?? 0,
                      )
                    }
                  >
                    继续加载(已显示 {childrenCache.get(row.loadMoreFor?.pointer ?? '')?.length ?? 0}
                    /{totals.get(row.loadMoreFor?.pointer ?? '') ?? 0})
                  </button>
                </div>
              );
            }
            const node = row.node;
            const isOpen = expanded.has(node.pointer);
            return (
              <div
                key={row.rowKey}
                className="tree-row"
                style={{ transform: `translateY(${vi.start}px)`, paddingLeft: row.depth * 16 }}
                ref={virtualizer.measureElement}
                data-index={vi.index}
              >
                <span
                  className={`tree-caret ${node.hasChildren ? 'clickable' : 'hidden'}`}
                  onClick={() => node.hasChildren && toggleExpand(node.pointer)}
                  role="button"
                  aria-label={`展开/折叠 ${node.key}`}
                >
                  {node.hasChildren ? (isOpen ? '▾' : '▸') : ' '}
                </span>
                <span className="tree-key" title={node.key}>
                  {node.key === '' ? '(根)' : node.key}
                </span>
                <span className={`tree-type type-${node.type}`}>{node.type}</span>
                <span
                  className={`tree-preview${node.precisionWarning ? ' precision' : ''}`}
                  title={
                    node.precisionWarning
                      ? '数值显示可能有精度损失(超出安全整数范围)'
                      : node.preview
                  }
                >
                  {node.hasChildren ? `[${node.childCount}]` : node.preview}
                  {node.precisionWarning ? ' ⚠' : ''}
                </span>
                <button
                  type="button"
                  className="tree-copy"
                  title={`复制 JSON Pointer: ${node.pointer || '/'}`}
                  onClick={() => copyText(node.pointer || '/', row.rowKey)}
                >
                  {copyTick === row.rowKey ? '已复制' : '复制路径'}
                </button>
              </div>
            );
          })}
        </div>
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
