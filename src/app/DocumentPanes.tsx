import { useCallback, useRef, useState, type CSSProperties } from 'react';
import { SETTINGS_TAB_ID, getPaneStates, useAppStore, type PaneIndex } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';
import { DiskChangeBanner } from './DiskConflict';
import { DocumentView } from './DocumentView';
import { GuardBanner } from './Overlays';
import { SettingsView } from './Settings';
import { TabBar, type TabDropTarget } from './TabBar';
import { Toolbar } from './Toolbar';
import { Welcome } from './Welcome';

const MIN_SHARE = 20;
const MAX_SHARE = 80;

export function DocumentPanes(): React.ReactElement {
  const t = useTranslation();
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const split = useAppStore((s) => s.split);
  const welcomeTabOpen = useAppStore((s) => s.welcomeTabOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const focusPane = useAppStore((s) => s.focusPane);
  const closePane = useAppStore((s) => s.closePane);
  const container = useRef<HTMLElement>(null);
  const drag = useRef<{ pointer: number; start: number; share: number; extent: number }>(null);
  const [share, setShare] = useState(50);
  const [tabDropTarget, setTabDropTarget] = useState<TabDropTarget | null>(null);
  const handleDropTargetChange = useCallback((next: TabDropTarget | null) => {
    setTabDropTarget((previous) =>
      previous?.pane === next?.pane && previous?.id === next?.id && previous?.edge === next?.edge
        ? previous
        : next,
    );
  }, []);

  const sideBySide = split?.direction === 'right';
  const changeShare = (value: number) => setShare(Math.max(MIN_SHARE, Math.min(MAX_SHARE, value)));
  const panes = getPaneStates({ docs, activeId, welcomeTabOpen, settingsOpen, split });

  const renderPane = (index: PaneIndex) => {
    const pane = panes[index] ?? {
      docIds: [],
      activeId: null,
      welcomeTabOpen: false,
      settingsTabOpen: false,
    };
    const active = !split || split.activePane === index;
    const doc = docs.find((entry) => entry.id === pane.activeId) ?? null;
    const showSettings = !doc && pane.settingsTabOpen && pane.activeId === SETTINGS_TAB_ID;
    const showWelcome = !doc && !showSettings && pane.welcomeTabOpen;
    const label = sideBySide
      ? t(index === 0 ? 'leftPane' : 'rightPane')
      : t(index === 0 ? 'topPane' : 'bottomPane');
    return (
      <section
        key={index}
        id={index === 0 ? 'first-document-pane' : undefined}
        className="document-pane"
        aria-label={split ? label : undefined}
        data-pane-index={index}
        data-active-pane={active}
        onFocusCapture={() => focusPane(index)}
        onPointerDownCapture={() => focusPane(index)}
      >
        <div className="tab-row">
          <TabBar
            paneIndex={index}
            isSplit={!!split}
            splitDirection={split?.direction ?? null}
            paneLabel={split ? label : undefined}
            externalDropTarget={tabDropTarget}
            onDropTargetChange={handleDropTargetChange}
          />
          <div className="pane-actions">
            <Toolbar doc={doc} paneIndex={index} />
            {split ? (
              <button
                type="button"
                className="icon-button pane-close-button"
                aria-label={t('closePane', { pane: label })}
                title={t('closePane', { pane: label })}
                onClick={(event) => {
                  event.stopPropagation();
                  const workbench = event.currentTarget.closest('main');
                  closePane(index);
                  workbench?.focus({ preventScroll: true });
                }}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="m4 4 8 8M12 4l-8 8" />
                </svg>
              </button>
            ) : null}
          </div>
        </div>
        <DiskChangeBanner doc={doc} />
        <GuardBanner doc={doc} />
        <div className="document-pane-body">
          {doc ? (
            // Remount on document switch or reload (generation bump) so no
            // editor keeps stale content or can flush stale text over the fresh
            // version (R07).
            <DocumentView key={`${doc.id}:${doc.generation}`} doc={doc} />
          ) : showSettings ? (
            <SettingsView />
          ) : showWelcome ? (
            <Welcome />
          ) : split ? (
            <p className="document-pane-empty">{t('openFileInPane')}</p>
          ) : null}
        </div>
      </section>
    );
  };

  return (
    <main
      className="content"
      ref={container}
      data-split={split?.direction}
      tabIndex={-1}
      style={split ? ({ '--first-pane-share': share } as CSSProperties) : undefined}
    >
      {renderPane(0)}
      {split ? (
        <div
          className="document-pane-divider"
          role="separator"
          tabIndex={0}
          aria-label={t('resizePanes')}
          aria-controls="first-document-pane"
          aria-orientation={sideBySide ? 'vertical' : 'horizontal'}
          aria-valuemin={MIN_SHARE}
          aria-valuemax={MAX_SHARE}
          aria-valuenow={Math.round(share)}
          onDoubleClick={() => setShare(50)}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || !container.current) return;
            const bounds = container.current.getBoundingClientRect();
            const divider = event.currentTarget.getBoundingClientRect();
            drag.current = {
              pointer: event.pointerId,
              start: sideBySide ? event.clientX : event.clientY,
              share,
              extent: sideBySide ? bounds.width - divider.width : bounds.height - divider.height,
            };
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }}
          onPointerMove={(event) => {
            const gesture = drag.current;
            if (!gesture || gesture.pointer !== event.pointerId || gesture.extent <= 0) return;
            const coordinate = sideBySide ? event.clientX : event.clientY;
            changeShare(gesture.share + (100 * (coordinate - gesture.start)) / gesture.extent);
          }}
          onLostPointerCapture={(event) => {
            if (drag.current?.pointer === event.pointerId) drag.current = null;
          }}
          onKeyDown={(event) => {
            const back = sideBySide ? 'ArrowLeft' : 'ArrowUp';
            const forward = sideBySide ? 'ArrowRight' : 'ArrowDown';
            const values: Record<string, number> = {
              [back]: share - 5,
              [forward]: share + 5,
              Home: MIN_SHARE,
              End: MAX_SHARE,
            };
            if (!Object.hasOwn(values, event.key)) return;
            event.preventDefault();
            changeShare(values[event.key]!);
          }}
        />
      ) : null}
      {split ? renderPane(1) : null}
    </main>
  );
}
