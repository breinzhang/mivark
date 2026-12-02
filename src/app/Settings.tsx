import { useLocale, useTranslation } from '../shared/i18n/react';
import { useEffect, useId, useState } from 'react';
import { isDirty, isTextDocument } from '../documents/model';
import { useAppStore } from '../documents/store';
import { invoke } from '../shared/ipc';
import { setLocale } from '../shared/i18n/locale';
import { isLocale, locales } from '../shared/i18n/messages';
import { PreferencePicker } from './PreferencePicker';
import { ThemePicker } from './ThemePicker';

export function Settings(): React.ReactElement | null {
  const t = useTranslation();
  const open = useAppStore((s) => s.settingsOpen);
  const prefs = useAppStore((s) => s.prefs);
  const update = useAppStore((s) => s.updatePrefs);
  const [fonts, setFonts] = useState<string[]>([]);
  const [fontsUnavailable, setFontsUnavailable] = useState(false);
  const locale = useLocale();
  const languageId = useId();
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
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      onKeyDown={(e) => {
        if (e.key === 'Escape') useAppStore.setState({ settingsOpen: false });
      }}
    >
      <section className="modal settings">
        <h2 id="settings-title">{t('settings')}</h2>
        <ThemePicker value={prefs.theme} onChange={(theme) => update({ theme })} />
        <div className="settings-group">
          <div className="settings-row">
            <label htmlFor={languageId}>{t('language')}</label>
            <select
              className="settings-control"
              id={languageId}
              value={locale}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (isLocale(next)) setLocale(next);
              }}
            >
              {Object.entries(locales).map(([value, name]) => (
                <option key={value} value={value} lang={value}>
                  {name}
                </option>
              ))}
            </select>
          </div>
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
        </div>
        <fieldset className="settings-rich-tools">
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
        {fontsUnavailable ? <p className="muted settings-hint">{t('fontsUnavailable')}</p> : null}
        <p className="muted settings-hint">{t('preferencesHint')}</p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn-primary"
            autoFocus
            onClick={() => useAppStore.setState({ settingsOpen: false })}
          >
            {t('done')}
          </button>
        </div>
      </section>
    </div>
  );
}

export function useDocumentPreferences(): void {
  const prefs = useAppStore((s) => s.prefs);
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
    if (!prefs.autoSave || modal) return;
    const pending = docs.filter(
      (d) =>
        isTextDocument(d) &&
        d.file &&
        !d.file.path.startsWith('virtual:') &&
        !d.paged &&
        !d.externalChanged &&
        isDirty(d),
    );
    if (!pending.length) return;
    const timer = setTimeout(() => {
      const s = useAppStore.getState();
      if (s.modal) return;
      for (const d of pending) void s.save(d.id);
    }, prefs.autoSaveDelay);
    return () => clearTimeout(timer);
  }, [docs, modal, prefs.autoSave, prefs.autoSaveDelay]);
}
