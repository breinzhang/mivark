import { useState } from 'react';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi, type SourceView } from './syncApi';
import { useSyncStore } from './syncStore';
import { SourceForm } from './SourceForm';
import { SyncRules } from './SyncRules';
import './sync.css';

export function SyncSettings() {
  const t = useTranslation();
  const config = useSyncStore((s) => s.config);
  const refresh = useSyncStore((s) => s.refreshConfig);
  const unavailable = useSyncStore((s) => !s.config && s.error);
  const [editing, edit] = useState<SourceView | null | 'new'>(null);
  const [deleting, ask] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, fail] = useState(false);
  async function change(action: () => Promise<void>) {
    setBusy(true);
    fail(false);
    try {
      await action();
      ask(null);
      await refresh();
    } catch {
      fail(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset className="settings-section" disabled={busy}>
      <legend>{t('syncTitle')}</legend>
      <p className="settings-hint">{t('syncPrivacy')}</p>
      {(unavailable || failed) && (
        <p role="alert">
          {t('syncFailed')}{' '}
          <button
            onClick={() => {
              fail(false);
              void refresh();
            }}
          >
            {t('retry')}
          </button>
        </p>
      )}
      {editing ? (
        <SourceForm source={editing === 'new' ? null : editing} close={() => edit(null)} />
      ) : (
        <>
          {config?.sources
            .filter((source) => source.kind !== 'gdrive')
            .map((source) => (
              <div className="sync-source" key={source.id}>
                <strong>{source.name}</strong> · {t(source.kind === 's3' ? 'syncS3' : 'syncWebdav')}{' '}
                · {source.id === config.defaultSourceId && <>{t('syncDefault')} · </>}
                {t(source.hasSecret ? 'syncStored' : 'syncMissing')}
                {deleting === source.id ? (
                  <>
                    <p>{t('syncDeleteHint')}</p>
                    <div className="sync-actions">
                      <button onClick={() => ask(null)}>{t('cancel')}</button>
                      <button onClick={() => void change(() => syncApi.deleteSource(source.id))}>
                        {t('syncDelete')}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="sync-actions">
                    <button
                      onClick={() => {
                        ask(null);
                        edit(source);
                      }}
                    >
                      {t('edit')}
                    </button>
                    {source.id !== config.defaultSourceId && (
                      <button
                        onClick={() => void change(() => syncApi.setDefaultSource(source.id))}
                      >
                        {t('syncSetDefault')}
                      </button>
                    )}
                    <button onClick={() => ask(source.id)}>{t('delete')}</button>
                  </div>
                )}
              </div>
            ))}
          <button
            className="settings-control"
            disabled={!config}
            onClick={() => {
              ask(null);
              edit('new');
            }}
          >
            {t('syncAdd')}
          </button>
        </>
      )}
      <SyncRules />
    </fieldset>
  );
}
