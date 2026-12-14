import { joinPath } from '../../shared/fileActions';
import { useState, useEffect } from 'react';
import { useLocale, useTranslation } from '../../shared/i18n/react';
import { invoke } from '../../shared/ipc';
import { useAppStore } from '../../documents/store';
import { syncApi, type PreviewResult, type SyncMode } from './syncApi';
import { useSyncStore } from './syncStore';

const labels = {
  idle: 'syncIdle',
  scanning: 'syncScanning',
  transferring: 'syncRunning',
  awaitingConfirm: 'syncWaiting',
  error: 'syncError',
  authRequired: 'syncAuth',
} as const;

export function SyncIndicator({ root, compact = false }: { root: string; compact?: boolean }) {
  const t = useTranslation();
  const locale = useLocale();
  const status = useSyncStore((s) => s.statuses[root]);
  const enabled = useSyncStore((s) => s.config?.projects.some((p) => p.root === root && p.enabled));
  const time = status?.lastRun?.finishedAtMs;
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!time) return;
    const timer = setInterval(() => tick(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [time]);
  const minutes = Math.max(0, Math.floor((now - (time ?? now)) / 60000));
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const age =
    minutes < 60
      ? relative.format(-minutes, 'minute')
      : minutes < 1440
        ? relative.format(-Math.floor(minutes / 60), 'hour')
        : relative.format(-Math.floor(minutes / 1440), 'day');
  const state = status?.state ?? 'idle';
  const active = state === 'transferring' || state === 'scanning';
  const label = t(!enabled && !time && state === 'idle' ? 'syncOff' : labels[state]);
  return (
    <span className="sync-indicator" data-state={state} title={label}>
      <span aria-hidden="true">
        {state === 'error' || state === 'authRequired'
          ? '⚠'
          : state === 'awaitingConfirm'
            ? '?'
            : '⇄'}
      </span>
      <span className={compact && state === 'idle' ? 'sr-only' : undefined}>{label}</span>
      {active && status && (
        <span>
          {status.progress.done}/{status.progress.total}
        </span>
      )}
      {time && (!active || compact) ? (
        <time dateTime={new Date(time).toISOString()}>{age}</time>
      ) : null}
    </span>
  );
}

export function ProjectSyncMenu({ root, name }: { root: string; name: string }) {
  const t = useTranslation();
  const config = useSyncStore((s) => s.config);
  const binding = config?.projects.find((p) => p.root === root);
  const others =
    config?.sources.filter((s) => s.kind !== 'gdrive' && s.id !== config.defaultSourceId) ?? [];
  const status = useSyncStore((s) => s.statuses[root]);
  const [open, toggle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!useSyncStore.getState().statuses[root]) void useSyncStore.getState().refreshStatus(root);
  }, [root]);
  async function act(action: () => Promise<unknown>, authorize = true) {
    setBusy(true);
    setError(null);
    setPreview(null);
    try {
      if (authorize) await invoke('authorize_paths', { paths: [root] });
      await action();
    } catch {
      setError(t('syncFailed'));
    } finally {
      setBusy(false);
    }
  }
  function run(mode: SyncMode, id: string | null = null) {
    if (status?.jobId) return;
    void act(() => syncApi.run(root, id, mode));
  }
  async function editIgnore() {
    const listing = await invoke('list_directory', {
      path: root,
      showHiddenFiles: true,
      revealChild: joinPath(root, '.mivarkignore'),
    });
    const file = listing.entries.find((e) => e.name === '.mivarkignore' && !e.isDir);
    if (!file) {
      setError(t('syncIgnoreMissing'));
      return;
    }
    await useAppStore.getState().openFromExplorer(file.path, true);
  }
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        className="sync-trigger"
        title={t('syncTitle')}
        onClick={() => toggle(!open)}
      >
        <SyncIndicator root={root} compact />
      </button>
      {open && (
        <fieldset className="sync-panel sync-menu" disabled={busy}>
          {!config?.defaultSourceId && <p>{t('syncSetup')}</p>}
          <button
            disabled={!binding?.enabled && !config?.defaultSourceId}
            onClick={() =>
              void act(
                () =>
                  syncApi.setProject(
                    root,
                    !binding?.enabled,
                    binding?.remoteName ?? name,
                    binding?.autoIntervalSec ?? 300,
                  ),
                !binding?.enabled,
              )
            }
          >
            {t(binding?.enabled ? 'syncDisable' : 'syncEnable')}
          </button>
          <button
            disabled={!config?.defaultSourceId || !!status?.jobId}
            onClick={() => run('twoWay')}
          >
            {t('syncNow')}
          </button>
          <button
            disabled={!config?.defaultSourceId || !!status?.jobId}
            onClick={() => run('uploadOnly')}
          >
            {t('syncUpload')}
          </button>
          <button
            disabled={!config?.defaultSourceId || !!status?.jobId}
            onClick={() => run('downloadOnly')}
          >
            {t('syncDownload')}
          </button>
          {others.length > 0 && (
            <details>
              <summary>{t('syncTo')}</summary>
              {others.map((source) => (
                <button
                  key={source.id}
                  disabled={!!status?.jobId}
                  onClick={() => run('twoWay', source.id)}
                >
                  {source.name}
                </button>
              ))}
            </details>
          )}
          <button onClick={() => void act(async () => setPreview(await syncApi.preview(root)))}>
            {t('syncPreview')}
          </button>
          <button onClick={() => void act(editIgnore)}>{t('syncIgnore')}</button>
          <button onClick={() => void act(() => syncApi.revealBackups(root), false)}>
            {t('syncBackups')}
          </button>
          {error && <p role="alert">{error}</p>}
          {preview && (
            <section>
              <p>
                {t('syncPreviewCount', { count: preview.fileCount, bytes: preview.totalBytes })}
              </p>
              {t('syncIgnored')}
              <ul>
                {preview.ignoredPaths.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            </section>
          )}
        </fieldset>
      )}
    </>
  );
}
