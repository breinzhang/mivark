import { useEffect, useId, useState } from 'react';
import { version } from '../../package.json';
import { isAutoSaveCandidate } from '../documents/model';
import { updateLocksEditing, useAppStore, type SettingsSection } from '../documents/store';
import { SyncSettings } from '../features/sync/SyncSettings';
import { useSyncStore } from '../features/sync/syncStore';
import { isMac } from '../shared/fileActions';
import { setLocale } from '../shared/i18n/locale';
import { locales, type Locale, type MessageKey } from '../shared/i18n/messages';
import { useLocale, useTranslation } from '../shared/i18n/react';
import { invoke } from '../shared/ipc';
import { PreferencePicker } from './PreferencePicker';
import { ThemePicker } from './ThemePicker';
import { UpdateSettings } from './UpdateSettings';

const NAV_ITEMS: Array<{
  id: SettingsSection;
  label: MessageKey;
  icon: React.ReactNode;
}> = [
  {
    id: 'general',
    label: 'settingsNavGeneral',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <line x1="4" y1="6" x2="20" y2="6" />
        <line x1="4" y1="12" x2="20" y2="12" />
        <line x1="4" y1="18" x2="20" y2="18" />
        <circle cx="9" cy="6" r="2" fill="var(--bg-chrome)" />
        <circle cx="15" cy="12" r="2" fill="var(--bg-chrome)" />
        <circle cx="10" cy="18" r="2" fill="var(--bg-chrome)" />
      </svg>
    ),
  },
  {
    id: 'sync',
    label: 'settingsNavSync',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 0 1-15.4 6.4L3 16" />
        <path d="M3 12A9 9 0 0 1 18.4 5.6L21 8" />
        <path d="M3 21v-5h5M21 3v5h-5" />
      </svg>
    ),
  },
  {
    id: 'updates',
    label: 'settingsNavUpdates',
    icon: (
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3v12" />
        <path d="m7 10 5 5 5-5" />
        <path d="M5 21h14" />
      </svg>
    ),
  },
];

export function SettingsView(): React.ReactElement {
  const t = useTranslation();
  const locale = useLocale();
  const section = useAppStore((s) => s.settingsSection);
  const setSection = useAppStore((s) => s.setSettingsSection);
  const prefs = useAppStore((s) => s.prefs);
  const update = useAppStore((s) => s.updatePrefs);
  const updateReady = useAppStore((s) => s.appUpdate.status === 'ready');
  const enabledSyncCount = useSyncStore(
    (s) => s.config?.projects.filter((project) => project.enabled).length ?? 0,
  );
  const headingId = useId();
  const showHiddenFilesId = useId();
  const [fonts, setFonts] = useState<string[]>([]);
  const [fontsUnavailable, setFontsUnavailable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void invoke('list_system_fonts')
      .then((list) => {
        if (!cancelled) {
          setFonts(list);
          setFontsUnavailable(false);
        }
      })
      .catch(() => {
        if (!cancelled) setFontsUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const systemFonts = new Set([...fonts.filter((font) => font !== 'Geist'), prefs.fontFamily]);
  systemFonts.delete('');
  systemFonts.delete('Geist Mono');

  return (
    <div
      className="settings-page"
      data-testid="settings-page"
      role="region"
      aria-labelledby={headingId}
    >
      <div className="settings-shell">
        <aside className="settings-sidebar">
          <header className="settings-sidebar-header">
            <h1 id={headingId}>{t('settings')}</h1>
            <p className="settings-subtitle">{t('settingsSubtitle')}</p>
          </header>
          <nav className="settings-nav" aria-label={t('settings')}>
            {NAV_ITEMS.map((item) => {
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="settings-nav-item"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setSection(item.id)}
                >
                  <span className="settings-nav-icon">{item.icon}</span>
                  <span className="settings-nav-label">{t(item.label)}</span>
                  {item.id === 'sync' && enabledSyncCount > 0 ? (
                    <span className="settings-nav-badge">{enabledSyncCount}</span>
                  ) : null}
                  {item.id === 'updates' && updateReady ? (
                    <span className="settings-nav-dot" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </nav>
          <footer className="settings-sidebar-footer">
            <span>Mivark v{version}</span>
            <kbd>{isMac ? '⌘,' : 'Ctrl+,'}</kbd>
          </footer>
        </aside>

        <div className="settings-main">
          <div className="settings-content" data-section={section}>
            {section === 'general' ? (
              <>
                <header className="settings-pane-header">
                  <h2>{t('settingsNavGeneral')}</h2>
                  <p>{t('settingsNavGeneralDesc')}</p>
                </header>
                <div className="settings-group">
                  <ThemePicker value={prefs.theme} onChange={(theme) => update({ theme })} />
                  <PreferencePicker
                    label={t('language')}
                    value={locale}
                    choices={(Object.entries(locales) as [Locale, string][]).map(
                      ([value, label]) => ({
                        value,
                        label,
                        lang: value,
                      }),
                    )}
                    onChange={(next) => setLocale(next)}
                  />
                  <PreferencePicker
                    label={t('font')}
                    value={prefs.fontFamily}
                    choices={[
                      { value: '', label: t('defaultFont') },
                      { value: 'Geist Mono', label: t('monoFont') },
                      ...Array.from(systemFonts, (font) => ({ value: font, label: font })),
                    ]}
                    onChange={(fontFamily) => update({ fontFamily })}
                  />
                  <label className="settings-row">
                    <span>{t('fontSize')}</span>
                    <input
                      className="settings-control"
                      aria-label={t('fontSize')}
                      type="number"
                      min="10"
                      max="40"
                      value={prefs.fontSize}
                      onChange={(e) => update({ fontSize: Number(e.target.value) })}
                    />
                  </label>
                  <label className="settings-row settings-checkbox">
                    <input
                      type="checkbox"
                      checked={prefs.vimMode}
                      onChange={(e) => update({ vimMode: e.target.checked })}
                    />
                    {t('vimMode')}
                  </label>
                  <label className="settings-row settings-checkbox">
                    <input
                      type="checkbox"
                      checked={prefs.autoSave}
                      onChange={(e) => update({ autoSave: e.target.checked })}
                    />
                    {t('autoSave')}
                  </label>
                  <label className="settings-row">
                    <span>{t('autoSaveDelayMs')}</span>
                    <input
                      className="settings-control"
                      aria-label={t('autoSaveDelay')}
                      type="number"
                      min="500"
                      max="60000"
                      step="500"
                      value={prefs.autoSaveDelay}
                      onChange={(e) => update({ autoSaveDelay: Number(e.target.value) })}
                    />
                  </label>
                  <label className="settings-row settings-checkbox" htmlFor={showHiddenFilesId}>
                    <input
                      id={showHiddenFilesId}
                      type="checkbox"
                      checked={prefs.showHiddenFiles}
                      onChange={(event) => update({ showHiddenFiles: event.target.checked })}
                    />
                    {t('showHiddenFiles')}
                  </label>
                </div>
                <fieldset className="settings-section">
                  <legend>{t('richEditing')}</legend>
                  <div className="settings-group">
                    <label className="settings-row settings-checkbox">
                      <input
                        type="checkbox"
                        checked={prefs.showSelectionToolbar}
                        onChange={(e) => update({ showSelectionToolbar: e.target.checked })}
                      />
                      {t('selectionToolbar')}
                    </label>
                    <label className="settings-row settings-checkbox">
                      <input
                        type="checkbox"
                        checked={prefs.showBlockEditButtons}
                        onChange={(e) => update({ showBlockEditButtons: e.target.checked })}
                      />
                      {t('blockEditButtons')}
                    </label>
                  </div>
                </fieldset>
                {fontsUnavailable ? (
                  <p className="muted settings-hint">{t('fontsUnavailable')}</p>
                ) : null}
                <p className="muted settings-hint">{t('preferencesHint')}</p>
              </>
            ) : section === 'sync' ? (
              <>
                <header className="settings-pane-header">
                  <h2>{t('settingsNavSync')}</h2>
                  <p>{t('syncPrivacy')}</p>
                </header>
                <SyncSettings hideHeader />
              </>
            ) : (
              <>
                <header className="settings-pane-header">
                  <h2>{t('settingsNavUpdates')}</h2>
                  <p>{t('settingsNavUpdatesDesc')}</p>
                </header>
                <UpdateSettings />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function useDocumentPreferences(): void {
  const prefs = useAppStore((s) => s.prefs);
  const { autoSave, autoSaveDelay } = prefs;
  const docs = useAppStore((s) => s.docs);
  const modal = useAppStore((s) => s.modal);
  const updateLocked = useAppStore((s) => updateLocksEditing(s.appUpdate));
  useEffect(() => {
    const style = document.documentElement.style;
    style.setProperty('--document-font-size', `${prefs.fontSize}px`);
    style.setProperty(
      '--document-font',
      prefs.fontFamily ? `${JSON.stringify(prefs.fontFamily)}, var(--sans)` : 'var(--sans)',
    );
    style.setProperty(
      '--document-code-font',
      prefs.fontFamily ? `${JSON.stringify(prefs.fontFamily)}, var(--mono)` : 'var(--mono)',
    );
    style.setProperty(
      '--reading-width',
      prefs.maxReadingWidth > 0 ? `${prefs.maxReadingWidth}px` : '100%',
    );
  }, [prefs]);
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;
      if (!(event.target instanceof Element) || !event.target.closest('.content')) return;
      if (
        event.target.closest('.document-view[data-kind="image"], .document-view[data-kind="pdf"]')
      )
        return;
      event.preventDefault();
      const s = useAppStore.getState();
      s.updatePrefs({ fontSize: s.prefs.fontSize + (event.deltaY < 0 ? 1 : -1) });
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);
  useEffect(() => {
    if (!autoSave || modal || updateLocked || !docs.some(isAutoSaveCandidate)) return;
    const timer = setTimeout(() => {
      const current = useAppStore.getState();
      // The store can change before React cleans up the previous timer.
      if (
        !current.prefs.autoSave ||
        current.prefs.autoSaveDelay !== autoSaveDelay ||
        updateLocksEditing(current.appUpdate) ||
        current.modal ||
        current.docs !== docs
      )
        return;
      for (const doc of current.docs) {
        if (isAutoSaveCandidate(doc)) void current.save(doc.id, { automatic: true });
      }
    }, autoSaveDelay);
    return () => clearTimeout(timer);
  }, [docs, modal, updateLocked, autoSave, autoSaveDelay]);
}
