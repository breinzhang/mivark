import { describeGuardBanner } from '../documents/model';
import { useTranslation } from '../shared/i18n/react';
import { useEffect } from 'react';
import { version } from '../../package.json';
import { useAppStore } from '../documents/store';

export function Modals(): React.ReactElement | null {
  const t = useTranslation();
  const modal = useAppStore((s) => s.modal);
  const docs = useAppStore((s) => s.docs);
  const resolve = useAppStore((s) => s.resolveModal);

  useEffect(() => {
    if (!modal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void resolve('cancel');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modal, resolve]);

  if (!modal) return null;
  const doc = docs.find((d) => d.id === modal.docId);
  const title = doc?.file?.displayName ?? t('untitled');

  return (
    <div
      className="modal-backdrop"
      data-testid={`modal-${modal.kind}`}
      role="dialog"
      aria-modal="true"
    >
      <div className="modal">
        {modal.kind === 'about' ? (
          <>
            <h2>{t('about')}</h2>
            <p>Mivark {version}</p>
            <p>{t('aboutDescription')}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                {t('ok')}
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'open-folder-window' ? (
          <>
            <h2>{t('openFolder')}</h2>
            <p className="modal-path">{modal.targetPath}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-primary"
                onClick={() => void resolve('currentWindow')}
              >
                {t('openHere')}
              </button>
              <button type="button" onClick={() => void resolve('newWindow')}>
                {t('openNewWindow')}
              </button>
              <button type="button" onClick={() => void resolve('cancel')} autoFocus>
                {t('cancel')}
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'confirm-folder' ? (
          <>
            <h2>{t('confirmFolderChange')}</h2>
            <p>{t('confirmFolderDescription')}</p>
            <div className="modal-actions">
              <button type="button" className="btn-primary" onClick={() => void resolve('save')}>
                {t('saveAndSwitch')}
              </button>
              <button type="button" className="btn-danger" onClick={() => void resolve('discard')}>
                {t('discardAndSwitch')}
              </button>
              <button type="button" onClick={() => void resolve('cancel')} autoFocus>
                {t('cancel')}
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'confirm-close' ? (
          <>
            <h2>{t('confirmClose', { title })}</h2>
            <p>{t('unsavedDocument')}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-primary"
                data-testid="modal-save"
                onClick={() => void resolve('save')}
              >
                {t('saveAndClose')}
              </button>
              <button
                type="button"
                className="btn-danger"
                data-testid="modal-discard"
                onClick={() => void resolve('discard')}
              >
                {t('discardChanges')}
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                {t('cancel')}
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'confirm-quit' ? (
          <>
            <h2>{t('unsavedChanges')}</h2>
            <p>{t('confirmWindowDescription')}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-primary"
                data-testid="modal-save"
                onClick={() => void resolve('save')}
              >
                {t('saveAllAndClose')}
              </button>
              <button
                type="button"
                className="btn-danger"
                data-testid="modal-discard"
                onClick={() => void resolve('discard')}
              >
                {t('discardAndClose')}
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                {t('cancel')}
              </button>
            </div>
          </>
        ) : null}
        {modal.kind === 'overwrite' ? (
          <>
            <h2>{t('targetExists')}</h2>
            <p>{t('confirmOverwrite', { title })}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn-danger"
                data-testid="modal-overwrite"
                onClick={() => void resolve('overwrite')}
              >
                {t('overwrite')}
              </button>
              <button
                type="button"
                data-testid="modal-cancel"
                onClick={() => void resolve('cancel')}
                autoFocus
              >
                {t('cancel')}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function Toasts(): React.ReactElement {
  const t = useTranslation();
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);
  useEffect(() => {
    if (toasts.length === 0) return;
    const timers = toasts.map((t) => setTimeout(() => dismiss(t.id), 6000));
    return () => timers.forEach(clearTimeout);
  }, [toasts, dismiss]);
  return (
    <div className="toast-area" data-testid="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className="toast">
          <span>{toast.text}</span>
          <button
            type="button"
            aria-label={t('dismissNotification')}
            onClick={() => dismiss(toast.id)}
          >
            <svg
              width="14"
              height="14"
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
        </div>
      ))}
    </div>
  );
}

export function GuardBanner(): React.ReactElement | null {
  const t = useTranslation();
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const doc = docs.find((d) => d.id === activeId);
  if (!doc?.guardBanner) return null;
  return (
    <div className="guard-banner" data-testid="guard-banner" role="alert">
      {describeGuardBanner(doc, t)}
    </div>
  );
}
