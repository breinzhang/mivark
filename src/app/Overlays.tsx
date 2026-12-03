import { useEffect, useId, useState } from 'react';
import { version } from '../../package.json';
import { describeGuardBanner } from '../documents/model';
import { useAppStore } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';
import { DiskConflict } from './DiskConflict';
import { QuickOpen } from './QuickOpen';

export function Modals(): React.ReactElement | null {
  const t = useTranslation();
  const modal = useAppStore((s) => s.modal);
  const docs = useAppStore((s) => s.docs);
  const resolve = useAppStore((s) => s.resolveModal);
  const overwriteTitleId = useId();
  const overwritePathId = useId();
  const overwriteMessageId = useId();
  const [overwriting, setOverwriting] = useState(false);

  useEffect(() => {
    if (!modal || modal.kind === 'conflict' || modal.kind === 'quick-open') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void resolve('cancel');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modal, resolve]);

  if (!modal) return null;
  if (modal.kind === 'quick-open') return <QuickOpen modal={modal} />;
  const doc = docs.find((d) => d.id === modal.docId);
  if (modal.kind === 'conflict') return <DiskConflict key={modal.docId} modal={modal} doc={doc} />;
  const title = doc?.file?.displayName ?? t('untitled');
  const overwrite = modal.kind === 'overwrite';
  const confirmOverwrite = async () => {
    if (overwriting || useAppStore.getState().modal !== modal) return;
    setOverwriting(true);
    try {
      await resolve('overwrite');
    } finally {
      setOverwriting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      data-testid={`modal-${modal.kind}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={overwrite ? overwriteTitleId : undefined}
      aria-describedby={overwrite ? overwritePathId + ' ' + overwriteMessageId : undefined}
    >
      <div className="modal" key={overwrite ? modal.targetToken : undefined}>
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
        {overwrite ? (
          <>
            <h2 id={overwriteTitleId}>
              {t(modal.targetToken ? 'targetExists' : 'saveAsTargetUnavailable')}
            </h2>
            <p className="modal-path" id={overwritePathId}>
              {modal.targetPath}
            </p>
            <p id={overwriteMessageId} role="status">
              {t(
                overwriting
                  ? 'saveAsChecking'
                  : (modal.message ??
                      (modal.targetToken ? 'confirmOverwrite' : 'saveAsChooseAnotherTarget')),
              )}
            </p>
            <div className="modal-actions">
              {modal.targetToken ? (
                <button
                  type="button"
                  className="btn-danger"
                  data-testid="modal-overwrite"
                  disabled={overwriting}
                  onClick={(event) => {
                    if (event.detail <= 1) void confirmOverwrite();
                  }}
                >
                  {t('overwrite')}
                </button>
              ) : null}
              <button
                type="button"
                data-testid="modal-cancel"
                aria-disabled={overwriting}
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
