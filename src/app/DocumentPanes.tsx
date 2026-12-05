import { useRef, useState, type CSSProperties } from 'react';
import { useAppStore, type PaneIndex } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';
import { DocumentView } from './DocumentView';
import { Welcome } from './Welcome';

const MIN_SHARE = 20;
const MAX_SHARE = 80;

export function DocumentPanes(): React.ReactElement {
  const t = useTranslation();
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const split = useAppStore((s) => s.split);
  const welcomeTabOpen = useAppStore((s) => s.welcomeTabOpen);
  const focusPane = useAppStore((s) => s.focusPane);
  const closePane = useAppStore((s) => s.closePane);
  const container = useRef<HTMLElement>(null);
  const drag = useRef<{ pointer: number; start: number; share: number; extent: number }>(null);
  const [share, setShare] = useState(50);
  const sideBySide = split?.direction === 'right';
  const changeShare = (value: number) => setShare(Math.max(MIN_SHARE, Math.min(MAX_SHARE, value)));

  const renderPane = (index: PaneIndex) => {
    const active = !split || split.activePane === index;
    const doc = docs.find((entry) => entry.id === (active ? activeId : split?.otherId));
    const showWelcome = !doc && active && welcomeTabOpen;
    const title = doc
      ? (doc.file?.displayName ?? t(doc.kind === 'json' ? 'untitledJsonFile' : 'untitled'))
      : t(showWelcome ? 'welcomeTab' : 'emptyPane');
    const label = sideBySide
      ? t(index === 0 ? 'leftPane' : 'rightPane')
      : t(index === 0 ? 'topPane' : 'bottomPane');
    return (
      <section
        key={doc?.id ?? `empty-pane-${index}`}
        id={index === 0 ? 'first-document-pane' : undefined}
        className="document-pane"
        aria-label={split ? label : undefined}
        data-active-pane={active}
        onFocusCapture={() => focusPane(index)}
        onPointerDownCapture={() => focusPane(index)}
      >
        {split ? (
          <div className="document-pane-header">
            <button
              type="button"
              className="document-pane-title"
              title={doc?.file?.path ?? title}
              aria-pressed={active}
              onClick={() => focusPane(index)}
            >
              {title}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={t('closePane', { pane: label })}
              title={t('closePane', { pane: label })}
              onClick={(event) => {
                const workbench = event.currentTarget.closest('main');
                closePane(index);
                workbench?.focus({ preventScroll: true });
              }}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        ) : null}
        {doc ? (
          // A reload still remounts its editor. Moving a pane preserves the document view.
          <DocumentView key={doc.generation} doc={doc} />
        ) : showWelcome ? (
          <Welcome />
        ) : split ? (
          <p className="document-pane-empty">{t('openFileInPane')}</p>
        ) : null}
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
            event.currentTarget.setPointerCapture(event.pointerId);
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
