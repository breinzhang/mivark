import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi, type PreviewResult, type RuleSettings } from './syncApi';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function editableEntries(settings: RuleSettings) {
  const lines = settings.text.split(/\r?\n/);
  const entries: Array<{ line: string; lineIndex: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim() || line.startsWith('#') || settings.fixed.includes(line)) continue;
    entries.push({ line, lineIndex: i });
  }
  return { lines, entries };
}

export function FolderSyncRulesBody({
  root,
  name,
  autoFocus = false,
  onMetaChange,
}: {
  root: string;
  name: string;
  autoFocus?: boolean;
  onMetaChange?: (meta: { count: number; exists: boolean }) => void;
}) {
  const t = useTranslation();
  const [settings, setSettings] = useState<RuleSettings>();
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<'syncRulesFailed' | 'syncRulesChanged' | 'syncRuleInvalid'>();
  const [saved, setSaved] = useState(false);
  const [index, edit] = useState<number | null>(null);
  const [value, setValue] = useState('');
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const autoFocused = useRef(false);
  const previewSeq = useRef(0);
  const alive = useRef(true);
  const onMetaChangeRef = useRef(onMetaChange);

  useEffect(() => {
    onMetaChangeRef.current = onMetaChange;
  }, [onMetaChange]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void syncApi.readRules(root).then(
      (result) => {
        if (!active) return;
        setSettings(result);
        onMetaChangeRef.current?.({
          count: editableEntries(result).entries.length,
          exists: result.exists,
        });
      },
      () => {
        if (active) fail('syncRulesFailed');
      },
    );
    return () => {
      active = false;
    };
  }, [root, revision]);

  useEffect(() => {
    if (!autoFocus || !settings || autoFocused.current) return;
    autoFocused.current = true;
    input.current?.focus();
  }, [autoFocus, settings]);

  const loadPreview = useCallback(async () => {
    const seq = ++previewSeq.current;
    setPreviewing(true);
    setPreviewError(false);
    try {
      const result = await syncApi.preview(root);
      if (alive.current && previewSeq.current === seq) setPreview(result);
    } catch {
      if (alive.current && previewSeq.current === seq) {
        setPreview(null);
        setPreviewError(true);
      }
    } finally {
      if (alive.current && previewSeq.current === seq) setPreviewing(false);
    }
  }, [root]);

  function reset() {
    edit(null);
    setValue('');
    fail(undefined);
    setSaved(false);
  }

  function closePreview() {
    previewSeq.current++;
    setPreview(null);
    setPreviewError(false);
    setPreviewing(false);
  }

  const parsed = settings ? editableEntries(settings) : null;

  async function save(remove?: number) {
    if (!settings || !parsed) return;
    const { text, exists, fixed } = settings;
    const next = [...parsed.lines];
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    const rule = value.trim();
    if (remove !== undefined) {
      next.splice(remove, 1);
    } else if (
      !rule ||
      rule.startsWith('#') ||
      rule === '!' ||
      fixed.includes(rule) ||
      parsed.lines.some((line, i) => i !== index && line.trim() === rule)
    ) {
      fail('syncRuleInvalid');
      return;
    } else if (index !== null) {
      if (parsed.lines[index] === rule) {
        reset();
        return;
      }
      next[index] = rule;
    } else {
      if (next.at(-1) === '') next.pop();
      next.push(rule, '');
    }
    setBusy(true);
    setSaved(false);
    try {
      const updated = await syncApi.saveRules(root, exists ? text : null, next.join(newline));
      if (!alive.current) return;
      setSettings(updated);
      onMetaChangeRef.current?.({
        count: editableEntries(updated).entries.length,
        exists: updated.exists,
      });
      reset();
      setSaved(true);
      if (preview !== null) void loadPreview();
    } catch (e) {
      if (!alive.current) return;
      const code = (e as { code?: string })?.code;
      fail(
        code === 'EXTERNAL_MODIFICATION' || code === 'PATH_EXISTS'
          ? 'syncRulesChanged'
          : code === 'INVALID_PATH'
            ? 'syncRuleInvalid'
            : 'syncRulesFailed',
      );
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  const warning = error && (
    <div role="alert" className="sync-inline-alert">
      <span>{t(error)}</span>
      {error !== 'syncRuleInvalid' && (
        <button
          type="button"
          className="sync-btn-inline"
          onClick={() => {
            reset();
            setSettings(undefined);
            reload((n) => n + 1);
          }}
        >
          {t('syncRulesReload')}
        </button>
      )}
    </div>
  );

  return (
    <div className="sync-rules-body">
      {!settings ? (
        warning || (
          <p role="status" className="sync-rules-loading">
            {t('loading')}
          </p>
        )
      ) : (
        <fieldset className="sync-rules-fieldset" disabled={busy}>
          <div className="sync-rules-toolbar">
            <div className="sync-rules-scope">
              <span>{t('syncFolderRulesScope', { name })}</span>
              <code className="sync-file-tag">.mivarkignore</code>
            </div>
            <button
              type="button"
              className="sync-btn-subtle"
              disabled={previewing || busy}
              onClick={() => void loadPreview()}
            >
              {t(previewing ? 'syncPreviewing' : 'syncPreviewAction')}
            </button>
          </div>
          {!settings.exists && <p className="sync-rules-note">{t('syncRulesDefaultHint')}</p>}
          {parsed && parsed.entries.length > 0 ? (
            <ul className="sync-rule-list">
              {parsed.entries.map(({ line, lineIndex }) => {
                const isInclude = line.startsWith('!');
                const isEditing = index === lineIndex;
                return (
                  <li
                    className="sync-rule-row"
                    key={lineIndex}
                    data-editing={isEditing || undefined}
                    data-kind={isInclude ? 'include' : 'exclude'}
                  >
                    <span className="sync-rule-badge">
                      {t(isInclude ? 'syncRuleIncludeTag' : 'syncRuleExcludeTag')}
                    </span>
                    <code className="sync-rule-pattern">{line}</code>
                    {isEditing && (
                      <span className="sync-rule-editing-label">{t('syncRuleEditing')}</span>
                    )}
                    <div className="sync-rule-row-actions">
                      <button
                        type="button"
                        className="sync-btn-inline"
                        aria-label={t('edit') + ' ' + line}
                        onClick={() => {
                          reset();
                          edit(lineIndex);
                          setValue(line);
                          input.current?.focus();
                        }}
                      >
                        {t('edit')}
                      </button>
                      <button
                        type="button"
                        className="sync-btn-inline sync-btn-danger-ghost"
                        aria-label={t('delete') + ' ' + line}
                        disabled={index !== null || !!value}
                        onClick={() => void save(lineIndex)}
                      >
                        {t('delete')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="sync-rules-empty">{t('syncRulesEmptyList')}</p>
          )}
          <form
            className="sync-rule-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <input
              ref={input}
              className="settings-control sync-rule-field"
              aria-label={t('syncIgnore')}
              placeholder={t('syncRuleExample')}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setSaved(false);
                if (error === 'syncRuleInvalid') fail(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && (index !== null || value)) {
                  e.preventDefault();
                  e.stopPropagation();
                  reset();
                }
              }}
            />
            {index !== null && (
              <button type="button" className="sync-btn-subtle" onClick={reset}>
                {t('cancel')}
              </button>
            )}
            <button type="submit" className="btn-primary sync-rule-submit" disabled={!value.trim()}>
              {t(index === null ? 'syncRuleAdd' : 'save')}
            </button>
          </form>
          <p className="sync-rule-hint">{t('syncRuleSyntaxHint')}</p>
          {warning}
          {saved && (
            <p role="status" className="sync-saved-status">
              {t('syncRulesSaved')}
            </p>
          )}
          {(preview || previewError) && (
            <div className="sync-preview-box">
              <div className="sync-preview-head">
                {preview ? (
                  <span role="status">
                    {t('syncPreviewSummary', {
                      count: preview.fileCount,
                      size: formatBytes(preview.totalBytes),
                      ignored: preview.ignoredPaths.length,
                    })}
                  </span>
                ) : (
                  <span role="alert" className="sync-preview-error">
                    {t('syncFailed')}
                  </span>
                )}
                <button
                  type="button"
                  className="sync-btn-inline"
                  aria-label={t('close')}
                  onClick={closePreview}
                >
                  {t('close')}
                </button>
              </div>
              {preview &&
                (preview.ignoredPaths.length > 0 ? (
                  <>
                    <p className="sync-preview-label">{t('syncIgnored')}</p>
                    <ul className="sync-preview-list">
                      {preview.ignoredPaths.map((path) => (
                        <li key={path}>
                          <code>{path}</code>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="sync-preview-empty">{t('syncPreviewNoIgnored')}</p>
                ))}
            </div>
          )}
          <details className="sync-fixed-rules">
            <summary className="sync-fixed-rules-summary">
              {t('syncRulesFixedCount', { count: settings.fixed.length })}
            </summary>
            <div className="sync-fixed-rules-body">
              <p className="sync-fixed-rules-hint">{t('syncRulesFixedHint')}</p>
              <div className="sync-fixed-chips">
                {settings.fixed.map((item) => (
                  <code key={item}>{item}</code>
                ))}
              </div>
            </div>
          </details>
        </fieldset>
      )}
    </div>
  );
}
