import { ProjectSyncMenu } from '../features/sync/ProjectSyncMenu';
import { useTranslation } from '../shared/i18n/react';
import { useAppStore } from '../documents/store';
import { invoke } from '../shared/ipc';

export function Projects({
  pending,
  run,
}: {
  pending: string | null;
  run: (key: string, action: () => Promise<void>) => Promise<void>;
}): React.ReactElement {
  const t = useTranslation();
  const projects = useAppStore((state) => state.projects);
  const current = useAppStore((state) => state.workspaceDir);
  const add = useAppStore((state) => state.addProject);
  const remove = useAppStore((state) => state.removeProject);
  const open = useAppStore((state) => state.openRecent);

  return (
    <section className="welcome-projects" aria-labelledby="welcome-projects-title">
      <header className="welcome-section-heading">
        <h2 id="welcome-projects-title">{t('projects')}</h2>
        <div className="welcome-project-actions">
          {current && !projects.includes(current) ? (
            <button
              className="welcome-clear"
              type="button"
              onClick={() => add(current)}
              disabled={pending !== null}
            >
              {t('addCurrentFolder')}
            </button>
          ) : null}
          <button
            className="welcome-project-add"
            type="button"
            disabled={pending !== null}
            aria-busy={pending === 'add-project'}
            onClick={() =>
              void run('add-project', async () => {
                const path = await invoke('pick_folder');
                if (path) add(path);
              })
            }
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path d="M8 3.5v9m-4.5-4.5h9" strokeLinecap="round" strokeWidth="1.5" />
            </svg>
            {t('addFolder')}
          </button>
        </div>
      </header>
      {projects.length ? (
        <ul className="welcome-project-list">
          {projects.map((path) => {
            const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
            const key = `project:${path}`;
            return (
              <li key={path} className="welcome-project-row">
                <button
                  className="welcome-recent-file welcome-project-open"
                  type="button"
                  title={path}
                  disabled={pending !== null}
                  aria-busy={pending === key}
                  aria-current={current === path ? 'true' : undefined}
                  onClick={() => void run(key, () => open({ path, directory: true }))}
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    aria-hidden="true"
                  >
                    <path
                      d="M2.5 15.5V5h5l2 2h8v8.5zM7 11.5h6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="1.45"
                    />
                  </svg>
                  <span>
                    <strong>{pending === key ? t('opening') : name}</strong>
                    <small>{path}</small>
                  </span>
                </button>
                <ProjectSyncMenu root={path} name={name} />
                <button
                  className="welcome-project-remove"
                  type="button"
                  disabled={pending !== null}
                  aria-label={t('removeNamedProject', { name })}
                  title={t('removeProject')}
                  onClick={() => remove(path)}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    aria-hidden="true"
                  >
                    <path d="m5 5 6 6m0-6-6 6" strokeLinecap="round" strokeWidth="1.5" />
                  </svg>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="welcome-project-empty">{t('projectsEmpty')}</p>
      )}
    </section>
  );
}
