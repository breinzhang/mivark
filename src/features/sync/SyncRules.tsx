import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../../documents/store';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi, type RuleSettings } from './syncApi';
import { useSyncStore } from './syncStore';

export function SyncRules() {
  const t = useTranslation();
  const projects = useAppStore((s) => s.projects);
  const current = useAppStore((s) => s.workspaceDir);
  const bindings = useSyncStore((s) => s.config?.projects);
  const [target] = useState(() => useSyncStore.getState().rulesProject);
  const [selected, select] = useState(target);
  const picker = useRef<HTMLSelectElement>(null);
  const roots = [
    ...new Set([
      ...(current ? [current] : []),
      ...projects,
      ...(bindings ?? []).filter((p) => p.enabled).map((p) => p.root),
    ]),
  ];
  const root = selected && roots.includes(selected) ? selected : roots[0];
  useEffect(() => {
    if (!target) return;
    useSyncStore.setState({ rulesProject: null });
    picker.current?.focus();
    picker.current?.scrollIntoView({ block: 'center' });
  }, [target]);
  return (
    <section className="sync-rules">
      <strong>{t('syncIgnore')}</strong>
      {!root ? (
        <p className="settings-hint">{t('syncRulesEmpty')}</p>
      ) : (
        <>
          <p className="settings-hint">{t('syncRulesHint')}</p>
          <select
            ref={picker}
            className="settings-control"
            aria-label={t('projects')}
            value={root}
            onChange={(e) => select(e.target.value)}
          >
            {roots.map((path) => (
              <option key={path} value={path}>
                {path}
              </option>
            ))}
          </select>
          <RuleList key={root} root={root} />
        </>
      )}
    </section>
  );
}

function RuleList({ root }: { root: string }) {
  const t = useTranslation();
  const [settings, setSettings] = useState<RuleSettings>();
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<'syncRulesFailed' | 'syncRulesChanged' | 'syncRuleInvalid'>();
  const [saved, setSaved] = useState(false);
  const [index, edit] = useState<number | null>(null);
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let active = true;
    void syncApi.readRules(root).then(
      (result) => {
        if (active) setSettings(result);
      },
      () => {
        if (active) fail('syncRulesFailed');
      },
    );
    return () => {
      active = false;
    };
  }, [root, revision]);
  function reset() {
    edit(null);
    setValue('');
    fail(undefined);
    setSaved(false);
  }
  const warning = error && (
    <div role="alert" className="sync-actions">
      {t(error)}
      {error !== 'syncRuleInvalid' && (
        <button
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
  if (!settings) return warning || <p role="status">{t('loading')}</p>;
  const { text, exists, fixed } = settings;
  const lines = text.split(/\r?\n/);
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  async function save(remove?: number) {
    const next = [...lines];
    const rule = value.trim();
    if (remove !== undefined) next.splice(remove, 1);
    else if (
      !rule ||
      rule.startsWith('#') ||
      rule === '!' ||
      fixed.includes(rule) ||
      lines.some((line, i) => i !== index && line === rule)
    ) {
      fail('syncRuleInvalid');
      return;
    } else if (index !== null) next[index] = rule;
    else {
      if (next.at(-1) === '') next.pop();
      next.push(rule, '');
    }
    setBusy(true);
    setSaved(false);
    try {
      setSettings(await syncApi.saveRules(root, exists ? text : null, next.join(newline)));
      reset();
      setSaved(true);
    } catch (e) {
      const code = (e as { code?: string })?.code;
      fail(
        code === 'EXTERNAL_MODIFICATION' || code === 'PATH_EXISTS'
          ? 'syncRulesChanged'
          : code === 'INVALID_PATH'
            ? 'syncRuleInvalid'
            : 'syncRulesFailed',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset className="sync-form" disabled={busy}>
      <ul className="sync-rule-list">
        {lines.map((line, i) =>
          !line.trim() || line.startsWith('#') || fixed.includes(line) ? null : (
            <li className="sync-actions" key={i}>
              <code>{line}</code>
              <button
                aria-label={t('edit') + ' ' + line}
                onClick={() => {
                  reset();
                  edit(i);
                  setValue(line);
                  input.current?.focus();
                }}
              >
                {t('edit')}
              </button>
              <button
                aria-label={t('delete') + ' ' + line}
                disabled={index !== null || !!value}
                onClick={() => void save(i)}
              >
                {t('delete')}
              </button>
            </li>
          ),
        )}
      </ul>
      <form
        className="sync-actions sync-rule-input"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          ref={input}
          className="settings-control"
          aria-label={t('syncIgnore')}
          placeholder={t('syncRuleExample')}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setSaved(false);
            if (error === 'syncRuleInvalid') fail(undefined);
          }}
        />
        {index !== null && (
          <button type="button" onClick={reset}>
            {t('cancel')}
          </button>
        )}
        <button type="submit" disabled={!value.trim()}>
          {t(index === null ? 'syncRuleAdd' : 'save')}
        </button>
      </form>
      {warning}
      {saved && <span role="status">{t('syncRulesSaved')}</span>}
      <p className="settings-hint">
        {t('syncRulesFixed')} · <code>{fixed.join('  ·  ')}</code>
      </p>
    </fieldset>
  );
}
