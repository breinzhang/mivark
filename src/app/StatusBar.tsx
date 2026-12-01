import { useLocale, useTranslation } from '../shared/i18n/react';
import { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../documents/store';
import { isDirty, isTextDocument } from '../documents/model';
import { isMac } from '../shared/fileActions';
import { ThemePicker } from './ThemePicker';
import { useDraftTime } from './DraftRecovery';
import { draftsSupported } from '../shared/ipc';

const KIND_LABEL = { markdown: 'Markdown', json: 'JSON', pdf: 'PDF' };
function Clock(): React.ReactElement {
  const locale = useLocale();
  const [time, setTime] = useState(() => new Date());
  const clock = useMemo(
    () => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    [locale],
  );
  useEffect(() => {
    const timer = window.setInterval(() => setTime(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <time className="status-clock">{clock.format(time)}</time>;
}

export function StatusBar(): React.ReactElement {
  const t = useTranslation();
  const draftTime = useDraftTime();
  const doc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId));
  const draftStatus = useAppStore((s) => doc && s.draftStatus[doc.id]);
  const draftCurrent = useAppStore((s) => !!doc && s.draftIsCurrent(doc));
  const retryDraft = useAppStore((s) => s.retryDraft);
  const loadRecovery = useAppStore((s) => s.loadRecovery);
  const nativeDrafts = draftsSupported();
  const keepDrafts = useAppStore((s) => s.prefs.keepDrafts);
  const checkpoint =
    typeof draftStatus?.savedAtMs === 'number'
      ? t('draftSavedAt', { time: draftTime.format(draftStatus.savedAtMs) })
      : '';
  const draftDetails =
    keepDrafts &&
    doc &&
    isDirty(doc) &&
    isTextDocument(doc) &&
    !doc.file?.path.startsWith('virtual:')
      ? draftCurrent
        ? checkpoint
        : [checkpoint, t('draftPending')].filter(Boolean).join(' · ')
      : checkpoint;
  const hasWorkspace = useAppStore((s) => s.workspaceDir !== null);
  const explorerVisible = useAppStore((s) => s.explorerVisible);
  const runMenuAction = useAppStore((s) => s.runMenuAction);
  const theme = useAppStore((s) => s.prefs.theme);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const sidebarLabel = hasWorkspace && explorerVisible ? t('hideSidebar') : t('showSidebar');
  const details = doc
    ? [
        doc.kind === 'image' ? t('image') : KIND_LABEL[doc.kind],
        isTextDocument(doc) && !doc.paged ? 'UTF-8' : null,
        isTextDocument(doc) && !doc.paged ? doc.eol.toUpperCase() : null,
        isTextDocument(doc) && !doc.paged ? (isDirty(doc) ? t('unsavedStatus') : t('saved')) : null,
        isTextDocument(doc) && doc.mixedEol ? t('mixedLineEndingsStatus') : null,
        doc.kind === 'pdf' || (doc.kind === 'image' && !doc.fitToWindow)
          ? `${Math.round(doc.zoom * 100)}%`
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : t('noDocument');

  return (
    <footer className="status-bar" data-testid="status-bar">
      <button
        type="button"
        className="icon-button"
        aria-label={sidebarLabel}
        title={`${sidebarLabel} (${isMac ? '⌘⇧E' : 'Ctrl+Shift+E'})`}
        aria-keyshortcuts={hasWorkspace ? `${isMac ? 'Meta' : 'Control'}+Shift+E` : undefined}
        aria-expanded={hasWorkspace && explorerVisible}
        aria-controls={hasWorkspace ? 'workspace-explorer' : undefined}
        disabled={!hasWorkspace}
        onClick={() => void runMenuAction('toggle-sidebar')}
      >
        <svg
          viewBox="0 0 24 24"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <rect x="2" y="3" width="20" height="18" rx="3" />
          <path d="M9 3v18" />
        </svg>
      </button>
      <div className="status-right">
        <span className="status-document" title={details}>
          {details}
        </span>
        {nativeDrafts && (
          <>
            {doc && draftStatus?.error && (keepDrafts || !isDirty(doc)) ? (
              <button
                type="button"
                className="status-drafts error-text"
                title={[draftStatus.error, checkpoint].filter(Boolean).join(' · ')}
                onClick={() => retryDraft(doc.id)}
              >
                {t('draftRetry')}
              </button>
            ) : draftDetails ? (
              <span className="status-document" title={draftDetails}>
                {draftDetails}
              </span>
            ) : null}
            <button
              type="button"
              className="status-drafts"
              onClick={(event) => {
                event.currentTarget.focus();
                void loadRecovery('always');
              }}
            >
              {t('draftLocal')}
            </button>
          </>
        )}
        <Clock />
        <ThemePicker
          variant="status"
          value={theme}
          onChange={(next) => updatePrefs({ theme: next })}
        />
      </div>
    </footer>
  );
}
