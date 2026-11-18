import { useAppStore } from '../documents/store';
import type { MarkdownMode } from '../shared/types';

/**
 * Mode switch with icon-only buttons (user goal 2026-11-04): hover tooltips
 * via `title`, accessible labels via `aria-label`. data-testids unchanged so
 * the E2E suite keeps driving modes by id, not by text.
 */
const MD_MODES: Array<{
  mode: MarkdownMode;
  title: string;
  icon: React.ReactNode;
}> = [
  { mode: 'split', title: '左右分屏', icon: <span>◫</span> },
  {
    mode: 'wysiwyg',
    title: 'WYSIWYG 编辑',
    icon: (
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
        focusable="false"
      >
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
      </svg>
    ),
  },
  {
    mode: 'read',
    title: '阅读模式',
    icon: (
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
        focusable="false"
      >
        <path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2Z" />
        <path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7Z" />
      </svg>
    ),
  },
  {
    mode: 'source',
    title: '源码模式',
    icon: (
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
        focusable="false"
      >
        <polyline points="8 6 3 12 8 18" />
        <polyline points="16 6 21 12 16 18" />
      </svg>
    ),
  },
];

export function Toolbar(): React.ReactElement | null {
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const setMode = useAppStore((s) => s.setMode);
  const setJsonMode = useAppStore((s) => s.setJsonMode);
  const doc = docs.find((d) => d.id === activeId) ?? null;
  if (!doc) return null;

  if (doc.kind === 'markdown' && !doc.paged) {
    return (
      <div className="mode-switch" data-testid="mode-switch">
        {MD_MODES.map(({ mode, title, icon }) => (
          <button
            key={mode}
            type="button"
            className={doc.mode === mode ? 'active' : ''}
            aria-pressed={doc.mode === mode}
            aria-label={title}
            title={title}
            data-testid={`mode-${mode}`}
            data-mode={mode}
            onClick={() => {
              const res = setMode(doc.id, mode);
              void res;
            }}
          >
            {icon}
          </button>
        ))}
      </div>
    );
  }

  if (doc.kind === 'json' && doc.rawText !== null) {
    return (
      <div className="mode-switch" data-testid="json-mode-switch">
        <button
          type="button"
          className={doc.jsonMode === 'raw' ? 'active' : ''}
          aria-pressed={doc.jsonMode === 'raw'}
          data-testid="json-mode-raw"
          onClick={() => setJsonMode(doc.id, 'raw')}
        >
          原文
        </button>
        <button
          type="button"
          className={doc.jsonMode === 'tree' ? 'active' : ''}
          aria-pressed={doc.jsonMode === 'tree'}
          data-testid="json-mode-tree"
          onClick={() => setJsonMode(doc.id, 'tree')}
        >
          解析树
        </button>
      </div>
    );
  }

  return null;
}
