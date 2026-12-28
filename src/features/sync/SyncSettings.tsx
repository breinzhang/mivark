import { useEffect, useId, useRef, useState } from 'react';
import { useAppStore } from '../../documents/store';
import { isPathWithin, pathName } from '../../shared/fileActions';
import { useTranslation } from '../../shared/i18n/react';
import { syncApi, type ProjectBinding, type SourceView } from './syncApi';
import { useSyncStore } from './syncStore';
import { SourceForm } from './SourceForm';
import { FolderSyncRulesBody } from './SyncRules';
import './sync.css';

function describeSourceTarget(source: SourceView): string {
  const prefix = source.root ? `/${source.root}` : '';
  if (source.kind === 's3' && source.s3) {
    return `${source.s3.bucket}${prefix}`;
  }
  if (source.kind === 'webdav' && source.webdav) {
    try {
      return `${new URL(source.webdav.endpoint).host}${prefix}`;
    } catch {
      return source.root || '';
    }
  }
  return source.root || '';
}

function FolderIcon() {
  return (
    <svg
      className="sync-folder-icon"
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path
        d="M2.5 15.5V5h5l2 2h8v8.5z"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg
      className="sync-folder-chevron"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.25 2.5 7.75 6l-3.5 3.5" />
    </svg>
  );
}

function WarningIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path
        d="M8 2.2 14.2 13H1.8zM8 6v3.3m0 1.8v.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

function FolderSyncCard({
  root,
  binding,
  ancestor,
  isCurrent,
  canEnable,
  busy,
  expanded,
  autoFocusRules,
  onToggleExpand,
  onToggleSync,
}: {
  root: string;
  binding: ProjectBinding | undefined;
  ancestor: ProjectBinding | undefined;
  isCurrent: boolean;
  canEnable: boolean;
  busy: boolean;
  expanded: boolean;
  autoFocusRules: boolean;
  onToggleExpand: () => void;
  onToggleSync: (enabled: boolean) => void;
}) {
  const t = useTranslation();
  const switchId = useId();
  const panelId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const [wasOpened, setWasOpened] = useState(expanded);
  const [ruleMeta, setRuleMeta] = useState<{ count: number; exists: boolean } | null>(null);
  const folderName = pathName(root);
  const enabled = !!binding?.enabled;
  const shouldMountRules = expanded || wasOpened;

  useEffect(() => {
    if (autoFocusRules) cardRef.current?.scrollIntoView({ block: 'center' });
  }, [autoFocusRules]);

  const ruleSummary = ruleMeta
    ? ruleMeta.count === 0
      ? t('syncRuleNone')
      : ruleMeta.count === 1
        ? t('syncRuleCountOne')
        : t('syncRuleCount', { count: ruleMeta.count })
    : t('syncFolderRules');

  return (
    <article
      ref={cardRef}
      className="sync-folder-card"
      data-enabled={enabled || undefined}
      data-expanded={expanded || undefined}
    >
      <div className="sync-folder-header">
        <button
          type="button"
          className="sync-folder-trigger"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => {
            if (!wasOpened) setWasOpened(true);
            onToggleExpand();
          }}
        >
          <ChevronIcon />
          <FolderIcon />
          <span className="sync-folder-titles">
            <span className="sync-folder-name-row">
              <span className="sync-folder-name">{folderName}</span>
              {isCurrent && (
                <span className="sync-badge sync-badge-subtle">{t('syncCurrentWorkspace')}</span>
              )}
            </span>
            <span className="sync-folder-path" title={root}>
              {root}
            </span>
          </span>
          <span className="sync-folder-rule-meta">
            <span className="sync-badge sync-badge-subtle">{ruleSummary}</span>
            {ruleMeta && !ruleMeta.exists && (
              <span className="sync-badge sync-badge-neutral">{t('syncRulesDefaultBadge')}</span>
            )}
          </span>
        </button>
        <label className="sync-switch-control" htmlFor={switchId}>
          <span className="sync-switch-state" aria-hidden="true">
            {t(enabled ? 'syncEnabledLabel' : 'syncDisabledLabel')}
          </span>
          <input
            id={switchId}
            className="settings-switch"
            type="checkbox"
            {...{ switch: '' }}
            role="switch"
            aria-label={t('syncToggleFolder', { name: folderName })}
            checked={enabled}
            disabled={busy || (!enabled && !canEnable)}
            onChange={(e) => onToggleSync(e.target.checked)}
          />
        </label>
      </div>
      {ancestor && (
        <div className="sync-parent-warning" role="note">
          <WarningIcon />
          <span>{t('syncParentHint', { path: ancestor.root })}</span>
        </div>
      )}
      <div id={panelId} className="sync-folder-panel" hidden={!expanded}>
        {shouldMountRules && (
          <FolderSyncRulesBody
            root={root}
            name={folderName}
            autoFocus={autoFocusRules}
            onMetaChange={setRuleMeta}
          />
        )}
      </div>
    </article>
  );
}

export function SyncSettings({ hideHeader = false }: { hideHeader?: boolean } = {}) {
  const t = useTranslation();
  const config = useSyncStore((s) => s.config);
  const openRuleRoots = useSyncStore((s) => s.openRuleRoots);
  const toggleRuleRoot = useSyncStore((s) => s.toggleRuleRoot);
  const rulesProject = useSyncStore((s) => s.rulesProject);
  const projects = useAppStore((s) => s.projects);
  const current = useAppStore((s) => s.workspaceDir);
  const refresh = useSyncStore((s) => s.refreshConfig);
  const unavailable = useSyncStore((s) => !s.config && s.error);
  const [editing, edit] = useState<SourceView | null | 'new'>(null);
  const [deleting, ask] = useState<string | null>(null);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [togglingRoot, setTogglingRoot] = useState<string | null>(null);
  const [failed, fail] = useState(false);

  useEffect(() => {
    if (rulesProject) useSyncStore.setState({ rulesProject: null });
  }, [rulesProject]);

  const bindings = config?.projects;
  const roots = [
    ...new Set([
      ...(current ? [current] : []),
      ...projects,
      ...(bindings ?? []).filter((p) => p.enabled).map((p) => p.root),
      ...(rulesProject ? [rulesProject] : []),
    ]),
  ];
  const visibleSources = config?.sources.filter((source) => source.kind !== 'gdrive') ?? [];

  async function changeSource(action: () => Promise<void>) {
    setSourceBusy(true);
    fail(false);
    try {
      await action();
      ask(null);
      await refresh();
    } catch {
      fail(true);
    } finally {
      setSourceBusy(false);
    }
  }

  async function toggleFolder(root: string, enabled: boolean, binding: ProjectBinding | undefined) {
    setTogglingRoot(root);
    fail(false);
    try {
      await syncApi.toggleProject(root, enabled, binding);
      await refresh();
    } catch {
      fail(true);
    } finally {
      setTogglingRoot(null);
    }
  }

  return (
    <fieldset
      className={`settings-section sync-settings${hideHeader ? ' sync-settings-embedded' : ''}`}
    >
      {!hideHeader && (
        <>
          <legend>{t('syncTitle')}</legend>
          <p className="settings-hint sync-privacy">{t('syncPrivacy')}</p>
        </>
      )}
      {(unavailable || failed) && (
        <div role="alert" className="sync-error-banner">
          <span>{t('syncFailed')}</span>
          <button
            type="button"
            className="sync-btn-inline"
            onClick={() => {
              fail(false);
              void refresh();
            }}
          >
            {t('retry')}
          </button>
        </div>
      )}

      <section className="sync-subsection" aria-label={t('syncSources')}>
        <div className="sync-subsection-head">
          <span className="sync-subsection-title">{t('syncSources')}</span>
          <button
            type="button"
            className="sync-add-btn"
            disabled={!config || !!editing || sourceBusy}
            onClick={() => {
              ask(null);
              edit('new');
            }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path d="M8 3.2v9.6M3.2 8h9.6" strokeLinecap="round" strokeWidth="1.7" />
            </svg>
            {t('syncAdd')}
          </button>
        </div>

        <div className="settings-group sync-sources-card">
          {editing ? (
            <div className="sync-source-editor">
              <SourceForm source={editing === 'new' ? null : editing} close={() => edit(null)} />
            </div>
          ) : visibleSources.length === 0 ? (
            <div className="sync-empty-row">{t('syncSourcesEmpty')}</div>
          ) : (
            visibleSources.map((source) => {
              const isDefault = source.id === config?.defaultSourceId;
              const target = describeSourceTarget(source);
              return (
                <div className="sync-source-item" key={source.id}>
                  <div className="sync-source-top">
                    <div className="sync-source-identity">
                      <span className="sync-source-name">{source.name}</span>
                      <span className="sync-badge sync-badge-neutral">
                        {t(source.kind === 's3' ? 'syncS3' : 'syncWebdav')}
                      </span>
                      {isDefault && (
                        <span className="sync-badge sync-badge-accent">{t('syncDefault')}</span>
                      )}
                    </div>
                    {deleting !== source.id && (
                      <div className="sync-source-actions">
                        {!isDefault && (
                          <button
                            type="button"
                            className="sync-btn-inline"
                            disabled={sourceBusy}
                            onClick={() =>
                              void changeSource(() => syncApi.setDefaultSource(source.id))
                            }
                          >
                            {t('syncSetDefault')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="sync-btn-inline"
                          disabled={sourceBusy}
                          onClick={() => {
                            ask(null);
                            edit(source);
                          }}
                        >
                          {t('edit')}
                        </button>
                        <button
                          type="button"
                          className="sync-btn-inline sync-btn-danger-ghost"
                          disabled={sourceBusy}
                          onClick={() => ask(source.id)}
                        >
                          {t('delete')}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="sync-source-meta">
                    <span
                      className="sync-secret-status"
                      data-missing={!source.hasSecret || undefined}
                    >
                      <span className="sync-status-dot" aria-hidden="true" />
                      {t(source.hasSecret ? 'syncStored' : 'syncMissing')}
                    </span>
                    {target && <code className="sync-source-target">{target}</code>}
                  </div>
                  {deleting === source.id && (
                    <div className="sync-delete-confirm">
                      <p>{t('syncDeleteHint')}</p>
                      <div className="sync-source-actions">
                        <button
                          type="button"
                          className="sync-btn-inline"
                          disabled={sourceBusy}
                          onClick={() => ask(null)}
                        >
                          {t('cancel')}
                        </button>
                        <button
                          type="button"
                          className="sync-btn-inline btn-danger"
                          disabled={sourceBusy}
                          onClick={() => void changeSource(() => syncApi.deleteSource(source.id))}
                        >
                          {t('syncDelete')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      <section
        className="sync-subsection sync-folders-section"
        aria-label={t('syncFoldersAndRules')}
      >
        <div className="sync-folders-heading">
          <span className="sync-subsection-title">{t('syncFoldersAndRules')}</span>
          <p className="settings-hint sync-subsection-hint">{t('syncFoldersAndRulesHint')}</p>
        </div>
        {roots.length > 0 && !config?.defaultSourceId && (
          <div className="sync-setup-banner" role="note">
            <WarningIcon />
            <span>{t('syncSetup')}</span>
          </div>
        )}
        {roots.length === 0 ? (
          <div className="sync-empty-card">{t('syncRulesEmpty')}</div>
        ) : (
          <div className="sync-folder-list">
            {roots.map((root) => {
              const binding = bindings?.find((p) => p.root === root);
              const ancestor = bindings?.find(
                (p) => p.enabled && p.root !== root && isPathWithin(root, p.root),
              );
              const focused = root === rulesProject;
              return (
                <FolderSyncCard
                  key={root}
                  root={root}
                  binding={binding}
                  ancestor={ancestor}
                  isCurrent={current === root}
                  canEnable={!!config?.defaultSourceId}
                  busy={togglingRoot === root}
                  expanded={!!openRuleRoots[root]}
                  autoFocusRules={focused}
                  onToggleExpand={() => toggleRuleRoot(root)}
                  onToggleSync={(enabled) => void toggleFolder(root, enabled, binding)}
                />
              );
            })}
          </div>
        )}
      </section>
    </fieldset>
  );
}
