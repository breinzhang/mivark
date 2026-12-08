import { useId, useLayoutEffect, useRef, useState } from 'react';
import { updateLocksEditing, useAppStore } from '../documents/store';
import type { MessageKey } from '../shared/i18n/messages';
import { useTranslation } from '../shared/i18n/react';
import {
  UPDATE_SOURCES,
  type InstallChannel,
  type UpdateConfigSnapshot,
  type UpdateSource,
} from '../shared/types';

export const updateSourceLabels = {
  npmMirror: 'updateMirrorSource',
  npm: 'updateNpmSource',
  custom: 'updateCustomSource',
  github: 'updateGitHubSource',
} satisfies Record<UpdateSource, MessageKey>;

const channelHints = {
  npmCache: 'updateNpmInstallHint',
  npmPortable: 'updateNpmInstallHint',
  windowsPortable: 'updateSetupHint',
  readOnlyApp: 'updateApplicationsHint',
  windowsOtherInstall: 'updateSystemInstallHint',
} satisfies Record<Exclude<InstallChannel, 'installed'>, MessageKey>;

export function UpdateSettings(): React.ReactElement {
  const t = useTranslation();
  const config = useAppStore((state) => state.updateConfig);
  const error = useAppStore((state) => state.updateConfigError);
  const retry = useAppStore((state) => state.retryUpdateConfig);
  if (!config) {
    return (
      <fieldset className="settings-section">
        <legend>{t('softwareUpdates')}</legend>
        <div role="status">
          <p className="settings-hint">
            {error ? t('updateConfigInitFailed', { error }) : t('updateConfigWaiting')}
          </p>
        </div>
        {error && (
          <button type="button" className="settings-control" onClick={() => void retry()}>
            {t('retry')}
          </button>
        )}
      </fieldset>
    );
  }
  return (
    <UpdateSourceForm
      key={JSON.stringify([config.source, config.customRegistry])}
      config={config}
    />
  );
}

function UpdateSourceForm({ config }: { config: UpdateConfigSnapshot }): React.ReactElement {
  const t = useTranslation();
  const state = useAppStore((store) => store.appUpdate);
  const saveConfig = useAppStore((store) => store.saveUpdateConfig);
  const check = useAppStore((store) => store.checkForUpdate);
  const [source, setSource] = useState(config.source);
  const [registry, setRegistry] = useState(config.customRegistry ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (invalid) input.current?.focus();
  }, [invalid]);
  const errorId = useId();
  const autoUpdateId = useId();
  const sourceId = useId();
  const registryId = useId();
  const locked = updateLocksEditing(state);
  const usable = !state.channel || state.channel === 'installed';
  const sourceLabel = state.source ? t(updateSourceLabels[state.source]) : null;
  const resultKeys = {
    latest: 'updateLatest',
    unconfirmed: 'updateUnconfirmed',
    failed: 'updateCheckError',
    notConfigured: 'updateNotConfigured',
  } as const;
  const changed =
    source !== config.source || (source === 'custom' && registry.trim() !== config.customRegistry);
  const result = state.result
    ? state.result === 'failed' && state.error
      ? t('updateCheckFailed', { error: state.error })
      : t(resultKeys[state.result])
    : state.error && state.status === 'ready'
      ? t('updateInstallFailed', { error: state.error })
      : '';
  const activity =
    state.status === 'checking'
      ? t('updateChecking')
      : state.status === 'downloading'
        ? t('updateDownloading')
        : state.status === 'verifying'
          ? t('updateVerifying')
          : state.status === 'ready'
            ? t('updateVerified')
            : '';

  const save = async (next: UpdateConfigSnapshot) => {
    if (saving || locked) return;
    setSaving(true);
    setError(null);
    try {
      await saveConfig(next);
    } catch (failure) {
      setError(t('updateConfigSaveFailed', { error: String(failure) }));
    } finally {
      setSaving(false);
    }
  };

  function applyRegistry() {
    if (source === 'custom') {
      try {
        const url = new URL(registry.trim());
        if (
          url.protocol !== 'https:' ||
          !url.hostname ||
          url.username ||
          url.password ||
          registry.includes('?') ||
          registry.includes('#') ||
          registry.trim().split('/')[2]?.includes('@')
        )
          throw new Error();
      } catch {
        setInvalid(true);
        setError(t('updateRegistryInvalid'));
        return;
      }
    }
    setInvalid(false);
    void save({
      ...config,
      source,
      customRegistry: source === 'custom' ? registry.trim() : config.customRegistry,
    });
  }

  return (
    <fieldset className="settings-section">
      <legend>{t('softwareUpdates')}</legend>
      <div className="settings-group">
        <label className="settings-row" htmlFor={autoUpdateId}>
          {t('autoUpdate')}
          <input
            id={autoUpdateId}
            className="settings-switch"
            type="checkbox"
            {...{ switch: '' }}
            role="switch"
            checked={config.autoCheck}
            disabled={saving || locked}
            onChange={(event) => void save({ ...config, autoCheck: event.target.checked })}
          />
        </label>
        <div className="settings-row">
          <label htmlFor={sourceId}>{t('updateSource')}</label>
          <select
            id={sourceId}
            className="settings-control"
            value={source}
            disabled={saving || locked}
            onChange={(event) => {
              setInvalid(false);
              setError(null);
              setSource(event.target.value as UpdateSource);
            }}
          >
            {UPDATE_SOURCES.map((item) => (
              <option key={item} value={item}>
                {t(updateSourceLabels[item])}
              </option>
            ))}
          </select>
        </div>
        {source === 'custom' && (
          <label className="settings-row" htmlFor={registryId}>
            <span>{t('updateRegistryUrl')}</span>
            <input
              id={registryId}
              ref={input}
              type="url"
              className="settings-control"
              aria-invalid={invalid}
              aria-describedby={invalid ? errorId : undefined}
              placeholder="https://mirror.example.com/npm/"
              disabled={saving || locked}
              value={registry}
              onChange={(event) => {
                setRegistry(event.target.value);
                setInvalid(false);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && changed) {
                  event.preventDefault();
                  applyRegistry();
                }
              }}
            />
          </label>
        )}
        <div className="settings-row settings-update-actions">
          <button
            type="button"
            className="settings-control"
            disabled={!usable || saving || locked}
            onClick={() => void check(true)}
          >
            {t('updateCheckNow')}
          </button>
          <button
            type="button"
            className="settings-control"
            disabled={!changed || saving || locked}
            onClick={applyRegistry}
          >
            {t('updateApplySource')}
          </button>
        </div>
      </div>
      {!usable && state.channel && state.channel !== 'installed' ? (
        <p className="settings-hint">{t(channelHints[state.channel])}</p>
      ) : null}
      <div role="status">
        {sourceLabel && (
          <p className="settings-hint">
            {t(state.fallback ? 'updateFallback' : 'updateUsingSource', { source: sourceLabel })}
          </p>
        )}
        {activity && <p className="settings-hint">{activity}</p>}
        {result && (
          <p className="settings-hint" title={state.error ?? undefined}>
            {result}
          </p>
        )}
      </div>
      <div id={errorId} role="alert">
        {error && <p className="settings-hint">{error}</p>}
      </div>
    </fieldset>
  );
}
