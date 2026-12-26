import { useId, useState } from 'react';
import { isFileError } from '../../shared/types';
import { Dialog } from '../../app/Dialog';
import { useAppStore } from '../../documents/store';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi } from './syncApi';
import { useSyncConfirmVisible, useSyncStore } from './syncStore';

export function SyncConfirmDialog() {
  const t = useTranslation();
  const heading = useId();
  const root = useAppStore((s) => s.workspaceDir);
  const request = useSyncStore((s) => s.pendingConfirm);
  const source = useSyncStore((s) =>
    s.config?.sources.find((item) => item.id === request?.sourceId),
  );
  const [busy, setBusy] = useState(false);
  const visible = useSyncConfirmVisible(root);
  if (!request || !visible) return null;
  const { jobId, deleteLocal, deleteRemote } = request;
  const requestRoot = request.root;
  async function answer(accept: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await syncApi.confirm(jobId, accept);
      useSyncStore.getState().clearConfirm(jobId);
    } catch (error) {
      if (!accept || (isFileError(error) && error.code === 'NOT_FOUND')) {
        useSyncStore.getState().clearConfirm(jobId);
        void useSyncStore.getState().refreshStatus(requestRoot);
      } else {
        useAppStore.getState().pushToast(t('syncFailed'));
      }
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
