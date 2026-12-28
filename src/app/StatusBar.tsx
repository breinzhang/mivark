import { SyncStatus } from '../features/sync/SyncStatus';
import { useLocale, useTranslation } from '../shared/i18n/react';
import { useEffect, useMemo, useState } from 'react';
import { SETTINGS_TAB_ID, useAppStore } from '../documents/store';
import { isDirty, isTextDocument } from '../documents/model';
import { isMac } from '../shared/fileActions';
import { textFileTypeForPath } from '../shared/textFileTypes';
import { ThemePicker } from './ThemePicker';
import { UpdateStatus } from './UpdateStatus';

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
  const activeId = useAppStore((s) => s.activeId);
  const doc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId));
  const settingsActive = activeId === SETTINGS_TAB_ID;
  const hasExplorer = useAppStore((s) => s.workspaceDir !== null || s.explorerReveal !== null);
  const explorerVisible = useAppStore((s) => s.explorerVisible);
  const runMenuAction = useAppStore((s) => s.runMenuAction);
  const theme = useAppStore((s) => s.prefs.theme);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const sidebarLabel = hasExplorer && explorerVisible ? t('hideSidebar') : t('showSidebar');
  const details = settingsActive
    ? t('settings')
    : doc
      ? [
          doc.kind === 'text'
            ? (textFileTypeForPath(doc.file?.path ?? '')?.language ?? t('plainText'))
            : doc.kind === 'image'
              ? t('image')
              : KIND_LABEL[doc.kind],
          isTextDocument(doc) && !doc.paged ? 'UTF-8' : null,
          isTextDocument(doc) && !doc.paged ? doc.eol.toUpperCase() : null,
          isTextDocument(doc) && !doc.paged
            ? isDirty(doc)
              ? t('unsavedStatus')
              : t('saved')
            : null,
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
      <div className="status-left">
        <button
          type="button"
          className={`icon-button${settingsActive ? ' active' : ''}`}
          data-testid="status-settings-button"
          aria-label={t('settings')}
          title={`${t('settings')} (${isMac ? '⌘,' : 'Ctrl+,'})`}
          aria-keyshortcuts={`${isMac ? 'Meta' : 'Control'}+,`}
          aria-current={settingsActive ? 'page' : undefined}
          onClick={() => void runMenuAction('settings')}
        >
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 .99-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51.99H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={sidebarLabel}
          title={`${sidebarLabel} (${isMac ? '⌘⇧E' : 'Ctrl+Shift+E'})`}
          aria-keyshortcuts={hasExplorer ? `${isMac ? 'Meta' : 'Control'}+Shift+E` : undefined}
          aria-expanded={hasExplorer && explorerVisible}
          aria-controls={hasExplorer ? 'workspace-explorer' : undefined}
          disabled={!hasExplorer}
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
        <UpdateStatus />
      </div>
      <div className="status-right">
        <SyncStatus />
        <span className="status-document" title={details}>
          {details}
        </span>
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
