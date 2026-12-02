import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useRef, useState } from 'react';
import { buildAssetUrl } from '../../shared/assetUrl';

/**
 * Image viewer (06-04): fit-to-window / 100% / zoom / pan.
 * The image is served exclusively through the mdasset protocol; a broken or
 * oversized file shows an error placeholder instead of crashing the window.
 */
export default function ImageViewer(props: {
  docId: string;
  assetId: string | null;
  zoom: number;
  fitToWindow: boolean;
  error: string | null;
  onZoomBy: (factor: number) => void;
}): React.ReactElement {
  const t = useTranslation();
  const { docId, assetId, zoom, fitToWindow, error, onZoomBy } = props;
  const [failed, setFailed] = useState(false);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(
    null,
  );
  const hostRef = useRef<HTMLDivElement | null>(null);

  const [prevAsset, setPrevAsset] = useState<string | null>(assetId);
  if (prevAsset !== assetId) {
    // React-approved "adjust state when a prop changes" pattern.
    setPrevAsset(assetId);
    setFailed(false);
    setPan({ x: 0, y: 0 });
  }

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      onZoomBy(factor);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  }, [assetId, onZoomBy]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (fitToWindow) return;
    dragRef.current = { startX: e.clientX, startY: e.clientY, baseX: pan.x, baseY: pan.y };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    setPan({
      x: drag.baseX + (e.clientX - drag.startX),
      y: drag.baseY + (e.clientY - drag.startY),
    });
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  if (error) {
    return (
      <div className="image-error" data-testid="image-error">
        <p>{t('imageDisplayFailed')}</p>
        <p className="muted">{error}</p>
        <p className="muted">{t('imageExternalHint')}</p>
      </div>
    );
  }

  if (!assetId)
    return (
      <div className="view-loading" role="status">
        {t('imageLoading')}
      </div>
    );

  const url = buildAssetUrl(docId, assetId);
  const style: React.CSSProperties = fitToWindow
    ? { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }
    : {
        transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
        transformOrigin: 'center center',
        cursor: 'grab',
      };

  return (
    <div className="image-viewer" data-testid="image-viewer" ref={hostRef}>
      <div className="image-canvas">
        {failed ? (
          <div className="image-error" role="alert" data-testid="image-decode-error">
            <p>{t('imageDecodeFailed')}</p>
          </div>
        ) : (
          <img
            src={url}
            alt={t('documentImage')}
            draggable={false}
            style={style}
            onError={() => setFailed(true)}
            onDoubleClick={() => setPan({ x: 0, y: 0 })}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
          />
        )}
      </div>
    </div>
  );
}
