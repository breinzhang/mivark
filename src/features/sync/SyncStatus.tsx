import { syncErrorText } from './syncMessages';
import { useState, useEffect, useRef } from 'react';
import { useTranslation } from '../../shared/i18n/react';
import { useAppStore } from '../../documents/store';
import { syncApi } from './syncApi';
import { useSyncStore } from './syncStore';
import { SyncIndicator } from './ProjectSyncMenu';

const reasons = {
  caseConflict: 'syncCase',
  tooLarge: 'syncLarge',
  invalidName: 'syncInvalid',
  localChanged: 'syncLocalChange',
  remoteChanged: 'syncRemoteChange',
  cancelled: 'syncCancelled',
  unreadable: 'syncUnreadable',
} as const;

export function SyncStatus() {
  const root = useAppStore((s) => s.workspaceDir);
  return root ? <Details key={root} root={root} /> : null;
}

function Details({ root }: { root: string }) {
  const t = useTranslation();
  const config = useSyncStore((s) => s.config);
  const status = useSyncStore((s) => s.statuses[root]);
  const last = status?.lastRun;
  const job = status?.jobId;
  const [open, toggle] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !panel.current?.contains(e.target)) toggle(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') toggle(false);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  const enabled = config?.projects.some((p) => p.enabled && p.root === root);
  if (!enabled && !job) return null;
  const source = config?.sources.find((s) => s.id === status?.sourceId);
  function failed() {
    useAppStore.getState().pushToast(t('syncFailed'));
  }
  return (
    <div ref={panel}>
      <button className="sync-trigger" aria-expanded={open} onClick={() => toggle(!open)}>
        <SyncIndicator root={root} />
      </button>
      {open && (
        <section className="sync-panel sync-details">
          <strong>{source?.name ?? t('syncTitle')}</strong>
          {status?.lastError && (
            <p role="alert">
              {status.state === 'authRequired'
                ? t('syncAccessDenied')
                : syncErrorText(t, status.lastError)}
            </p>
          )}
          {last && (
            <>
              <p>
                {t('syncStats', {
                  up: last.uploaded,
                  down: last.downloaded,
                  local: last.deletedLocal,
                  remote: last.deletedRemote,
                  over: last.overwritten.length,
                  skip: last.skipped.length,
                })}
              </p>
              {last.overwritten.length > 0 && (
                <>
                  <strong>{t('syncOverwritten')}</strong>
                  <ul>
                    {last.overwritten.map(({ path, winner, backupRelPath }) => (
                      <li key={path}>
                        <button
                          disabled={!backupRelPath}
                          onClick={() =>
                            void syncApi.revealBackups(root, backupRelPath).catch(failed)
                          }
                        >
                          {path}
                        </button>{' '}
                        {t(winner === 'local' ? 'syncLocalWins' : 'syncRemoteWins')}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {last.skipped.length > 0 && (
                <>
                  <strong>{t('syncSkipped')}</strong>
                  <ul>
                    {last.skipped.map(({ path, reason }, i) => (
                      <li key={i}>
                        {path} · {t(reasons[reason])}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {last.errors.length > 0 && (
                <>
                  <strong>{t('syncErrors')}</strong>
                  <ul>
                    {last.errors.map(({ path, message }, i) => (
                      <li key={i}>
                        {path} ·{' '}
                        {message.startsWith('remote storage')
                          ? syncErrorText(t, message)
                          : t('syncFileFailure')}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
          <div className="sync-actions">
            <button
              disabled={!enabled || !!job || (!config?.defaultSourceId && !source)}
              onClick={() =>
                void syncApi
                  .run(root, config?.defaultSourceId ?? source?.id ?? null, 'twoWay')
                  .catch(failed)
              }
            >
              {t('syncNow')}
            </button>
            {job && (
              <button onClick={() => void syncApi.cancel(job).catch(failed)}>
                {t('syncCancel')}
              </button>
            )}
            <button onClick={() => toggle(false)}>{t('close')}</button>
          </div>
        </section>
      )}
    </div>
  );
}
