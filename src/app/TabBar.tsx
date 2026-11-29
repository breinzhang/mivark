import { useState } from 'react';
import { useAppStore } from '../documents/store';
import { isDirty } from '../documents/model';
import {
  absolutePath,
  copyText,
  relativePath,
  revealLabel,
  revealPath,
} from '../shared/fileActions';
import { describeFileError } from '../shared/errors';
import { isFileError } from '../shared/types';
import { ContextMenu, type MenuItem } from './ContextMenu';

const tabTitle = (doc: { file: { displayName: string } | null }) =>
  doc.file?.displayName ?? '未命名';

export function TabBar(): React.ReactElement {
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const workspace = useAppStore((s) => s.workspaceDir);
  const welcomeTabOpen = useAppStore((s) => s.welcomeTabOpen);
  const closeWelcome = useAppStore((s) => s.closeWelcome);
  const activate = useAppStore((s) => s.activate);
  const keepPreview = useAppStore((s) => s.keepPreview);
  const togglePinned = useAppStore((s) => s.togglePinned);
  const requestCloseTabs = useAppStore((s) => s.requestCloseTabs);
  const pushToast = useAppStore((s) => s.pushToast);
  const [menu, setMenu] = useState<{
    id: string | null;
    x: number;
    y: number;
    anchor: HTMLElement;
  } | null>(null);
  const tabs = [
    ...docs.filter((doc) => doc.pinned),
    ...(welcomeTabOpen ? [null] : []),
    ...docs.filter((doc) => !doc.pinned),
  ];
  const closeTabs = (ids: Array<string | null>) => {
    if (ids.includes(null)) closeWelcome();
    requestCloseTabs(ids.filter((id): id is string => id !== null));
  };
  const showError = (error: unknown) =>
    pushToast(isFileError(error) ? describeFileError(error) : String(error));
  const actions: MenuItem[] = [];
  const menuIndex = menu ? tabs.findIndex((doc) => (doc?.id ?? null) === menu.id) : -1;
  const target = menuIndex >= 0 ? tabs[menuIndex] : undefined;
  if (menu && menuIndex >= 0) {
    const others = tabs.filter((doc) => (doc?.id ?? null) !== menu.id && !doc?.pinned);
    if (target)
      actions.push({
        label: target.pinned ? '取消固定' : '固定',
        run: () => togglePinned(target.id),
      });
    actions.push(
      { label: '关闭当前页', run: () => closeTabs([menu.id]) },
      {
        label: '关闭其他',
        disabled: !others.length,
        run: () => closeTabs(others.map((doc) => doc?.id ?? null)),
      },
      {
        label: '关闭右侧所有',
        disabled: menuIndex === tabs.length - 1,
        run: () => closeTabs(tabs.slice(menuIndex + 1).map((doc) => doc?.id ?? null)),
      },
    );
    const path = target?.file?.path;
    if (path && !path.startsWith('virtual:')) {
      const relative = relativePath(path, workspace);
      actions.push(
        {
          label: '拷贝相对路径',
          disabled: relative === null,
          run: () => relative && void copyText(relative).catch(showError),
        },
        { label: '拷贝绝对路径', run: () => void copyText(absolutePath(path)).catch(showError) },
        { label: revealLabel, run: () => void revealPath(path).catch(showError) },
      );
    }
  }

  return (
    <div
      className="tab-bar"
      role="tablist"
      data-testid="tab-bar"
      onKeyDown={(event) => {
        const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!delta) return;
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        );
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        if (index < 0) return;
        event.preventDefault();
        const next = buttons[(index + delta + buttons.length) % buttons.length];
        next?.click();
        next?.focus();
      }}
      onDoubleClick={(event) => {
        if (event.target === event.currentTarget) useAppStore.getState().openNewMarkdown();
      }}
    >
      {tabs.map((doc) => {
        const id = doc?.id ?? null;
        const dirty = doc ? isDirty(doc) : false;
        const title = doc ? tabTitle(doc) : '起始页';
        const tinted = id === activeId ? ' active' : '';
        return (
          <div
            key={id ?? 'welcome'}
            className={`tab${tinted}${doc?.preview ? ' preview' : ''}`}
            data-testid={doc ? 'tab' : undefined}
            data-dirty={doc ? String(dirty) : undefined}
            data-pinned={doc ? String(doc.pinned) : undefined}
            onClick={(event) => {
              if (event.target === event.currentTarget) activate(id);
            }}
            onDoubleClick={(event) => {
              if (id && !(event.target as Element).closest('.tab-close')) keepPreview(id);
            }}
            onAuxClick={(event) => {
              if (event.button === 1) closeTabs([id]);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              const anchor = event.currentTarget.querySelector<HTMLButtonElement>('[role="tab"]');
              if (!anchor) return;
              anchor.focus({ preventScroll: true });
              setMenu({ id, x: event.clientX, y: event.clientY, anchor });
            }}
          >
            <button
              type="button"
              role="tab"
              className="tab-select"
              aria-label={title}
              aria-selected={id === activeId}
              title={doc?.file?.path ?? title}
              onClick={() => activate(id)}
              onKeyDown={(event) => {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                event.preventDefault();
                const box = event.currentTarget.getBoundingClientRect();
                setMenu({ id, x: box.left, y: box.bottom, anchor: event.currentTarget });
              }}
            >
              {doc?.pinned ? (
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m15 3 6 6-3 1-4 4v3l-2 2-7-7 2-2h3l4-4zM5 19l4-4" />
                </svg>
              ) : null}
              <span className="tab-name">{title}</span>
              {dirty ? <span className="dirty-dot" title="修改未保存" /> : null}
            </button>
            <button
              type="button"
              className="tab-close"
              data-testid={doc ? 'tab-close' : undefined}
              aria-label={doc ? `关闭 ${title}` : '关闭起始页'}
              onClick={(event) => {
                event.stopPropagation();
                closeTabs([id]);
              }}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="m4 4 8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
        );
      })}
      {menu && actions.length ? (
        <ContextMenu
          target={menu}
          label={target ? tabTitle(target) : '起始页'}
          items={actions}
          close={(restoreFocus) => {
            setMenu(null);
            if (restoreFocus) menu.anchor.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </div>
  );
}
