import { t as currentTranslation } from '../shared/i18n/locale';
import { useTranslation } from '../shared/i18n/react';
import { useState } from 'react';
import { Projects } from './Projects';
import { useAppStore } from '../documents/store';
import { describeFileError } from '../shared/errors';
import { isFileError } from '../shared/types';

type Action = 'new' | 'new-json' | 'open' | 'open-folder';

function WelcomeIcon({ kind }: { kind: Action | 'recent' }): React.ReactElement {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === 'new' || kind === 'new-json' ? (
        <>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
          <path d="M14 3v6h6M9 15h6M12 12v6" />
        </>
      ) : kind === 'open-folder' ? (
        <path d="M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7h18" />
      ) : kind === 'recent' ? (
        <>
          <path d="M3 11a9 9 0 1 1 2.6 7.4M3 5v6h6" />
          <path d="M12 7v5l3 2" />
        </>
      ) : (
        <>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6" />
          <path d="M8 14h8M8 17h5" />
        </>
      )}
    </svg>
  );
}

export function Welcome(): React.ReactElement {
  const t = useTranslation();
  const recentFiles = useAppStore((s) => s.recentFiles);
  const recentFilesEnabled = useAppStore((s) => s.prefs.recentFilesEnabled);
  const runMenuAction = useAppStore((s) => s.runMenuAction);
  const openRecent = useAppStore((s) => s.openRecent);
  const clearRecentFiles = useAppStore((s) => s.clearRecentFiles);
  const [pending, setPending] = useState<string | null>(null);
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  const groups = recentFilesEnabled
    ? [
        { label: t('folder'), entries: recentFiles.filter((entry) => entry.directory).slice(0, 4) },
        { label: t('file'), entries: recentFiles.filter((entry) => !entry.directory).slice(0, 5) },
      ].filter((group) => group.entries.length)
    : [];

  const run = async (key: string, action: () => Promise<void>) => {
    if (pending !== null) return;
    setPending(key);
    try {
      await action();
    } catch (error) {
      useAppStore.getState().pushToast(
        currentTranslation('openFailed', {
          error: isFileError(error) ? describeFileError(error) : String(error),
        }),
      );
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="welcome-scroll">
      <section className="empty-state welcome" data-testid="empty-state" aria-label={t('welcome')}>
        <header className="welcome-header">
          <div className="welcome-mark" aria-hidden="true">
            <svg viewBox="0 0 64 64" width="52" height="52" fill="none">
              <defs>
                <linearGradient
                  id="mivark-mark-bg"
                  x1="0"
                  y1="0"
                  x2="64"
                  y2="64"
                  gradientUnits="userSpaceOnUse"
                >
                  <stop offset="0" stopColor="#0e2260" />
                  <stop offset="1" stopColor="#061238" />
                </linearGradient>
                <linearGradient id="mivark-mark-fold" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor="#2563eb" />
                  <stop offset="1" stopColor="#0f3ac4" />
                </linearGradient>
              </defs>
              <rect width="64" height="64" rx="14" fill="url(#mivark-mark-bg)" />
              <path d="M16 44V20l10 14-10 10Z" fill="url(#mivark-mark-fold)" />
              <path d="M48 44V20L38 34l10 10Z" fill="url(#mivark-mark-fold)" />
              <path
                d="M14 45V20c0-1.6 1.9-2.4 3.1-1.3L32 33.4l14.9-14.7c1.2-1.1 3.1-.3 3.1 1.3v25h-7.5V29.5L34.2 37.8a3.1 3.1 0 0 1-4.4 0L21.5 29.5V45H14Z"
                fill="#f8fafc"
              />
            </svg>
          </div>
          <h1>Mivark</h1>
          <p className="welcome-tagline">{t('welcomeTagline')}</p>
          <p className="welcome-description">{t('welcomeDescription')}</p>
        </header>
        <div className="welcome-columns">
          <section className="welcome-start" aria-labelledby="welcome-start-title">
            <h2 id="welcome-start-title">{t('getStarted')}</h2>
            {(
              [
                {
                  key: 'new',
                  label: t('newDocument'),
                  detail: t('newDocumentDetail'),
                  shortcut: `${modifier} N`,
                },
                {
                  key: 'open',
                  label: t('openFile'),
                  detail: t('openFileDetail'),
                  shortcut: `${modifier} O`,
                },
                { key: 'open-folder', label: t('openFolder'), detail: t('openFolderDetail') },
                { key: 'new-json', label: t('newJson'), detail: t('newJsonDetail') },
              ] as const
            ).map(({ key, label, detail, ...rest }) => (
              <button
                key={key}
                type="button"
                className={`welcome-action ${key === 'new' ? 'primary' : ''}`}
                disabled={pending !== null}
                aria-busy={pending === key}
                onClick={() => void run(key, () => runMenuAction(key))}
              >
                <span className="welcome-action-icon">
                  <WelcomeIcon kind={key} />
                </span>
                <span className="welcome-action-copy">
                  <strong>{pending === key ? t('opening') : label}</strong>
                  <span>{detail}</span>
                </span>
                {'shortcut' in rest ? <kbd>{rest.shortcut}</kbd> : null}
              </button>
            ))}
            <Projects pending={pending} run={run} />
          </section>
          <section className="welcome-recent" aria-labelledby="welcome-recent-title">
            <div className="welcome-section-heading">
              <h2 id="welcome-recent-title">{t('recent')}</h2>
              {groups.length ? (
                <button type="button" className="welcome-clear" onClick={clearRecentFiles}>
                  {t('clearRecent')}
                </button>
              ) : null}
            </div>
            {groups.length ? (
              groups.map(({ label, entries }) => (
                <div key={label} className="welcome-recent-group">
                  <h3>{label}</h3>
                  <ul className="welcome-recent-list">
                    {entries.map((entry) => {
                      const { path, directory } = entry;
                      const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
                      const parent = path.slice(0, path.lastIndexOf(name));
                      return (
                        <li key={path}>
                          <button
                            type="button"
                            className="welcome-recent-file"
                            title={path}
                            disabled={pending !== null}
                            aria-busy={pending === path}
                            onClick={() => void run(path, () => openRecent(entry))}
                          >
                            <WelcomeIcon kind={directory ? 'open-folder' : 'open'} />
                            <span>
                              <strong>{pending === path ? t('opening') : name}</strong>
                              <small>{parent}</small>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))
            ) : (
              <div className="welcome-recent-empty">
                <WelcomeIcon kind="recent" />
                <p>{recentFilesEnabled ? t('noRecent') : t('recentDisabled')}</p>
                <span>{recentFilesEnabled ? t('recentEmptyHint') : t('recentDisabledHint')}</span>
              </div>
            )}
          </section>
        </div>
        <footer className="welcome-footer">
          {t('dropFilesHint')}
          <span>{t('localOnly')}</span>
        </footer>
      </section>
    </div>
  );
}
