import { useAppStore, type Prefs } from '../documents/store';
import { isDirty } from '../documents/model';

const KIND_LABEL: Record<string, string> = {
  markdown: 'Markdown',
  json: 'JSON',
  image: '图片',
};

const THEME_LABEL: Record<Prefs['theme'], string> = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};

const NEXT_THEME: Record<Prefs['theme'], Prefs['theme']> = {
  system: 'light',
  light: 'dark',
  dark: 'system',
};

export function StatusBar(): React.ReactElement {
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const theme = useAppStore((s) => s.prefs.theme);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const doc = docs.find((d) => d.id === activeId) ?? null;

  return (
    <div className="status-bar" data-testid="status-bar">
      <span className="status-left">
        {doc
          ? [
              doc.file?.displayName ?? '未命名',
              KIND_LABEL[doc.kind] ?? doc.kind,
              doc.kind === 'markdown' ? 'UTF-8' : null,
              doc.kind === 'markdown' ? (doc.eol === 'crlf' ? 'CRLF' : 'LF') : null,
              doc.kind === 'markdown' && isDirty(doc)
                ? '● 修改未保存'
                : doc.kind === 'markdown'
                  ? '已保存'
                  : null,
              doc.kind === 'markdown' && doc.externalChanged ? '⚠ 磁盘文件已被外部修改' : null,
              doc.kind === 'markdown' && doc.mixedEol ? '⚠ 混合换行' : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : '无打开文档'}
      </span>
      <span className="status-right">
        {doc?.kind === 'image' && !doc.fitToWindow ? `${Math.round(doc.zoom * 100)}%` : ''}
        <button
          type="button"
          className="theme-toggle"
          data-testid="theme-toggle"
          aria-label={`切换主题,当前:${THEME_LABEL[theme]}`}
          onClick={() => updatePrefs({ theme: NEXT_THEME[theme] })}
        >
          {THEME_LABEL[theme]}
        </button>
      </span>
    </div>
  );
}
