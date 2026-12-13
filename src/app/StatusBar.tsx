import { SyncStatus } from '../features/sync/SyncStatus';
import { useLocale, useTranslation } from '../shared/i18n/react';
import { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../documents/store';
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
  const doc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId));
  const hasExplorer = useAppStore((s) => s.workspaceDir !== null || s.explorerReveal !== null);
  const explorerVisible = useAppStore((s) => s.explorerVisible);
  const runMenuAction = useAppStore((s) => s.runMenuAction);
  const theme = useAppStore((s) => s.prefs.theme);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const sidebarLabel = hasExplorer && explorerVisible ? t('hideSidebar') : t('showSidebar');
  const details = doc
    ? [
        doc.kind === 'text'
          ? (textFileTypeForPath(doc.file?.path ?? '')?.language ?? t('plainText'))
          : doc.kind === 'image'
            ? t('image')
            : KIND_LABEL[doc.kind],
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
      <div className="status-left">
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
