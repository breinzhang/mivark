import { useEffect, useState } from 'react';
import { useAppStore } from '../documents/store';
import { isDirty } from '../documents/model';

const KIND_LABEL = { markdown: 'Markdown', json: 'JSON', image: '图片', pdf: 'PDF' };
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function Clock(): React.ReactElement {
  const [time, setTime] = useState(() => clock.format());
  useEffect(() => {
    const timer = window.setInterval(() => setTime(clock.format()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <time className="status-clock">{time}</time>;
}

export function StatusBar(): React.ReactElement {
  const doc = useAppStore((s) => s.docs.find((d) => d.id === s.activeId));
  const hasWorkspace = useAppStore((s) => s.workspaceDir !== null);
  const explorerVisible = useAppStore((s) => s.explorerVisible);
  const setExplorerVisible = useAppStore((s) => s.setExplorerVisible);
  const theme = useAppStore((s) => s.prefs.theme);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const sidebarLabel = hasWorkspace && explorerVisible ? '隐藏侧边栏' : '显示侧边栏';
  const themeLabel = theme === 'dark' ? '切换为浅色模式' : '切换为深色模式';
  const details = doc
    ? [
        KIND_LABEL[doc.kind],
        doc.kind === 'markdown' ? 'UTF-8' : null,
        doc.kind === 'markdown' ? doc.eol.toUpperCase() : null,
        doc.kind === 'markdown' ? (isDirty(doc) ? '● 修改未保存' : '已保存') : null,
        doc.kind === 'markdown' && doc.externalChanged ? '⚠ 磁盘文件已被外部修改' : null,
        doc.kind === 'markdown' && doc.mixedEol ? '⚠ 混合换行' : null,
        doc.kind === 'pdf' || (doc.kind === 'image' && !doc.fitToWindow)
          ? `${Math.round(doc.zoom * 100)}%`
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '无打开文档';

  return (
    <footer className="status-bar" data-testid="status-bar">
      <button
        type="button"
        className="icon-button"
        aria-label={sidebarLabel}
        title={sidebarLabel}
        aria-expanded={hasWorkspace && explorerVisible}
        aria-controls={hasWorkspace ? 'workspace-explorer' : undefined}
        disabled={!hasWorkspace}
        onClick={() => setExplorerVisible(!explorerVisible)}
      >
        <svg
          viewBox="0 0 24 24"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <rect x="2" y="3" width="20" height="18" rx="3" />
          <path d="M9 3v18" />
        </svg>
      </button>
      <div className="status-right">
        <span className="status-document" title={details}>
          {details}
        </span>
        <Clock />
        <button
          type="button"
          className="icon-button"
          data-testid="theme-toggle"
          aria-label={themeLabel}
          title={themeLabel}
          onClick={() => updatePrefs({ theme: theme === 'dark' ? 'light' : 'dark' })}
        >
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {theme === 'dark' ? (
              <path d="M20.8 15.7A9 9 0 0 1 8.3 3.2 9 9 0 1 0 20.8 15.7Z" />
            ) : (
              <>
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19m0-14-1.5 1.5m-11 11L5 19" />
              </>
            )}
          </svg>
        </button>
      </div>
    </footer>
  );
}
