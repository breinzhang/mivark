import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { scrollToMatch } from '../search/indexedSearch';
import { PdfCanvas } from './PdfCanvas';
import type { PdfMatch } from './pdfSearch';

type RawOutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];
export type OutlineNode = Omit<RawOutlineNode, 'items'> & { items: OutlineNode[] };

async function destinationPage(pdf: PDFDocumentProxy, destination: OutlineNode['dest']) {
  const target =
    typeof destination === 'string' ? await pdf.getDestination(destination) : destination;
  const page = target?.[0];
  const index = typeof page === 'number' ? page : page ? await pdf.getPageIndex(page) : -1;
  return Number.isInteger(index) && index >= 0 && index < pdf.numPages ? index : null;
}

async function outlinePages(pdf: PDFDocumentProxy, outline: OutlineNode[]) {
  const pending = [...outline].reverse();
  const nodes: OutlineNode[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.dest) nodes.push(node);
    for (let index = node.items.length - 1; index >= 0; index--) pending.push(node.items[index]!);
  }

  const pages: { node: OutlineNode; page: number }[] = [];
  // Named destinations and page references may need a PDF worker request.
  for (let offset = 0; offset < nodes.length; offset += 16) {
    const batch = nodes.slice(offset, offset + 16);
    const indices = await Promise.all(
      batch.map((node) => destinationPage(pdf, node.dest).catch(() => null)),
    );
    batch.forEach((node, index) => {
      const page = indices[index];
      if (typeof page === 'number') pages.push({ node, page });
    });
  }
  return pages.sort((left, right) => left.page - right.page);
}

function Outline({
  nodes,
  current,
  follow,
}: {
  nodes: OutlineNode[];
  current: OutlineNode | undefined;
  follow(destination: OutlineNode['dest']): void;
}): React.ReactElement {
  return (
    <ul className="pdf-outline">
      {nodes.map((node, index) => (
        <li key={index}>
          {node.dest ? (
            <button
              type="button"
              aria-current={node === current ? 'location' : undefined}
              onClick={() => follow(node.dest)}
              title={node.title}
            >
              {node.title}
            </button>
          ) : (
            <span>{node.title}</span>
          )}
          {node.items.length ? (
            <Outline nodes={node.items} current={current} follow={follow} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Thumbnails({
  pdf,
  jump,
  searchMatch,
}: {
  pdf: PDFDocumentProxy;
  jump(index: number): void;
  searchMatch?: PdfMatch;
}): React.ReactElement {
  const t = useTranslation();
  const scroll = useRef<HTMLDivElement>(null);
  const thumbnails = useVirtualizer({
    count: pdf.numPages,
    getScrollElement: () => scroll.current,
    estimateSize: () => 142,
    overscan: 2,
  });
  useLayoutEffect(() => {
    if (searchMatch) thumbnails.scrollToIndex(searchMatch.page, { align: 'auto' });
  }, [searchMatch, thumbnails]);
  return (
    <div className="pdf-thumbnails" ref={scroll}>
      <div className="pdf-virtual-list" style={{ height: thumbnails.getTotalSize() }}>
        {thumbnails.getVirtualItems().map(({ index, start, size }) => (
          <button
            key={index}
            type="button"
            className="pdf-thumbnail"
            style={{ top: start, height: size }}
            aria-label={t('pdfGoToPage', { page: index + 1 })}
            aria-current={index === searchMatch?.page ? 'page' : undefined}
            onClick={() => jump(index)}
          >
            <div className="pdf-thumbnail-image">
              <PdfCanvas pdf={pdf} index={index} width={112} thumbnail />
            </div>
            <span>{index + 1}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function PdfNavigation({
  pdf,
  outline,
  jump,
  searchMatch,
  reportError,
}: {
  pdf: PDFDocumentProxy;
  outline: OutlineNode[];
  jump(index: number): void;
  searchMatch?: PdfMatch;
  reportError(): void;
}): React.ReactElement {
  const t = useTranslation();
  const mounted = useRef(false);
  const navigation = useRef<HTMLElement>(null);
  const positions = useRef<ReturnType<typeof outlinePages>>(undefined);
  const [selected, setSelected] = useState<{ match: PdfMatch; node?: OutlineNode }>();
  const current = selected?.match === searchMatch ? selected?.node : undefined;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!searchMatch || !outline.length) return;
    let active = true;
    positions.current ??= outlinePages(pdf, outline);
    void positions.current.then((pages) => {
      if (!active) return;
      // Between bookmarks, the preceding destination identifies the section.
      let node = pages[0]?.node;
      for (const entry of pages) {
        if (entry.page > searchMatch.page) break;
        node = entry.node;
      }
      setSelected({ match: searchMatch, node });
    });
    return () => {
      active = false;
    };
  }, [outline, pdf, searchMatch]);
  useLayoutEffect(() => {
    const container = navigation.current;
    const button = container?.querySelector('[aria-current="location"]');
    if (container && button) scrollToMatch(button.getBoundingClientRect(), container);
  }, [current, searchMatch]);
  const follow = async (destination: OutlineNode['dest']) => {
    try {
      const index = await destinationPage(pdf, destination);
      if (!mounted.current) return;
      if (index !== null) jump(index);
      else reportError();
    } catch {
      if (mounted.current) reportError();
    }
  };

  return (
    <aside
      className="pdf-navigation"
      aria-label={outline.length ? t('pdfOutline') : t('pdfThumbnails')}
      ref={navigation}
    >
      {outline.length ? (
        <Outline
          nodes={outline}
          current={current}
          follow={(destination) => void follow(destination)}
        />
      ) : (
        <Thumbnails pdf={pdf} jump={jump} searchMatch={searchMatch} />
      )}
    </aside>
  );
}
