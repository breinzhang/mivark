import { useLocale, useTranslation } from '../shared/i18n/react';
import { useEffect, useId, useState } from 'react';
import { isAutoSaveCandidate } from '../documents/model';
import { useAppStore } from '../documents/store';
import { invoke } from '../shared/ipc';
import { setLocale } from '../shared/i18n/locale';
import { locales, type Locale } from '../shared/i18n/messages';
import { Dialog } from './Dialog';
import { PreferencePicker } from './PreferencePicker';
import { ThemePicker } from './ThemePicker';

export function Settings(): React.ReactElement | null {
  const t = useTranslation();
  const open = useAppStore((s) => s.settingsOpen && !s.modal);
  const heading = useId();
  const autoUpdateId = useId();
  const showHiddenFilesId = useId();
  const prefs = useAppStore((s) => s.prefs);
  const update = useAppStore((s) => s.updatePrefs);
  const [fonts, setFonts] = useState<string[]>([]);
  const [fontsUnavailable, setFontsUnavailable] = useState(false);
  const locale = useLocale();
  useEffect(() => {
    if (!open) return;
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
  }, [open]);
  if (!open) return null;
  const systemFonts = new Set([...fonts.filter((font) => font !== 'Geist'), prefs.fontFamily]);
  systemFonts.delete('');
  systemFonts.delete('Geist Mono');
  const dismiss = () => useAppStore.setState({ settingsOpen: false });
  return (
    <Dialog className="modal settings" labelledBy={heading} dismiss={dismiss}>
      <h1 id={heading}>{t('settings')}</h1>
      <div className="settings-group">
        <ThemePicker value={prefs.theme} onChange={(theme) => update({ theme })} />
        <PreferencePicker
          label={t('language')}
          value={locale}
          choices={(Object.entries(locales) as [Locale, string][]).map(([value, label]) => ({
            value,
            label,
            lang: value,
          }))}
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
      <fieldset className="settings-section">
        <legend>{t('softwareUpdates')}</legend>
        <div className="settings-group">
          <label className="settings-row" htmlFor={autoUpdateId}>
            {t('autoUpdate')}
            <input
              id={autoUpdateId}
              className="settings-switch"
              type="checkbox"
              {...{ switch: '' }}
              role="switch"
              checked={prefs.autoUpdate}
              onChange={(event) => update({ autoUpdate: event.target.checked })}
            />
          </label>
        </div>
      </fieldset>
      {fontsUnavailable ? <p className="muted settings-hint">{t('fontsUnavailable')}</p> : null}
      <p className="muted settings-hint">{t('preferencesHint')}</p>
      <div className="modal-actions">
        <button type="button" className="btn-primary" data-dialog-autofocus onClick={dismiss}>
          {t('done')}
        </button>
      </div>
    </Dialog>
  );
}

export function useDocumentPreferences(): void {
  const prefs = useAppStore((s) => s.prefs);
  const { autoSave, autoSaveDelay } = prefs;
  const docs = useAppStore((s) => s.docs);
  const modal = useAppStore((s) => s.modal);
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
    if (!autoSave || modal || !docs.some(isAutoSaveCandidate)) return;
    const timer = setTimeout(() => {
      const current = useAppStore.getState();
      // The store can change before React cleans up the previous timer.
      if (
        !current.prefs.autoSave ||
        current.prefs.autoSaveDelay !== autoSaveDelay ||
        current.modal ||
        current.docs !== docs
      )
        return;
      for (const doc of current.docs) {
        if (isAutoSaveCandidate(doc)) void current.save(doc.id, { automatic: true });
      }
    }, autoSaveDelay);
    return () => clearTimeout(timer);
  }, [docs, modal, autoSave, autoSaveDelay]);
}
