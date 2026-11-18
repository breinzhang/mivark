import { useEffect, useRef, useState } from 'react';
import { buildAssetUrl } from '../markdown/Reader';

/**
 * Image viewer (06-04): fit-to-window / 100% / zoom / pan.
 * The image is served exclusively through the mdasset protocol; a broken or
 * oversized file shows an error placeholder instead of crashing the window.
 */
export default function ImageViewer(props: {
  docId: string;
  assetId: string | null;
  mime: string | null;
  zoom: number;
  fitToWindow: boolean;
  error: string | null;
  onZoomChange: (zoom: number, fitToWindow: boolean) => void;
}): React.ReactElement {
  const { docId, assetId, mime, zoom, fitToWindow, error, onZoomChange } = props;
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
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
    setNatural(null);
    setPan({ x: 0, y: 0 });
  }

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
      const next = Math.min(8, Math.max(0.05, zoom * factor));
      onZoomChange(next, false);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => host.removeEventListener('wheel', onWheel);
  }, [zoom, onZoomChange]);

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

  const buttons: Array<[string, () => void, string?]> = [
    ['适应窗口', () => onZoomChange(1, true)],
    ['100%', () => onZoomChange(1, false)],
    ['−', () => onZoomChange(Math.max(0.05, zoom / 1.25), false)],
    ['+', () => onZoomChange(Math.min(8, zoom * 1.25), false)],
  ];

  if (error || !assetId) {
    return (
      <div className="image-error" data-testid="image-error">
        <p>图片无法显示</p>
        <p className="muted">{error ?? '资源未注册'}</p>
        <p className="muted">可尝试使用外部程序打开该文件。</p>
      </div>
    );
  }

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
      <div className="image-controls">
        {buttons.map(([label, fn]) => (
          <button key={label} type="button" onClick={fn}>
            {label}
          </button>
        ))}
        <span className="zoom-label">
          {fitToWindow ? '适应窗口' : `${Math.round(zoom * 100)}%`}
          {natural ? ` · ${natural.w}×${natural.h}` : ''}
          {mime ? ` · ${mime}` : ''}
        </span>
        {!fitToWindow ? (
          <button type="button" onClick={() => setPan({ x: 0, y: 0 })}>
            复位平移
          </button>
        ) : null}
      </div>
      <div className="image-canvas">
        {failed ? (
          <div className="image-error" role="alert" data-testid="image-decode-error">
            <p>图片解码失败(文件损坏或格式不符)。</p>
          </div>
        ) : (
          <img
            src={url}
            alt="document image"
            draggable={false}
            style={style}
            onError={() => setFailed(true)}
            onLoad={(e) => {
              const img = e.currentTarget;
              setNatural({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
          />
        )}
      </div>
    </div>
  );
}
