import { useEffect, useState } from 'react';
import { useAppStore } from '../documents/store';
import { isDirty, isTextDocument } from '../documents/model';
import { getTheme, themes } from '../shared/themes';
import { isMac } from '../shared/fileActions';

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
  const runMenuAction = useAppStore((s) => s.runMenuAction);
  const theme = useAppStore((s) => s.prefs.theme);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const sidebarLabel = hasWorkspace && explorerVisible ? '隐藏侧边栏' : '显示侧边栏';
  const details = doc
    ? [
        KIND_LABEL[doc.kind],
        isTextDocument(doc) && !doc.paged ? 'UTF-8' : null,
        isTextDocument(doc) && !doc.paged ? doc.eol.toUpperCase() : null,
        isTextDocument(doc) && !doc.paged ? (isDirty(doc) ? '● 修改未保存' : '已保存') : null,
        isTextDocument(doc) && doc.mixedEol ? '⚠ 混合换行' : null,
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
        title={`${sidebarLabel} (${isMac ? '⌘⇧E' : 'Ctrl+Shift+E'})`}
        aria-keyshortcuts={hasWorkspace ? `${isMac ? 'Meta' : 'Control'}+Shift+E` : undefined}
        aria-expanded={hasWorkspace && explorerVisible}
        aria-controls={hasWorkspace ? 'workspace-explorer' : undefined}
        disabled={!hasWorkspace}
        onClick={() => void runMenuAction('toggle-sidebar')}
      >
        <svg
          viewBox="0 0 24 24"
          width="15"
          height="15"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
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
        <span className="icon-button status-theme-picker">
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 3a9 9 0 1 0 0 18h1.5a1.8 1.8 0 0 0 1.4-2.9 1.6 1.6 0 0 1 1.3-2.6H19a2 2 0 0 0 2-2v-1.2A9 9 0 0 0 12 3Z" />
            <path d="M7 12h.01M9 7.7h.01m4.7-.6h.01m3.5 3h.01" strokeWidth="2.3" />
          </svg>
          <select
            name="theme"
            aria-label="切换主题"
            title="切换主题"
            value={theme}
            onChange={(e) => {
              const selected = getTheme(e.currentTarget.value);
              if (selected) updatePrefs({ theme: selected.id });
            }}
          >
            {themes.map(({ id, name }) => (
              <option value={id} key={id}>
                {name}
              </option>
            ))}
          </select>
        </span>
      </div>
    </footer>
  );
}
