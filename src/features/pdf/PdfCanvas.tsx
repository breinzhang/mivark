import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';

export const pageRatio = (size: { width: number; height: number }) =>
  Math.max(0.05, Math.min(20, size.height / size.width || 1));

export function PdfCanvas({
  pdf,
  index,
  width,
  thumbnail = false,
  onSize,
}: {
  pdf: PDFDocumentProxy;
  index: number;
  width: number;
  thumbnail?: boolean;
  onSize?: (index: number, ratio: number) => void;
}): React.ReactElement {
  const t = useTranslation();
  const ref = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let active = true;
    let render: RenderTask | undefined;
    void pdf
      .getPage(index + 1)
      .then(async (page) => {
        if (!active) return;
        const original = page.getViewport({ scale: 1 });
        const ratio = pageRatio(original);
        onSize?.(index, ratio);
        const targetWidth = thumbnail ? Math.min(width, 108 / ratio) : width;
        const scale = Math.min(
          (targetWidth * Math.min(window.devicePixelRatio || 1, 2)) / original.width,
          4096 / Math.max(original.width, original.height),
          Math.sqrt(8_000_000 / (original.width * original.height)),
        );
        const viewport = page.getViewport({ scale });
        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        try {
          render = page.render({ canvas, viewport });
          await render.promise;
          if (active) setResult('ready');
        } finally {
          page.cleanup();
        }
      })
      .catch(() => {
        if (active) setResult('error');
      });
    return () => {
      active = false;
      render?.cancel();
    };
  }, [pdf, index, width, thumbnail, onSize]);

  return (
    <>
      {result === 'error' && !thumbnail ? (
        <span role="alert">{t('pdfPageUnavailable')}</span>
      ) : null}
      <canvas
        ref={ref}
        hidden={result === 'error'}
        aria-hidden={thumbnail || undefined}
        aria-label={thumbnail ? undefined : t('pdfPage', { page: index + 1 })}
        data-ready={result === 'ready'}
      />
    </>
  );
}
