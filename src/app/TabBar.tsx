import { useAppStore } from '../documents/store';
import { isDirty } from '../documents/model';

export function TabBar(): React.ReactElement {
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const activate = useAppStore((s) => s.activate);
  const requestClose = useAppStore((s) => s.requestClose);

  return (
    <div
      className="tab-bar"
      role="tablist"
      data-testid="tab-bar"
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) useAppStore.getState().openNewMarkdown();
      }}
    >
      {docs.map((doc) => {
        const dirty = isDirty(doc);
        const title = doc.file?.displayName ?? '未命名';
        return (
          <div
            key={doc.id}
            className={`tab ${doc.id === activeId ? 'active' : ''} ${doc.preview ? 'preview' : ''}`}
            data-testid="tab"
            data-dirty={dirty ? 'true' : 'false'}
            onClick={(e) => {
              if (e.target === e.currentTarget) activate(doc.id);
            }}
            onAuxClick={(e) => {
              if (e.button === 1) requestClose(doc.id);
            }}
          >
            <button
              type="button"
              role="tab"
              className="tab-select"
              aria-label={title}
              aria-selected={doc.id === activeId}
              title={doc.file?.path ?? title}
              onClick={() => activate(doc.id)}
              onKeyDown={(e) => {
                const delta = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                if (!delta) return;
                e.preventDefault();
                const next = docs[(docs.indexOf(doc) + delta + docs.length) % docs.length];
                if (next) {
                  activate(next.id);
                  const tabs = e.currentTarget
                    .closest('[role="tablist"]')
                    ?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                  tabs?.[(docs.indexOf(doc) + delta + docs.length) % docs.length]?.focus();
                }
              }}
            >
              <span className="tab-name">{title}</span>
              {dirty ? <span className="dirty-dot" title="修改未保存" /> : null}
            </button>
            <button
              type="button"
              className="tab-close"
              data-testid="tab-close"
              aria-label={`关闭 ${title}`}
              onClick={(e) => {
                e.stopPropagation();
                requestClose(doc.id);
              }}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
