import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PdfCanvas } from './PdfCanvas';

type RawOutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number];
export type OutlineNode = Omit<RawOutlineNode, 'items'> & { items: OutlineNode[] };

function Outline({
  nodes,
  follow,
}: {
  nodes: OutlineNode[];
  follow(destination: OutlineNode['dest']): void;
}): React.ReactElement {
  return (
    <ul className="pdf-outline">
      {nodes.map((node, index) => (
        <li key={index}>
          {node.dest ? (
            <button type="button" onClick={() => follow(node.dest)} title={node.title}>
              {node.title}
            </button>
          ) : (
            <span>{node.title}</span>
          )}
          {node.items.length ? <Outline nodes={node.items} follow={follow} /> : null}
        </li>
      ))}
    </ul>
  );
}

function Thumbnails({
  pdf,
  jump,
}: {
  pdf: PDFDocumentProxy;
  jump(index: number): void;
}): React.ReactElement {
  const t = useTranslation();
  const scroll = useRef<HTMLDivElement>(null);
  const thumbnails = useVirtualizer({
    count: pdf.numPages,
    getScrollElement: () => scroll.current,
    estimateSize: () => 142,
    overscan: 2,
  });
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
  reportError,
}: {
  pdf: PDFDocumentProxy;
  outline: OutlineNode[];
  jump(index: number): void;
  reportError(): void;
}): React.ReactElement {
  const t = useTranslation();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const follow = async (destination: OutlineNode['dest']) => {
    try {
      const target =
        typeof destination === 'string' ? await pdf.getDestination(destination) : destination;
      const page = target?.[0];
      const index = typeof page === 'number' ? page : page ? await pdf.getPageIndex(page) : -1;
      if (!mounted.current) return;
      if (Number.isInteger(index) && index >= 0 && index < pdf.numPages) jump(index);
      else reportError();
    } catch {
      if (mounted.current) reportError();
    }
  };

  return (
    <aside
      className="pdf-navigation"
      aria-label={outline.length ? t('pdfOutline') : t('pdfThumbnails')}
    >
      {outline.length ? (
        <Outline nodes={outline} follow={(destination) => void follow(destination)} />
      ) : (
        <Thumbnails pdf={pdf} jump={jump} />
      )}
    </aside>
  );
}
