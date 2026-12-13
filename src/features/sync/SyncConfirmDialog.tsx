import { useId, useSyncExternalStore, useState } from 'react';
import { Dialog } from '../../app/Dialog';
import { useAppStore } from '../../documents/store';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi } from './syncApi';
import { shouldShowConfirm, useSyncStore } from './syncStore';

function subscribeFocus(notify: () => void) {
  window.addEventListener('focus', notify);
  window.addEventListener('blur', notify);
  return () => {
    window.removeEventListener('focus', notify);
    window.removeEventListener('blur', notify);
  };
}

export function SyncConfirmDialog() {
  const t = useTranslation();
  const heading = useId();
  const root = useAppStore((s) => s.workspaceDir);
  const request = useSyncStore((s) => s.pendingConfirm);
  const source = useSyncStore((s) =>
    s.config?.sources.find((item) => item.id === request?.sourceId),
  );
  const [busy, setBusy] = useState(false);
  const visible = useSyncExternalStore(subscribeFocus, () => shouldShowConfirm(request, root));
  if (!request || !visible) return null;
  const { jobId, deleteLocal, deleteRemote } = request;
  async function answer(accept: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await syncApi.confirm(jobId, accept);
      if (useSyncStore.getState().pendingConfirm?.jobId === jobId)
        useSyncStore.getState().clearConfirm();
    } catch {
      useAppStore.getState().pushToast(t('syncFailed'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog className="modal sync-confirm" labelledBy={heading} dismiss={() => void answer(false)}>
      <h1 id={heading}>{t('syncConfirmTitle')}</h1>
      <p>
        {request.root} · {source?.name ?? request.sourceId}
      </p>
      <div className="sync-columns">
        {(
          [
            ['syncLocalDelete', deleteLocal],
            ['syncRemoteDelete', deleteRemote],
          ] as const
        ).map(([key, paths]) => (
          <section key={key}>
            <strong>
              {t(key)} ({paths.length})
            </strong>
            <ul>
              {paths.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <div className="modal-actions sync-actions">
        <button data-dialog-autofocus disabled={busy} onClick={() => void answer(false)}>
          {t('syncCancel')}
        </button>
        <button disabled={busy} onClick={() => void answer(true)}>
          {t('syncContinue')}
        </button>
      </div>
    </Dialog>
  );
}
