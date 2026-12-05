import { useEffect, useId, useState } from 'react';
import { version } from '../../package.json';
import { describeGuardBanner, type DocRecord } from '../documents/model';
import { useAppStore } from '../documents/store';
import { useTranslation } from '../shared/i18n/react';
import { Dialog } from './Dialog';
import { DiskConflict } from './DiskConflict';
import { QuickOpen } from './QuickOpen';

export function Modals(): React.ReactElement | null {
  const t = useTranslation();
  const modal = useAppStore((s) => s.modal);
  const docs = useAppStore((s) => s.docs);
  const resolve = useAppStore((s) => s.resolveModal);
  const heading = useId();
  const description = useId();
  const overwritePathId = useId();
  const [overwriting, setOverwriting] = useState(false);

  if (!modal || modal.kind === 'move-entry') return null;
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
    <Dialog
      key={JSON.stringify([modal.kind, modal.docId, modal.targetPath, modal.targetToken])}
      testId={`modal-${modal.kind}`}
      labelledBy={heading}
      describedBy={overwrite ? overwritePathId + ' ' + description : description}
      dismiss={() => void resolve('cancel')}
    >
      {modal.kind === 'about' ? (
        <>
          <h1 id={heading}>{t('about')}</h1>
          <p>Mivark {version}</p>
          <p id={description}>{t('aboutDescription')}</p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => void resolve('cancel')}
              data-dialog-autofocus
            >
              {t('ok')}
            </button>
          </div>
        </>
      ) : null}
      {modal.kind === 'open-folder-window' ? (
        <>
          <h1 id={heading}>{t('openFolder')}</h1>
          <p className="modal-path" id={description}>
            {modal.targetPath}
          </p>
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
            <button type="button" onClick={() => void resolve('cancel')} data-dialog-autofocus>
              {t('cancel')}
            </button>
          </div>
        </>
      ) : null}
      {modal.kind === 'confirm-folder' ? (
        <>
          <h1 id={heading}>{t('confirmFolderChange')}</h1>
          <p id={description}>{t('confirmFolderDescription')}</p>
          <div className="modal-actions">
            <button type="button" className="btn-primary" onClick={() => void resolve('save')}>
              {t('saveAndSwitch')}
            </button>
            <button type="button" className="btn-danger" onClick={() => void resolve('discard')}>
              {t('discardAndSwitch')}
            </button>
            <button type="button" onClick={() => void resolve('cancel')} data-dialog-autofocus>
              {t('cancel')}
            </button>
          </div>
        </>
      ) : null}
      {modal.kind === 'confirm-close' ? (
        <>
          <h1 id={heading}>{t('confirmClose', { title })}</h1>
          <p id={description}>{t('unsavedDocument')}</p>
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
              data-dialog-autofocus
            >
              {t('cancel')}
            </button>
          </div>
        </>
      ) : null}
      {overwrite ? (
        <>
          <h1 id={heading}>{t(modal.targetToken ? 'targetExists' : 'saveAsTargetUnavailable')}</h1>
          <p className="modal-path" id={overwritePathId}>
            {modal.targetPath}
          </p>
          <p id={description} role="status">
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
                aria-disabled={overwriting}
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
              data-dialog-autofocus
            >
              {t('cancel')}
            </button>
          </div>
        </>
      ) : null}
    </Dialog>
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

export function GuardBanner({
  doc: providedDoc,
}: {
  doc?: DocRecord | null;
} = {}): React.ReactElement | null {
  const t = useTranslation();
  const activeDoc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId) ?? null);
  const doc = providedDoc !== undefined ? providedDoc : activeDoc;
  if (!doc?.guardBanner) return null;
  return (
    <div className="guard-banner" data-testid="guard-banner" role="alert">
      {describeGuardBanner(doc, t)}
    </div>
  );
}
