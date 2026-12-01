import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslation } from '../shared/i18n/react';
import { useAppStore } from '../documents/store';
import type { DraftEntry } from '../shared/types';

export function useDraftTime(): Intl.DateTimeFormat {
  const locale = useLocale();
  return useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'medium',
      }),
    [locale],
  );
}

export function DraftRecovery() {
  const open = useAppStore((state) => state.recoveryOpen && !state.modal && !state.settingsOpen);
  return open ? <RecoveryDialog /> : null;
}

function RecoveryDialog() {
  const t = useTranslation();
  const draftTime = useDraftTime();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const heading = useId();
  const entries = useAppStore((state) => state.recoveryEntries);
  const error = useAppStore((state) => state.recoveryError);
  const closeRecovery = useAppStore((state) => state.closeRecovery);
  const loadRecovery = useAppStore((state) => state.loadRecovery);
  const recover = useAppStore((state) => state.recoverDraft);
  const discard = useAppStore((state) => state.discardRecoveredDraft);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    close.current?.focus();
    return () => element?.close();
  }, []);

  async function choose(entry: DraftEntry, action: typeof recover) {
    if (busy) return;
    setBusy(true);
    try {
      await action(entry);
    } finally {
      setBusy(false);
      if (dialog.current?.open) close.current?.focus();
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal draft-recovery"
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) closeRecovery();
      }}
    >
      <h2 id={heading}>{t('draftRecoveryTitle')}</h2>
      <p role="status" className="error-text draft-recovery-error">
        {error}
      </p>
      {entries.length ? (
        <ul className="draft-recovery-list">
          {entries.map((entry) => {
            const name =
              entry.document?.file?.displayName ??
              t(entry.document ? 'draftUntitled' : 'draftUnreadable');
            const description = `${heading}-${entry.id}`;
            const time =
              entry.savedAtMs === null ? null : (
                <time dateTime={new Date(entry.savedAtMs).toISOString()}>
                  {draftTime.format(entry.savedAtMs)}
                </time>
              );
            return (
              <li key={entry.id}>
                <div className="draft-summary" id={description}>
                  <strong>{name}</strong>
                  {entry.document?.file && <small>{entry.document.file.path}</small>}
                  {time}
                </div>
                {entry.version !== null && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy}
                    aria-label={t('draftRecoverNamed', { name })}
                    aria-describedby={description}
                    onClick={() => void choose(entry, recover)}
                  >
                    {t('draftRecover')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn-danger"
                  disabled={busy}
                  aria-label={t('draftDiscardNamed', { name })}
                  aria-describedby={description}
                  onClick={() => void choose(entry, discard)}
                >
                  {t('draftDiscard')}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        !error && <p>{t('draftNone')}</p>
      )}
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={() => void loadRecovery('always')}>
          {t('draftRefresh')}
        </button>
        <button ref={close} type="button" disabled={busy} onClick={closeRecovery}>
          {t('close')}
        </button>
      </div>
    </dialog>
  );
}
