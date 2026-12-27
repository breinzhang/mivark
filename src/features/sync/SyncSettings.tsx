import { useState } from 'react';
import { useAppStore } from '../../documents/store';
import { isPathWithin } from '../../shared/fileActions';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi, type SourceView } from './syncApi';
import { useSyncStore } from './syncStore';
import { SourceForm } from './SourceForm';
import { SyncRules } from './SyncRules';
import './sync.css';

export function SyncSettings() {
  const t = useTranslation();
  const config = useSyncStore((s) => s.config);
  const projects = useAppStore((s) => s.projects);
  const current = useAppStore((s) => s.workspaceDir);
  const bindings = config?.projects;
  const roots = [
    ...new Set([
      ...(current ? [current] : []),
      ...projects,
      ...(bindings ?? []).filter((p) => p.enabled).map((p) => p.root),
    ]),
  ];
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
      <section className="sync-folders">
        <strong>{t('syncFolders')}</strong>
        <p className="settings-hint">{t('syncFoldersHint')}</p>
        {roots.length > 0 && !config?.defaultSourceId && (
          <p className="settings-hint">{t('syncSetup')}</p>
        )}
        {roots.length > 0 && (
          <div className="settings-group">
            {roots.map((root) => {
              const binding = bindings?.find((p) => p.root === root);
              const ancestor = bindings?.find(
                (p) => p.enabled && p.root !== root && isPathWithin(root, p.root),
              );
              return (
                <label key={root} className="settings-row settings-checkbox">
                  <input
                    type="checkbox"
                    checked={!!binding?.enabled}
                    disabled={!binding?.enabled && !config?.defaultSourceId}
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      void change(async () => {
                        await syncApi.toggleProject(root, enabled, binding);
                      });
                    }}
                  />
                  <span>
                    {root}
                    {ancestor && (
                      <small className="sync-parent-hint">
                        {t('syncParentHint', { path: ancestor.root })}
                      </small>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </section>
      <SyncRules roots={roots} />
    </fieldset>
  );
}
