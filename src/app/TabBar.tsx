import type { Translator } from '../shared/i18n/messages';
import { useTranslation } from '../shared/i18n/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  SETTINGS_TAB_ID,
  getPaneDocs,
  getPaneStates,
  useAppStore,
  type PaneIndex,
  type SplitDirection,
} from '../documents/store';
import { isDirty, type DocRecord } from '../documents/model';
import {
  absolutePath,
  copyText,
  relativePath,
  revealLabelKey,
  revealPath,
} from '../shared/fileActions';
import { describeFileError } from '../shared/errors';
import { isFileError } from '../shared/types';
import { ContextMenu, type MenuItem } from './ContextMenu';

type TabEntry = { kind: 'doc'; doc: DocRecord } | { kind: 'welcome' } | { kind: 'settings' };

function tabEntryId(entry: TabEntry): string | null {
  return entry.kind === 'doc' ? entry.doc.id : entry.kind === 'settings' ? SETTINGS_TAB_ID : null;
}

function SettingsTabIcon(): React.ReactElement {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 .99-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51.99H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

const tabTitle = (doc: DocRecord, t: Translator) =>
  doc.file?.displayName ?? t(doc.kind === 'json' ? 'untitledJsonFile' : 'untitled');

interface TabDrag {
  id: string;
  pane: PaneIndex;
  pinned: boolean;
  handle: HTMLButtonElement;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  started: boolean;
}

export interface TabDropTarget {
  pane: PaneIndex;
  id: string | null;
  edge: 'start' | 'end';
}

export interface TabBarProps {
  paneIndex?: PaneIndex;
  isSplit?: boolean;
  splitDirection?: SplitDirection | null;
  paneLabel?: string;
  externalDropTarget?: TabDropTarget | null;
  onDropTargetChange?: (target: TabDropTarget | null) => void;
}

function getDropTarget(
  ownList: HTMLElement,
  gesture: TabDrag,
  allowCrossPane: boolean,
): TabDropTarget | null {
  const lists = allowCrossPane
    ? Array.from(document.querySelectorAll<HTMLElement>('[data-tab-list-pane]'))
    : [ownList];

  for (const list of lists) {
    const bounds = list.getBoundingClientRect();
    const { x, y } = gesture;
    if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) continue;
    const rawPane = Number(list.dataset.tabListPane);
    const targetPane: PaneIndex = rawPane === 1 ? 1 : 0;
    const tabs = [...list.querySelectorAll<HTMLElement>('[data-tab-id]')];
    const to = tabs.findIndex((tab) => {
      const rect = tab.getBoundingClientRect();
      return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
    });
    const target = tabs[to];

    if (targetPane === gesture.pane) {
      const from = tabs.findIndex((tab) => tab.dataset.tabId === gesture.id);
      const source = tabs[from];
      if (
        !source ||
        !target?.dataset.tabId ||
        from === to ||
        source.dataset.pinned !== target.dataset.pinned
      )
        return null;
      return { pane: targetPane, id: target.dataset.tabId, edge: to < from ? 'start' : 'end' };
    }

    if (target?.dataset.tabId && target.dataset.pinned === String(gesture.pinned)) {
      const rect = target.getBoundingClientRect();
      return {
        pane: targetPane,
        id: target.dataset.tabId,
        edge: x < rect.left + rect.width / 2 ? 'start' : 'end',
      };
    }
    return { pane: targetPane, id: null, edge: 'end' };
  }
  return null;
}

export function TabBar({
  paneIndex = 0,
  isSplit = false,
  splitDirection = null,
  paneLabel,
  externalDropTarget,
  onDropTargetChange,
}: TabBarProps): React.ReactElement {
  const t = useTranslation();
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const split = useAppStore((s) => s.split);
  const workspace = useAppStore((s) => s.workspaceDir);
  const revealInExplorer = useAppStore((s) => s.revealInExplorer);
  const welcomeTabOpen = useAppStore((s) => s.welcomeTabOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const closeWelcome = useAppStore((s) => s.closeWelcome);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const activate = useAppStore((s) => s.activate);
  const keepPreview = useAppStore((s) => s.keepPreview);
  const togglePinned = useAppStore((s) => s.togglePinned);
  const moveTab = useAppStore((s) => s.moveTab);
  const moveTabToPane = useAppStore((s) => s.moveTabToPane);
  const splitTab = useAppStore((s) => s.splitTab);
  const requestCloseTabs = useAppStore((s) => s.requestCloseTabs);
  const pushToast = useAppStore((s) => s.pushToast);
  const [menu, setMenu] = useState<{
    id: string | null;
    x: number;
    y: number;
    anchor: HTMLElement;
  } | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<TabDrag | null>(null);
  const suppressClick = useRef(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [localDropTarget, setLocalDropTarget] = useState<TabDropTarget | null>(null);
  const dropTarget = externalDropTarget !== undefined ? externalDropTarget : localDropTarget;

  const setDropTarget = useCallback(
    (target: TabDropTarget | null) => {
      if (onDropTargetChange) {
        onDropTargetChange(target);
        return;
      }
      setLocalDropTarget((previous) =>
        previous?.pane === target?.pane &&
        previous?.id === target?.id &&
        previous?.edge === target?.edge
          ? previous
          : target,
      );
    },
    [onDropTargetChange],
  );

  const endDrag = useCallback(() => {
    drag.current = null;
    setDraggingId(null);
    setDropTarget(null);
  }, [setDropTarget]);

  useEffect(() => {
    if (!draggingId) return;
    const container = list.current!;
    const regularBar = bar.current;
    let frame: number;
    let lastTime = performance.now();
    const scroll = (time: number) => {
      const gesture = drag.current;
      if (!gesture) return;
      if (!gesture.handle.isConnected) {
        endDrag();
        return;
      }
      if (!gesture.pinned && regularBar) {
        const bounds = regularBar.getBoundingClientRect();
        const edge = Math.min(32, bounds.width / 3);
        if (edge && gesture.y >= bounds.top && gesture.y < bounds.bottom) {
          const left = Math.max(0, bounds.left + edge - gesture.x);
          const right = Math.max(0, gesture.x - bounds.right + edge);
          const speed = Math.max(-1, Math.min(1, (right - left) / edge));
          const previous = regularBar.scrollLeft;
          if (speed) regularBar.scrollLeft += speed * Math.min(time - lastTime, 32) * 0.75;
          if (regularBar.scrollLeft !== previous)
            setDropTarget(getDropTarget(container, gesture, isSplit));
        }
      }
      lastTime = time;
      frame = requestAnimationFrame(scroll);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !drag.current?.started) return;
      event.preventDefault();
      endDrag();
    };
    window.addEventListener('keydown', onKeyDown, true);
    frame = requestAnimationFrame(scroll);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      cancelAnimationFrame(frame);
    };
  }, [draggingId, endDrag, isSplit, setDropTarget]);

  const paneState = getPaneStates({ docs, activeId, welcomeTabOpen, settingsOpen, split })[
    paneIndex
  ];
  const paneActiveId = paneState?.activeId ?? null;
  const paneWelcomeOpen = paneState?.welcomeTabOpen ?? false;
  const paneSettingsOpen = paneState?.settingsTabOpen ?? false;
  const paneDocs = getPaneDocs({ docs, activeId, welcomeTabOpen, settingsOpen, split }, paneIndex);

  const pinnedDocs = paneDocs.filter((doc) => doc.pinned);
  const regularTabs: TabEntry[] = [
    ...(paneWelcomeOpen ? [{ kind: 'welcome' as const }] : []),
    ...paneDocs.filter((doc) => !doc.pinned).map((doc) => ({ kind: 'doc' as const, doc })),
    ...(paneSettingsOpen ? [{ kind: 'settings' as const }] : []),
  ];
  const tabs: TabEntry[] = [
    ...pinnedDocs.map((doc) => ({ kind: 'doc' as const, doc })),
    ...regularTabs,
  ];
  const activeIndex = tabs.findIndex((entry) => tabEntryId(entry) === paneActiveId);

  useLayoutEffect(() => {
    const element = bar.current;
    const selected = element?.querySelector('.tab.active');
    if (!element || !selected) return;
    const viewport = element.getBoundingClientRect();
    const tab = selected.getBoundingClientRect();
    if (tab.left < viewport.left) element.scrollLeft += tab.left - viewport.left;
    else if (tab.right > viewport.right) element.scrollLeft += tab.right - viewport.right;
  }, [paneActiveId, activeIndex, tabs.length]);

  useEffect(() => {
    const element = bar.current;
    if (!element) return;
    const scrollTabs = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
        element.scrollWidth <= element.clientWidth
      )
        return;
      const scale =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? element.clientWidth
            : 1;
      element.scrollLeft += event.deltaY * scale;
      event.preventDefault();
    };
    element.addEventListener('wheel', scrollTabs, { passive: false });
    return () => element.removeEventListener('wheel', scrollTabs);
  }, []);

  const closeTabs = (ids: Array<string | null>) => {
    if (ids.includes(null)) closeWelcome(paneIndex);
    if (ids.includes(SETTINGS_TAB_ID)) closeSettings(paneIndex);
    requestCloseTabs(ids.filter((id): id is string => id !== null && id !== SETTINGS_TAB_ID));
  };
  const showError = (error: unknown) =>
    pushToast(isFileError(error) ? describeFileError(error) : String(error));
  const actions: MenuItem[] = [];
  const menuIndex = menu ? tabs.findIndex((entry) => tabEntryId(entry) === menu.id) : -1;
  const menuEntry = menuIndex >= 0 ? tabs[menuIndex] : undefined;
  const target = menuEntry?.kind === 'doc' ? menuEntry.doc : undefined;
  if (menu && menuIndex >= 0) {
    const others = tabs.filter(
      (entry) => tabEntryId(entry) !== menu.id && !(entry.kind === 'doc' && entry.doc.pinned),
    );
    if (target) {
      const leftEntry = tabs[menuIndex - 1];
      const rightEntry = tabs[menuIndex + 1];
      const left = leftEntry?.kind === 'doc' ? leftEntry.doc : undefined;
      const right = rightEntry?.kind === 'doc' ? rightEntry.doc : undefined;
      actions.push(
        { label: target.pinned ? t('unpinTab') : t('pinTab'), run: () => togglePinned(target.id) },
        {
          label: t('moveLeft'),
          disabled: left?.pinned !== target.pinned,
          run: () => left && moveTab(target.id, left.id),
        },
        {
          label: t('moveRight'),
          disabled: right?.pinned !== target.pinned,
          run: () => right && moveTab(target.id, right.id),
        },
        { label: t('splitRight'), separatorBefore: true, run: () => splitTab(target.id, 'right') },
        { label: t('splitDown'), run: () => splitTab(target.id, 'down') },
      );
      if (isSplit) {
        const otherPane: PaneIndex = paneIndex === 0 ? 1 : 0;
        const otherPaneLabel =
          splitDirection === 'down'
            ? t(otherPane === 0 ? 'topPane' : 'bottomPane')
            : t(otherPane === 0 ? 'leftPane' : 'rightPane');
        actions.push({
          label: t('moveToPane', { pane: otherPaneLabel }),
          run: () => moveTabToPane(target.id, otherPane),
        });
      }
    }
    actions.push(
      { label: t('closeTab'), separatorBefore: true, run: () => closeTabs([menu.id]) },
      {
        label: t('closeOtherTabs'),
        disabled: !others.length,
        run: () => closeTabs(others.map((entry) => tabEntryId(entry))),
      },
      {
        label: t('closeTabsToRight'),
        disabled: menuIndex === tabs.length - 1,
        run: () => closeTabs(tabs.slice(menuIndex + 1).map((entry) => tabEntryId(entry))),
      },
    );
    const path = target?.file?.path;
    if (path && !path.startsWith('virtual:')) {
      const relative = relativePath(path, workspace);
      actions.push(
        {
          label: t('revealInSidebar'),
          separatorBefore: true,
          run: () => void revealInExplorer(path).catch(showError),
        },
        {
          label: t('copyRelativePath'),
          disabled: relative === null,
          run: () => relative && void copyText(relative).catch(showError),
        },
        {
          label: t('copyAbsolutePath'),
          run: () => void copyText(absolutePath(path)).catch(showError),
        },
        { label: t(revealLabelKey), run: () => void revealPath(path).catch(showError) },
      );
    }
  }

  const dropHere = dropTarget?.pane === paneIndex ? dropTarget : null;
  const dropOnPaneBar = dropHere !== null && dropHere.id === null;

  const renderTab = (entry: TabEntry) => {
    const doc = entry.kind === 'doc' ? entry.doc : null;
    const isSettings = entry.kind === 'settings';
    const id = tabEntryId(entry);
    const dirty = doc ? isDirty(doc) : false;
    const title = isSettings ? t('settings') : doc ? tabTitle(doc, t) : t('welcomeTab');
    const selected = id === paneActiveId;
    const tinted = selected ? ' active' : '';
    return (
      <div
        key={isSettings ? 'settings' : (doc?.id ?? 'welcome')}
        className={`tab${tinted}${doc?.preview ? ' preview' : ''}${isSettings ? ' tab-settings' : ''}`}
        data-testid={isSettings ? 'tab-settings' : doc ? 'tab' : undefined}
        data-tab-id={doc?.id}
        data-dirty={doc ? String(dirty) : undefined}
        data-pinned={doc ? String(doc.pinned) : undefined}
        data-drag-source={doc && doc.id === draggingId ? true : undefined}
        data-drop-edge={doc && doc.id === dropHere?.id ? dropHere.edge : undefined}
        onClick={(event) => {
          if (event.target === event.currentTarget) activate(id, paneIndex);
        }}
        onDoubleClick={(event) => {
          if (doc && !(event.target as Element).closest('.tab-close')) keepPreview(doc.id);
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
          aria-selected={selected}
          title={doc?.file?.path ?? title}
          onClick={() => activate(id, paneIndex)}
          onPointerDown={(event) => {
            if (!doc || !event.isPrimary || event.button !== 0 || event.ctrlKey || drag.current)
              return;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            drag.current = {
              id: doc.id,
              pane: paneIndex,
              pinned: doc.pinned,
              handle: event.currentTarget,
              pointerId: event.pointerId,
              startX: event.clientX,
              startY: event.clientY,
              x: event.clientX,
              y: event.clientY,
              started: false,
            };
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
            event.preventDefault();
            const box = event.currentTarget.getBoundingClientRect();
            setMenu({ id, x: box.left, y: box.bottom, anchor: event.currentTarget });
          }}
        >
          {isSettings ? (
            <SettingsTabIcon />
          ) : doc?.pinned ? (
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
          {dirty ? <span className="dirty-dot" title={t('unsaved')} /> : null}
        </button>
        <button
          type="button"
          className="tab-close"
          data-testid={doc ? 'tab-close' : undefined}
          aria-label={doc || isSettings ? t('closeNamedTab', { title }) : t('closeWelcomeTab')}
          onClick={(event) => {
            event.stopPropagation();
            event.currentTarget.focus({ preventScroll: true });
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
  };

  const tabList = (
    <div
      ref={list}
      className="tab-list"
      role="tablist"
      aria-label={paneLabel}
      data-tab-list-pane={paneIndex}
      data-dragging={draggingId !== null || undefined}
      data-drop-pane={dropOnPaneBar || undefined}
      onPointerDownCapture={(event) => {
        if (!event.isPrimary) return;
        suppressClick.current = false;
        if (drag.current && !drag.current.handle.isConnected) endDrag();
      }}
      onPointerMove={(event) => {
        const gesture = drag.current;
        if (!gesture || gesture.pointerId !== event.pointerId) return;
        gesture.x = event.clientX;
        gesture.y = event.clientY;
        if (!gesture.started) {
          if (Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 5) return;
          gesture.started = true;
          suppressClick.current = true;
          setDraggingId(gesture.id);
        }
        setDropTarget(getDropTarget(event.currentTarget, gesture, isSplit));
      }}
      onPointerUp={(event) => {
        const gesture = drag.current;
        if (!gesture || gesture.pointerId !== event.pointerId) return;
        const drop = gesture.started
          ? getDropTarget(
              event.currentTarget,
              { ...gesture, x: event.clientX, y: event.clientY },
              isSplit,
            )
          : null;
        endDrag();
        if (!drop) return;
        if (drop.pane === gesture.pane && drop.id) {
          moveTab(gesture.id, drop.id);
        } else if (drop.pane !== gesture.pane) {
          moveTabToPane(gesture.id, drop.pane, drop.id ?? undefined, drop.edge);
        }
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) endDrag();
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current || event.detail === 0) return;
        suppressClick.current = false;
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && drag.current?.started) {
          event.preventDefault();
          endDrag();
          return;
        }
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
    >
      {pinnedDocs.length ? (
        <div className="tab-pinned-group" data-testid="tab-pinned-group">
          {pinnedDocs.map((doc) => renderTab({ kind: 'doc', doc }))}
        </div>
      ) : null}
      <div
        ref={bar}
        className="tab-bar"
        data-testid="tab-bar"
        onDoubleClick={(event) => {
          if (event.target === event.currentTarget)
            useAppStore.getState().openNewMarkdown(paneIndex);
        }}
      >
        {regularTabs.map((entry) => renderTab(entry))}
      </div>
      {menu && actions.length ? (
        <ContextMenu
          target={menu}
          label={
            menuEntry?.kind === 'settings'
              ? t('settings')
              : target
                ? tabTitle(target, t)
                : t('welcomeTab')
          }
          items={actions}
          close={(restoreFocus) => {
            setMenu(null);
            if (restoreFocus) menu.anchor.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </div>
  );

  return (
    <div className="tab-strip" ref={strip}>
      <div className="tab-navigation">
        {([-1, 1] as const).map((step) => {
          const index = activeIndex + step;
          const label = step < 0 ? t('previousTab') : t('nextTab');
          return (
            <button
              className="icon-button"
              key={step}
              type="button"
              aria-label={label}
              title={label}
              disabled={index < 0 || index >= tabs.length}
              onClick={() => {
                const entry = tabs[index];
                if (entry) activate(tabEntryId(entry), paneIndex);
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d={step < 0 ? 'm10 3-5 5 5 5' : 'm6 3 5 5-5 5'} />
              </svg>
            </button>
          );
        })}
      </div>
      {tabList}
    </div>
  );
}
