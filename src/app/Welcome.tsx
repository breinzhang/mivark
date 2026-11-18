import { useRef, useState } from 'react';
import { useAppStore } from '../documents/store';
import { describeFileError } from '../shared/errors';
import { isFileError } from '../shared/types';

type Action = 'new' | 'open' | 'open-folder';

function WelcomeIcon({ kind }: { kind: Action | 'recent' }): React.ReactElement {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === 'new' ? (
        <>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
          <path d="M14 3v6h6M9 15h6M12 12v6" />
        </>
      ) : kind === 'open-folder' ? (
        <path d="M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7h18" />
      ) : kind === 'recent' ? (
        <>
          <path d="M3 11a9 9 0 1 1 2.6 7.4M3 5v6h6" />
          <path d="M12 7v5l3 2" />
        </>
      ) : (
        <>
          <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6" />
          <path d="M8 14h8M8 17h5" />
        </>
      )}
    </svg>
  );
}

export function Welcome(): React.ReactElement {
  const workspaceDir = useAppStore((s) => s.workspaceDir);
  const recentFiles = useAppStore((s) => s.recentFiles);
  const recentFilesEnabled = useAppStore((s) => s.prefs.recentFilesEnabled);
  const runMenuAction = useAppStore((s) => s.runMenuAction);
  const openPaths = useAppStore((s) => s.openPaths);
  const clearRecentFiles = useAppStore((s) => s.clearRecentFiles);
  const [pending, setPending] = useState<string | null>(null);
  const busy = useRef(false);
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  const recent = recentFilesEnabled ? recentFiles.slice(0, 5) : [];

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(key);
    try {
      await action();
    } catch (error) {
      useAppStore
        .getState()
        .pushToast(`打开失败：${isFileError(error) ? describeFileError(error) : String(error)}`);
    } finally {
      busy.current = false;
      setPending(null);
    }
  };

  return (
    <div className="welcome-scroll">
      <section
        className="empty-state welcome"
        data-testid="empty-state"
        aria-label="欢迎使用 Mivark"
      >
        <header className="welcome-header">
          <div className="welcome-mark">
            <WelcomeIcon kind="new" />
          </div>
          <h1>Mivark</h1>
          <p className="welcome-tagline">专注内容，自在书写。</p>
          <p className="welcome-description">Markdown 编辑 · JSON 与图片查看</p>
        </header>
        <div className="welcome-columns">
          <section className="welcome-start" aria-labelledby="welcome-start-title">
            <h2 id="welcome-start-title">{workspaceDir ? '继续工作' : '从这里开始'}</h2>
            {(
              [
                {
                  key: 'new',
                  label: '新建文档',
                  detail: '写下新的想法',
                  shortcut: `${modifier} N`,
                },
                {
                  key: 'open',
                  label: '打开文件',
                  detail: 'Markdown、JSON 或图片',
                  shortcut: `${modifier} O`,
                },
                { key: 'open-folder', label: '打开文件夹', detail: '浏览文件，轻松切换' },
              ] as const
            ).map(({ key, label, detail, ...rest }) => (
              <button
                key={key}
                type="button"
                className={`welcome-action ${key === 'new' ? 'primary' : ''}`}
                disabled={pending !== null}
                aria-busy={pending === key}
                onClick={() => void run(key, () => runMenuAction(key))}
              >
                <span className="welcome-action-icon">
                  <WelcomeIcon kind={key} />
                </span>
                <span className="welcome-action-copy">
                  <strong>{pending === key ? '正在打开…' : label}</strong>
                  <span>{detail}</span>
                </span>
                {'shortcut' in rest ? <kbd>{rest.shortcut}</kbd> : null}
              </button>
            ))}
          </section>
          <section className="welcome-recent" aria-labelledby="welcome-recent-title">
            <div className="welcome-section-heading">
              <h2 id="welcome-recent-title">最近打开</h2>
              {recent.length ? (
                <button type="button" className="welcome-clear" onClick={clearRecentFiles}>
                  清空记录
                </button>
              ) : null}
            </div>
            {recent.length ? (
              <ul className="welcome-recent-list">
                {recent.map((path) => {
                  const name = path.split(/[\\/]/).pop() ?? path;
                  const parent = path.slice(0, path.length - name.length);
                  return (
                    <li key={path}>
                      <button
                        type="button"
                        className="welcome-recent-file"
                        title={path}
                        disabled={pending !== null}
                        aria-busy={pending === path}
                        onClick={() => void run(path, () => openPaths([path]))}
                      >
                        <WelcomeIcon kind="open" />
                        <span>
                          <strong>{pending === path ? '正在打开…' : name}</strong>
                          <small>{parent}</small>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="welcome-recent-empty">
                <WelcomeIcon kind="recent" />
                <p>{recentFilesEnabled ? '还没有最近打开的文件' : '最近文件记录已关闭'}</p>
                <span>
                  {recentFilesEnabled
                    ? '打开过的文件会显示在这里，方便下次继续。'
                    : '仍可通过左侧入口打开本地文件。'}
                </span>
              </div>
            )}
          </section>
        </div>
        <footer className="welcome-footer">
          {workspaceDir ? '从左侧选择文件，或将文件拖入窗口' : '也可以将文件或文件夹拖入窗口'}
          <span>本地优先 · 无需账号</span>
        </footer>
      </section>
    </div>
  );
}
