import { useEffect, useLayoutEffect, useState } from 'react';
import { isDirty } from '../documents/model';
import { SETTINGS_TAB_ID, useAppStore } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';
import { isTauriRuntime } from '../shared/ipc';
import { MenuBar } from './MenuBar';
import {
  closeCurrentWindow,
  getWindowChromeMode,
  minimizeWindow,
  shouldStartTitleBarDrag,
  startWindowDragging,
  subscribeWindowChromeState,
  toggleMaximizeWindow,
  type WindowChromeState,
} from './windowChrome';

function WindowControlIcon({
  kind,
}: {
  kind: 'minimize' | 'maximize' | 'restore' | 'close';
}): React.ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === 'minimize' ? (
        <path d="M2.5 8.5h11" />
      ) : kind === 'maximize' ? (
        <rect x="3" y="3" width="10" height="10" rx="1.2" />
      ) : kind === 'restore' ? (
        <>
          <rect x="3" y="5" width="8" height="8" rx="1" />
          <path d="M5.5 5V3.5a1 1 0 0 1 1-1H12a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1h-1.5" />
        </>
      ) : (
        <path d="M3.5 3.5 12.5 12.5M12.5 3.5 3.5 12.5" />
      )}
    </svg>
  );
}

export function TitleBar(): React.ReactElement | null {
  const mode = getWindowChromeMode();
  const t = useTranslation();
  const activeId = useAppStore((s) => s.activeId);
  const activeDoc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId) ?? null);
  const workspaceDir = useAppStore((s) => s.workspaceDir);
  const [windowState, setWindowState] = useState<WindowChromeState>({
    maximized: false,
    fullscreen: false,
    focused: true,
  });

  useEffect(() => {
    if (mode === 'none') return;
    return subscribeWindowChromeState(setWindowState);
  }, [mode]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (mode === 'none') {
      delete root.dataset.chrome;
      delete root.dataset.windowMaximized;
      delete root.dataset.windowFullscreen;
      delete root.dataset.windowFocused;
      return;
    }
    root.dataset.chrome = mode;
    root.dataset.windowMaximized = String(windowState.maximized);
    root.dataset.windowFullscreen = String(windowState.fullscreen);
    root.dataset.windowFocused = String(windowState.focused);
    return () => {
      delete root.dataset.chrome;
      delete root.dataset.windowMaximized;
      delete root.dataset.windowFullscreen;
      delete root.dataset.windowFocused;
    };
  }, [mode, windowState.focused, windowState.fullscreen, windowState.maximized]);

  if (mode === 'none') return null;

  const dirty = Boolean(activeDoc && isDirty(activeDoc));
  const docName =
    activeId === SETTINGS_TAB_ID
      ? t('settings')
      : activeDoc
        ? (activeDoc.file?.displayName ??
          t(activeDoc.kind === 'json' ? 'untitledJsonFile' : 'untitled'))
        : null;
  const workspaceName = workspaceDir
    ? (workspaceDir.split(/[\\/]/).filter(Boolean).pop() ?? workspaceDir)
    : null;

  // Single primary press starts dragging via our synchronous drag helper and stops
  // propagation so Tauri's drag.js does not issue a duplicate start_dragging request.
  // Double-click (detail === 2) bubbles untouched to Tauri's drag.js, which invokes
  // `plugin:window|internal_toggle_maximize` once on `data-tauri-drag-region="deep"`
  // elements. Do not attach `onDoubleClick` on drag regions, or a single double-click
  // toggles maximize twice and immediately bounces back.
  const handleTitleBarMouseDown = (event: React.MouseEvent<HTMLElement>) => {
    if (!shouldStartTitleBarDrag(event)) return;
    event.preventDefault();
    if (isTauriRuntime()) {
      event.nativeEvent.stopPropagation();
      void startWindowDragging();
    }
  };

  if (mode === 'macos') {
    const macTitle = docName ? `${docName} — Mivark` : 'Mivark';
    return (
      <header
        className="titlebar titlebar-mac"
        data-testid="titlebar"
        data-tauri-drag-region="deep"
        onMouseDown={handleTitleBarMouseDown}
      >
        <div className="titlebar-mac-traffic-space" data-tauri-drag-region="false" />
        <div className="titlebar-title" title={macTitle}>
          {dirty ? <span className="titlebar-dirty-dot" aria-label={t('unsaved')} /> : null}
          <span className="titlebar-title-text">{macTitle}</span>
        </div>
        <div className="titlebar-mac-trailing" />
      </header>
    );
  }

  const winTitle = docName ?? workspaceName ?? '';
  return (
    <header
      className="titlebar titlebar-windows"
      data-testid="titlebar"
      data-tauri-drag-region="deep"
      onMouseDown={handleTitleBarMouseDown}
    >
      <div className="titlebar-left">
        <MenuBar />
        <div className="titlebar-drag" />
      </div>
      <div className="titlebar-title" title={winTitle || undefined}>
        {dirty ? <span className="titlebar-dirty-dot" aria-label={t('unsaved')} /> : null}
        {winTitle ? <span className="titlebar-title-text">{winTitle}</span> : null}
      </div>
      <div className="titlebar-right">
        <div className="titlebar-drag" />
        <div
          className="window-controls"
          role="group"
          aria-label={t('windowControls')}
          data-tauri-drag-region="false"
        >
          <button
            type="button"
            className="window-control"
            aria-label={t('minimize')}
            title={t('minimize')}
            onClick={() => void minimizeWindow()}
          >
            <WindowControlIcon kind="minimize" />
          </button>
          <button
            type="button"
            className="window-control"
            aria-label={windowState.maximized ? t('restoreWindow') : t('maximize')}
            title={windowState.maximized ? t('restoreWindow') : t('maximize')}
            onClick={() => void toggleMaximizeWindow()}
          >
            <WindowControlIcon kind={windowState.maximized ? 'restore' : 'maximize'} />
          </button>
          <button
            type="button"
            className="window-control window-control-close"
            aria-label={t('closeWindow')}
            title={t('closeWindow')}
            onClick={() => void closeCurrentWindow()}
          >
            <WindowControlIcon kind="close" />
          </button>
        </div>
      </div>
    </header>
  );
}
