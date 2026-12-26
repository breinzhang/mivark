import { stepText } from './syncMessages';
import { useState, useRef } from 'react';
import { useTranslation } from '../../shared/i18n/react';
import {
  syncApi,
  type SourceView,
  type SourceInput,
  type S3Preset,
  type S3Settings,
  type TestReport,
  type WebdavSettings,
  type WebdavPreset,
} from './syncApi';
import { useSyncStore } from './syncStore';

const aws: S3Settings = {
  preset: 'aws',
  endpoint: 'https://s3.amazonaws.com',
  region: 'us-east-1',
  bucket: '',
  accessKeyId: '',
  pathStyle: false,
};

function davPreset(preset: WebdavPreset, username: string): WebdavSettings {
  const nutstore = preset === 'nutstore';
  return {
    preset,
    username,
    endpoint: nutstore ? 'https://dav.jianguoyun.com/dav/' : '',
    allowInsecureHttp: false,
    disableDepthInfinity: nutstore,
    maxRequestsPerMinute: nutstore ? 20 : null,
  };
}

export function SourceForm({ source, close }: { source: SourceView | null; close: () => void }) {
  const t = useTranslation();
  const secret = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(source?.name ?? '');
  const [root, setRoot] = useState(source?.root ?? '');
  const [kind, setKind] = useState(source?.kind === 'webdav' ? 'webdav' : 's3');
  const [dav, setDav] = useState(source?.webdav ?? davPreset('generic', ''));
  const isDav = kind === 'webdav';
  const [s3, setS3] = useState(source?.s3 ?? aws);
  const [account, setAccount] = useState(
    source?.s3?.preset === 'cloudflareR2' ? (source.s3.endpoint.split('.')[0]?.slice(8) ?? '') : '',
  );
  const [report, setReport] = useState<TestReport | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [failed, fail] = useState(false);
  const r2 = s3.preset === 'cloudflareR2';
  function preset(next: S3Preset) {
    setS3({
      ...s3,
      preset: next,
      pathStyle: false,
      endpoint: next === 'aws' ? aws.endpoint : '',
      region: next === 'cloudflareR2' ? 'auto' : aws.region,
    });
    setAccount('');
  }
  async function submit(action: 'save' | 'test') {
    if (!name.trim()) {
      fail(true);
      return;
    }
    const input: SourceInput = {
      id: source?.id ?? '',
      name: name.trim(),
      root: root.trim(),
      kind: isDav ? 'webdav' : 's3',
      s3: isDav ? null : s3,
      webdav: isDav ? dav : null,
      gdrive: null,
      capabilities: report?.ok ? report.capabilities : null,
    };
    setBusy(action);
    fail(false);
    try {
      if (action === 'test') {
        setReport(null);
        setReport(await syncApi.testSource(input, secret.current?.value || null));
        return;
      }
      await syncApi.saveSource(input, secret.current?.value || null);
      await useSyncStore.getState().refreshConfig();
      close();
    } catch {
      fail(true);
    } finally {
      setBusy(null);
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit('save');
      }}
    >
      <fieldset className="sync-form" disabled={!!busy}>
        <label>
          {t('syncSourceType')}
          <select
            className="settings-control"
            disabled={!!source}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
              setReport(null);
              fail(false);
            }}
          >
            <option value="s3">{t('syncS3')}</option>
            <option value="webdav">{t('syncWebdav')}</option>
          </select>
        </label>
        <label>
          {t('syncName')}
          <input
            className="settings-control"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div
          onChange={() => {
            setReport(null);
            fail(false);
          }}
        >
          {isDav ? (
            <>
              <label>
                {t('syncPreset')}
                <select
                  className="settings-control"
                  value={dav.preset}
                  onChange={(e) => setDav(davPreset(e.target.value as WebdavPreset, dav.username))}
                >
                  <option value="generic">{t('syncGeneric')}</option>
                  <option value="nutstore">{t('syncNutstore')}</option>
                  <option value="nextcloud">{t('syncNextcloud')}</option>
                </select>
              </label>
              <label>
                {t('syncEndpoint')}
                <input
                  className="settings-control"
                  type="url"
                  required
                  value={dav.endpoint}
                  pattern={dav.allowInsecureHttp ? 'https?://.+' : 'https://.+'}
                  title={t(dav.allowInsecureHttp ? 'syncEndpoint' : 'syncHttpsRequired')}
                  onChange={(e) => setDav({ ...dav, endpoint: e.target.value })}
                />
              </label>
              {dav.preset === 'nextcloud' && (
                <p className="settings-hint">https://HOST/remote.php/dav/files/USERNAME/</p>
              )}
              <label>
                {t('syncUsername')}
                <input
                  className="settings-control"
                  required
                  autoComplete="username"
                  value={dav.username}
                  onChange={(e) => setDav({ ...dav, username: e.target.value })}
                />
              </label>
            </>
          ) : (
            <>
              <label>
                {t('syncPreset')}
                <select
                  className="settings-control"
                  value={s3.preset}
                  onChange={(e) => preset(e.target.value as S3Preset)}
                >
                  <option value="aws">{t('syncAws')}</option>
                  <option value="cloudflareR2">{t('syncR2')}</option>
                  <option value="custom">{t('syncCustom')}</option>
                </select>
              </label>
              {r2 && (
                <label>
                  {t('syncAccount')}
                  <input
                    className="settings-control"
                    required
                    pattern="[a-zA-Z0-9]+"
                    value={account}
                    onChange={(e) => {
                      setAccount(e.target.value);
                      setS3({
                        ...s3,
                        endpoint: 'https://' + e.target.value + '.r2.cloudflarestorage.com',
                      });
                    }}
                  />
                </label>
              )}
              {(
                [
                  ['endpoint', 'syncEndpoint'],
                  ['region', 'syncRegion'],
                  ['bucket', 'syncBucket'],
                  ['accessKeyId', 'syncAccess'],
                ] as const
              ).map(([field, key]) => (
                <label key={field}>
                  {t(key)}
                  <input
                    className="settings-control"
                    required
                    type={field === 'endpoint' ? 'url' : 'text'}
                    readOnly={r2 && (field === 'endpoint' || field === 'region')}
                    value={s3[field]}
                    onChange={(e) => setS3({ ...s3, [field]: e.target.value })}
                  />
                </label>
              ))}
            </>
          )}
          <label>
            {t('syncRoot')}
            <input
              className="settings-control"
              value={root}
              onChange={(e) => setRoot(e.target.value)}
            />
          </label>
          <label>
            {t(isDav ? 'syncPassword' : 'syncSecret')}
            <input
              className="settings-control"
              key={kind + (isDav ? dav.preset : s3.preset)}
              type="password"
              autoComplete="new-password"
              required={!source?.hasSecret}
              ref={secret}
              placeholder={source?.hasSecret ? t('syncKeep') : undefined}
            />
          </label>
          {isDav && (
            <>
              <label>
                {t('syncAllowHttp')}
                <input
                  type="checkbox"
                  checked={dav.allowInsecureHttp}
                  onChange={(e) => setDav({ ...dav, allowInsecureHttp: e.target.checked })}
                />
              </label>
              {dav.allowInsecureHttp && (
                <p className="sync-http-warning" role="alert">
                  {t('syncHttpWarning')}
                </p>
              )}
              <details>
                <summary>{t('syncAdvanced')}</summary>
                <label>
                  {t('syncDisableDepth')}
                  <input
                    type="checkbox"
                    checked={dav.disableDepthInfinity}
                    onChange={(e) => setDav({ ...dav, disableDepthInfinity: e.target.checked })}
                  />
                </label>
                <label>
                  {t('syncRpm')}
                  <input
                    className="settings-control"
                    type="number"
                    min="1"
                    max="4294967295"
                    step="1"
                    placeholder={t('syncUnlimited')}
                    value={dav.maxRequestsPerMinute ?? ''}
                    onChange={(e) =>
                      setDav({
                        ...dav,
                        maxRequestsPerMinute: e.target.value === '' ? null : Number(e.target.value),
                      })
                    }
                  />
                </label>
              </details>
            </>
          )}
          {!isDav && s3.preset === 'custom' && (
            <label>
              {t('syncPathStyle')}
              <input
                type="checkbox"
                checked={s3.pathStyle}
                onChange={(e) => setS3({ ...s3, pathStyle: e.target.checked })}
              />
            </label>
          )}
        </div>
        {failed && <p role="alert">{t('syncFailed')}</p>}
        {report && (
          <ul role="status">
            <li>{t(report.ok ? 'syncConnectionOk' : 'syncFailed')}</li>
            {report.steps.map((step) => (
              <li key={step.name}>{stepText(t, step)}</li>
            ))}
          </ul>
        )}
        <div className="sync-actions">
          <button
            type="button"
            disabled={!name.trim()}
            onClick={(e) => {
              if (e.currentTarget.form?.reportValidity()) void submit('test');
            }}
          >
            {t(busy === 'test' ? 'syncTesting' : 'syncTest')}
          </button>
          <button type="button" onClick={close}>
            {t('cancel')}
          </button>
          <button type="submit" disabled={!name.trim()}>
            {t('save')}
          </button>
        </div>
      </fieldset>
    </form>
  );
}
