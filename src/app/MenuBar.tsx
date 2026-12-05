import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { isTextDocument } from '../documents/model';
import {
  getActivePaneIndex,
  getPaneStates,
  hasBlockingDialog,
  useAppStore,
} from '../documents/store';
import { describeFileError } from '../shared/errors';
import { useTranslation } from '../shared/i18n/react';
import { isFileError, type RecentEntry } from '../shared/types';
import { minimizeWindow, toggleWindowFullscreen } from './windowChrome';

type MenuActionName = Parameters<ReturnType<typeof useAppStore.getState>['runMenuAction']>[0];
type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';

type MenuCommand =
  | { type: 'action'; action: MenuActionName }
  | { type: 'recent'; entry: RecentEntry }
  | { type: 'edit'; command: EditCommand }
  | { type: 'fullscreen' }
  | { type: 'minimize' }
  | { type: 'noop' };

type MenuActionItem = {
  kind: 'item';
  id: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  command: MenuCommand;
};

type MenuSeparatorItem = {
  kind: 'separator';
  id: string;
};

type MenuSubmenuItem = {
  kind: 'submenu';
  id: string;
  label: string;
  items: MenuEntry[];
};

type MenuEntry = MenuActionItem | MenuSeparatorItem | MenuSubmenuItem;

type MenuRootItem = {
  id: string;
  label: string;
  brand?: boolean;
  items: MenuEntry[];
};

interface MenuRuntimeState {
  enterOnOpen: WeakSet<HTMLElement>;
  endOnOpen: WeakSet<HTMLElement>;
  pointerTrigger: HTMLElement | null;
  suppressPreview: WeakSet<HTMLElement>;
  hoverOpenedAt: WeakMap<HTMLElement, number>;
  windowBlurGuard: boolean;
  submenuTimer: number | null;
  lastFocusedOutside: HTMLElement | null;
}

const barRuntimes = new WeakMap<HTMLElement, MenuRuntimeState>();

function getRuntime(bar: HTMLElement): MenuRuntimeState {
  let rt = barRuntimes.get(bar);
  if (!rt) {
    rt = {
      enterOnOpen: new WeakSet<HTMLElement>(),
      endOnOpen: new WeakSet<HTMLElement>(),
      pointerTrigger: null,
      suppressPreview: new WeakSet<HTMLElement>(),
      hoverOpenedAt: new WeakMap<HTMLElement, number>(),
      windowBlurGuard: false,
      submenuTimer: null,
      lastFocusedOutside: null,
    };
    barRuntimes.set(bar, rt);
  }
  return rt;
}

const supportsPopover =
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
const supportsInvoker =
  typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;
const supportsFocusgroup =
  typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
const supportsAnchorPositioning =
  typeof CSS !== 'undefined' &&
  typeof CSS.supports === 'function' &&
  CSS.supports('position-area: block-end');
const supportsToggleSource =
  typeof ToggleEvent !== 'undefined' && 'source' in ToggleEvent.prototype;

interface PopoverElement extends HTMLElement {
  showPopover(options?: { source?: HTMLElement }): void;
  hidePopover(): void;
}

function asPopover(el: HTMLElement | null): PopoverElement | null {
  return el as PopoverElement | null;
}

function findMenuBar(el: HTMLElement | null): HTMLDivElement | null {
  const bar = el?.closest('.app-menubar');
  return bar instanceof HTMLDivElement ? bar : null;
}

function isPopoverOpen(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (supportsPopover) {
    try {
      return el.matches(':popover-open');
    } catch {
      return el.dataset.popoverOpen === 'true';
    }
  }
  return el.dataset.popoverOpen === 'true';
}

function setMenuOpenFallback(el: HTMLElement, open: boolean): void {
  if (open) {
    el.dataset.popoverOpen = 'true';
    el.style.display = 'block';
  } else {
    delete el.dataset.popoverOpen;
    el.style.display = '';
    el.querySelectorAll<HTMLElement>('[data-popover-open="true"]').forEach((child) => {
      delete child.dataset.popoverOpen;
      child.style.display = '';
      const trigger = child.previousElementSibling;
      if (trigger instanceof HTMLElement) trigger.setAttribute('aria-expanded', 'false');
    });
  }
  const trigger = el.previousElementSibling;
  if (trigger instanceof HTMLElement) {
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
}

function openPopoverElement(el: HTMLElement, source: HTMLElement): void {
  if (isPopoverOpen(el)) return;
  if (supportsAnchorPositioning && !supportsToggleSource) {
    const anchorName = `--mivark-anchor-${source.id}`;
    (source.style as CSSStyleDeclaration & { anchorName?: string }).anchorName = anchorName;
    (el.style as CSSStyleDeclaration & { positionAnchor?: string }).positionAnchor = anchorName;
  }
  const pop = asPopover(el);
  if (supportsPopover && pop && typeof pop.showPopover === 'function') {
    try {
      pop.showPopover({ source });
      return;
    } catch {
      // Fall back to attribute toggle if popover API rejects in a test environment.
    }
  }
  setMenuOpenFallback(el, true);
}

function closePopoverElement(el: HTMLElement): void {
  if (!isPopoverOpen(el)) return;
  const pop = asPopover(el);
  if (supportsPopover && pop && typeof pop.hidePopover === 'function') {
    try {
      pop.hidePopover();
      return;
    } catch {
      // Fall back to attribute toggle if popover API rejects in a test environment.
    }
  }
  setMenuOpenFallback(el, false);
}

function positionPopoverFallback(
  popover: HTMLElement,
  trigger: HTMLElement,
  isSubmenu: boolean,
): void {
  if (supportsAnchorPositioning) return;
  const margin = 4;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const triggerRect = trigger.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();

  let left: number;
  let top: number;
  if (isSubmenu) {
    left = triggerRect.right + 2;
    if (left + popRect.width > vw - margin && triggerRect.left - popRect.width - 2 >= margin) {
      left = triggerRect.left - popRect.width - 2;
    }
    top = triggerRect.top - 4;
  } else {
    left = triggerRect.left;
    top = triggerRect.bottom + 2;
    if (top + popRect.height > vh - margin && triggerRect.top - popRect.height - 2 >= margin) {
      top = triggerRect.top - popRect.height - 2;
    }
  }

  left = Math.max(margin, Math.min(left, Math.max(margin, vw - popRect.width - margin)));
  top = Math.max(margin, Math.min(top, Math.max(margin, vh - popRect.height - margin)));
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

function pathLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

function buildPathEntries(
  paths: string[],
  emptyLabel: string,
  directory: boolean,
  idPrefix: string,
): MenuEntry[] {
  const filtered = paths.filter((path) => path.length > 0);
  if (!filtered.length) {
    return [
      {
        kind: 'item',
        id: `${idPrefix}-empty`,
        label: emptyLabel,
        disabled: true,
        command: { type: 'noop' },
      },
    ];
  }
  const counts = new Map<string, number>();
  for (const path of filtered) {
    const base = pathLabel(path);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return filtered.map((path, index) => {
    const base = pathLabel(path);
    const label = (counts.get(base) ?? 0) > 1 ? path : base;
    return {
      kind: 'item',
      id: `${idPrefix}-${index}`,
      label,
      command: { type: 'recent', entry: { path, directory } },
    };
  });
}

function getEnabledItems(list: HTMLElement): HTMLButtonElement[] {
  return [...list.querySelectorAll<HTMLButtonElement>('button')].filter(
    (btn) =>
      btn.closest('.app-menu-list') === list &&
      !btn.disabled &&
      btn.getAttribute('aria-disabled') !== 'true',
  );
}

function getRootTriggers(bar: HTMLElement | null): HTMLButtonElement[] {
  if (!bar) return [];
  return [...bar.children].filter(
    (child): child is HTMLButtonElement =>
      child instanceof HTMLButtonElement && child.classList.contains('app-menubar-trigger'),
  );
}

function closeMenusInBar(bar: HTMLElement | null): void {
  if (!bar) return;
  const rt = getRuntime(bar);
  if (rt.submenuTimer !== null) {
    window.clearTimeout(rt.submenuTimer);
    rt.submenuTimer = null;
  }
  bar.querySelectorAll<HTMLElement>('.app-menu-popover').forEach((pop) => {
    closePopoverElement(pop);
  });
}

function handlePopoverOpened(bar: HTMLElement, popover: HTMLElement, trigger: HTMLElement): void {
  const isSubmenu = !trigger.classList.contains('app-menubar-trigger');
  trigger.setAttribute('aria-expanded', 'true');
  positionPopoverFallback(popover, trigger, isSubmenu);

  const list = popover.firstElementChild;
  if (!(list instanceof HTMLElement)) return;
  const rt = getRuntime(bar);

  if (rt.enterOnOpen.has(popover) || rt.endOnOpen.has(popover)) {
    const focusEnd = rt.endOnOpen.has(popover);
    rt.enterOnOpen.delete(popover);
    rt.endOnOpen.delete(popover);
    const items = getEnabledItems(list);
    const target = focusEnd ? items.at(-1) : items[0];
    target?.focus({ preventScroll: true });
  } else if (rt.pointerTrigger === trigger) {
    rt.pointerTrigger = null;
    trigger.focus({ preventScroll: true });
  }
}

function handlePopoverClosed(bar: HTMLElement, popover: HTMLElement, trigger: HTMLElement): void {
  const rt = getRuntime(bar);
  trigger.setAttribute('aria-expanded', 'false');
  rt.enterOnOpen.delete(popover);
  rt.endOnOpen.delete(popover);
  if (rt.pointerTrigger === trigger) {
    rt.pointerTrigger = null;
  }
  popover.querySelectorAll<HTMLElement>('.app-menu-popover').forEach((child) => {
    closePopoverElement(child);
  });
}

function startSafeTriangleBridge(
  submenu: HTMLElement,
  event: React.PointerEvent<HTMLButtonElement>,
): void {
  if (typeof window === 'undefined' || !window.matchMedia?.('(hover: hover)').matches) return;
  if (!isPopoverOpen(submenu)) return;
  const rect = submenu.getBoundingClientRect();
  const left = event.clientX < rect.left;
  if (!left && event.clientX <= rect.right) return;
  submenu.style.setProperty('--pointer-x', `${event.clientX - rect.left}px`);
  submenu.style.setProperty('--pointer-y', `${event.clientY - rect.top}px`);
  submenu.dataset.bridge = '';

  let timer: number | undefined;
  let lastX = event.clientX;
  const stop = () => {
    window.clearTimeout(timer);
    submenu.removeEventListener('pointermove', extend);
    submenu.removeEventListener('toggle', stop);
    submenu.removeAttribute('data-bridge');
  };
  const extend = ({ target, clientX }: PointerEvent) => {
    if (target !== submenu || (left ? clientX < lastX : clientX > lastX)) {
      stop();
      return;
    }
    lastX = clientX;
    window.clearTimeout(timer);
    timer = window.setTimeout(stop, 300);
  };
  timer = window.setTimeout(stop, 300);
  submenu.addEventListener('pointermove', extend);
  submenu.addEventListener('toggle', stop, { once: true });
}

function invokerPropsFor(id: string): Record<string, string> {
  return supportsInvoker
    ? { commandfor: id, command: 'toggle-popover' }
    : supportsPopover
      ? { popovertarget: id }
      : {};
}

function BrandMark(): React.ReactElement {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const bgId = `mivark-title-bg-${uid}`;
  const foldId = `mivark-title-fold-${uid}`;
  return (
    <svg
      className="app-menubar-brand-icon"
      viewBox="0 0 64 64"
      width="16"
      height="16"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#0e2260" />
          <stop offset="1" stopColor="#061238" />
        </linearGradient>
        <linearGradient id={foldId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#2563eb" />
          <stop offset="1" stopColor="#0f3ac4" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14" fill={`url(#${bgId})`} />
      <path d="M16 44V20l10 14-10 10Z" fill={`url(#${foldId})`} />
      <path d="M48 44V20L38 34l10 10Z" fill={`url(#${foldId})`} />
      <path
        d="M14 45V20c0-1.6 1.9-2.4 3.1-1.3L32 33.4l14.9-14.7c1.2-1.1 3.1-.3 3.1 1.3v25h-7.5V29.5L34.2 37.8a3.1 3.1 0 0 1-4.4 0L21.5 29.5V45H14Z"
        fill="#f8fafc"
      />
    </svg>
  );
}

interface MenuEntriesProps {
  entries: MenuEntry[];
  rootIndex: number;
  baseId: string;
  onMoveToRoot: (fromTrigger: HTMLButtonElement, delta: -1 | 1) => void;
  onExecute: (bar: HTMLElement | null, rootIndex: number, command: MenuCommand) => void;
}

function MenuEntries({
  entries,
  rootIndex,
  baseId,
  onMoveToRoot,
  onExecute,
}: MenuEntriesProps): React.ReactElement {
  return (
    <>
      {entries.map((entry) => {
        if (entry.kind === 'separator') {
          return <hr key={entry.id} className="app-menu-separator" />;
        }

        if (entry.kind === 'submenu') {
          const subTriggerId = `${baseId}-${entry.id}-trigger`;
          const subPopoverId = `${baseId}-${entry.id}-menu`;
          return (
            <Fragment key={entry.id}>
              <button
                id={subTriggerId}
                type="button"
                className="app-menu-item app-menu-submenu-trigger"
                aria-haspopup="menu"
                aria-expanded="false"
                {...invokerPropsFor(subPopoverId)}
                onPointerDown={(event) => {
                  if (!event.isPrimary) return;
                  const bar = findMenuBar(event.currentTarget);
                  if (!bar) return;
                  const rt = getRuntime(bar);
                  rt.pointerTrigger = event.currentTarget;
                  if (document.activeElement !== event.currentTarget) {
                    rt.suppressPreview.add(event.currentTarget);
                  }
                }}
                onClick={(event) => {
                  const trigger = event.currentTarget;
                  const bar = findMenuBar(trigger);
                  const popover = trigger.nextElementSibling;
                  if (!bar || !(popover instanceof HTMLElement)) return;
                  const rt = getRuntime(bar);
                  if (isPopoverOpen(popover)) {
                    const hoveredAt = rt.hoverOpenedAt.get(popover);
                    if (hoveredAt !== undefined && Date.now() - hoveredAt < 350) {
                      rt.hoverOpenedAt.delete(popover);
                      event.preventDefault();
                      return;
                    }
                  }
                  if (supportsInvoker) return;
                  if (!supportsPopover) {
                    if (isPopoverOpen(popover)) {
                      closePopoverElement(popover);
                      handlePopoverClosed(bar, popover, trigger);
                    } else {
                      openPopoverElement(popover, trigger);
                      handlePopoverOpened(bar, popover, trigger);
                    }
                  }
                }}
                onFocus={(event) => {
                  const trigger = event.currentTarget;
                  const bar = findMenuBar(trigger);
                  if (!bar) return;
                  const rt = getRuntime(bar);
                  if (rt.windowBlurGuard) return;
                  if (rt.suppressPreview.has(trigger)) {
                    rt.suppressPreview.delete(trigger);
                    return;
                  }
                  const popover = trigger.nextElementSibling;
                  if (!(popover instanceof HTMLElement)) return;
                  if (
                    event.relatedTarget instanceof Node &&
                    popover.contains(event.relatedTarget)
                  ) {
                    return;
                  }
                  const parentList = trigger.closest('.app-menu-list');
                  parentList
                    ?.querySelectorAll<HTMLElement>('.app-menu-popover')
                    .forEach((sibling) => {
                      if (sibling !== popover && isPopoverOpen(sibling)) {
                        closePopoverElement(sibling);
                      }
                    });
                  if (!isPopoverOpen(popover)) {
                    rt.hoverOpenedAt.set(popover, Date.now());
                    openPopoverElement(popover, trigger);
                    if (!supportsPopover) handlePopoverOpened(bar, popover, trigger);
                  }
                }}
                onBlur={(event) => {
                  const trigger = event.currentTarget;
                  const popover = trigger.nextElementSibling;
                  if (!(popover instanceof HTMLElement) || !isPopoverOpen(popover)) return;
                  const next = event.relatedTarget;
                  if (next instanceof Node && popover.contains(next)) return;
                  if (next instanceof Node && trigger.closest('.app-menu-list')?.contains(next)) {
                    closePopoverElement(popover);
                  }
                }}
                onPointerMove={(event) => {
                  if (event.pointerType === 'touch') return;
                  const item = event.currentTarget;
                  const bar = findMenuBar(item);
                  if (!bar) return;
                  const atPoint = document.elementFromPoint?.(event.clientX, event.clientY);
                  if (atPoint && !item.contains(atPoint)) return;
                  if (document.activeElement !== item) {
                    item.focus({ preventScroll: true });
                  }
                  const popover = item.nextElementSibling;
                  const rt = getRuntime(bar);
                  if (popover instanceof HTMLElement && !isPopoverOpen(popover)) {
                    if (rt.submenuTimer !== null) window.clearTimeout(rt.submenuTimer);
                    rt.submenuTimer = window.setTimeout(() => {
                      rt.submenuTimer = null;
                      if (document.activeElement === item && !isPopoverOpen(popover)) {
                        rt.hoverOpenedAt.set(popover, Date.now());
                        openPopoverElement(popover, item);
                        if (!supportsPopover) handlePopoverOpened(bar, popover, item);
                      }
                    }, 120);
                  }
                }}
                onPointerLeave={(event) => {
                  const bar = findMenuBar(event.currentTarget);
                  if (bar) {
                    const rt = getRuntime(bar);
                    if (rt.submenuTimer !== null) {
                      window.clearTimeout(rt.submenuTimer);
                      rt.submenuTimer = null;
                    }
                  }
                  const popover = event.currentTarget.nextElementSibling;
                  if (popover instanceof HTMLElement) {
                    startSafeTriangleBridge(popover, event);
                  }
                }}
                onKeyDown={(event) => {
                  const trigger = event.currentTarget;
                  const bar = findMenuBar(trigger);
                  const popover = trigger.nextElementSibling;
                  if (!bar || !(popover instanceof HTMLElement)) return;
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (isPopoverOpen(popover)) {
                      const list = popover.firstElementChild;
                      if (list instanceof HTMLElement) {
                        getEnabledItems(list)[0]?.focus({ preventScroll: true });
                      }
                    } else {
                      getRuntime(bar).enterOnOpen.add(popover);
                      openPopoverElement(popover, trigger);
                      if (!supportsPopover) handlePopoverOpened(bar, popover, trigger);
                    }
                  }
                }}
              >
                <span className="app-menu-label">{entry.label}</span>
                <span className="app-menu-hint" aria-hidden="true">
                  ›
                </span>
              </button>
              <div
                id={subPopoverId}
                {...({ popover: 'auto' } as React.HTMLAttributes<HTMLDivElement>)}
                className="app-menu-popover app-submenu-popover"
                onKeyDown={(event) => {
                  const subPopover = event.currentTarget;
                  const bar = findMenuBar(subPopover);
                  const subTrigger = subPopover.previousElementSibling;
                  if (!bar || !(subTrigger instanceof HTMLButtonElement)) return;
                  const rt = getRuntime(bar);

                  if (event.key === 'Escape' || event.key === 'ArrowLeft') {
                    event.preventDefault();
                    event.stopPropagation();
                    rt.suppressPreview.add(subTrigger);
                    closePopoverElement(subPopover);
                    if (!supportsPopover) handlePopoverClosed(bar, subPopover, subTrigger);
                    subTrigger.focus({ preventScroll: true });
                  } else if (event.key === 'ArrowRight') {
                    const target = event.target;
                    if (
                      target instanceof HTMLElement &&
                      target.classList.contains('app-menu-submenu-trigger')
                    ) {
                      return;
                    }
                    event.preventDefault();
                    event.stopPropagation();
                    const rootTrigger = getRootTriggers(bar)[rootIndex];
                    if (rootTrigger) onMoveToRoot(rootTrigger, 1);
                  } else if (event.key === 'Tab') {
                    const rootTrigger = getRootTriggers(bar)[rootIndex];
                    if (rootTrigger) {
                      rt.suppressPreview.add(rootTrigger);
                      rootTrigger.focus({ preventScroll: true });
                    }
                    closeMenusInBar(bar);
                  }
                }}
              >
                <div
                  {...({ focusgroup: 'menu nomemory' } as React.HTMLAttributes<HTMLDivElement>)}
                  aria-labelledby={subTriggerId}
                  className="app-menu-list"
                >
                  <MenuEntries
                    entries={entry.items}
                    rootIndex={rootIndex}
                    baseId={baseId}
                    onMoveToRoot={onMoveToRoot}
                    onExecute={onExecute}
                  />
                </div>
              </div>
            </Fragment>
          );
        }

        return (
          <button
            key={entry.id}
            type="button"
            className="app-menu-item"
            disabled={entry.disabled}
            onPointerMove={(event) => {
              if (event.pointerType === 'touch' || entry.disabled) return;
              const item = event.currentTarget;
              const bar = findMenuBar(item);
              const atPoint = document.elementFromPoint?.(event.clientX, event.clientY);
              if (atPoint && !item.contains(atPoint)) return;
              if (bar) {
                const rt = getRuntime(bar);
                if (rt.submenuTimer !== null) {
                  window.clearTimeout(rt.submenuTimer);
                  rt.submenuTimer = null;
                }
              }
              const list = item.closest('.app-menu-list');
              list?.querySelectorAll<HTMLElement>('.app-menu-popover').forEach((sub) => {
                if (isPopoverOpen(sub)) closePopoverElement(sub);
              });
              if (document.activeElement !== item) {
                item.focus({ preventScroll: true });
              }
            }}
            onClick={(event) => {
              if (entry.disabled) return;
              onExecute(findMenuBar(event.currentTarget), rootIndex, entry.command);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                event.stopPropagation();
                if (entry.disabled) return;
                onExecute(findMenuBar(event.currentTarget), rootIndex, entry.command);
              }
            }}
          >
            <span className="app-menu-label">{entry.label}</span>
            {entry.shortcut ? (
              <span className="app-menu-hint" aria-hidden="true">
                {entry.shortcut}
              </span>
            ) : null}
          </button>
        );
      })}
    </>
  );
}

export function MenuBar(): React.ReactElement {
  const t = useTranslation();
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const docs = useAppStore((s) => s.docs);
  const activeId = useAppStore((s) => s.activeId);
  const split = useAppStore((s) => s.split);
  const hasExplorer = useAppStore((s) => s.workspaceDir !== null || s.explorerReveal !== null);
  const welcomeTabOpen = useAppStore((s) => s.welcomeTabOpen);
  const recentFiles = useAppStore((s) => s.recentFiles);
  const recentFilesEnabled = useAppStore((s) => s.prefs.recentFilesEnabled);
  const projects = useAppStore((s) => s.projects);
  const dialogOpen = useAppStore(hasBlockingDialog);

  const menubarRef = useRef<HTMLDivElement>(null);
  const [rovingIndex, setRovingIndex] = useState(0);

  const activeDoc = docs.find((d) => d.id === activeId) ?? null;
  const activePane = getPaneStates({ docs, activeId, welcomeTabOpen, split })[
    getActivePaneIndex({ split })
  ];
  const canSaveActive = Boolean(activeDoc && isTextDocument(activeDoc) && !activeDoc.paged);
  const canSaveAny = docs.some((doc) => isTextDocument(doc) && !doc.paged);
  const canCloseTab = Boolean(activeDoc || activePane?.welcomeTabOpen || split);
  const isSplit = split !== null;

  const executeCommand = useCallback(
    (bar: HTMLElement | null, rootIndex: number, command: MenuCommand) => {
      const store = useAppStore.getState();
      if (hasBlockingDialog(store)) return;

      if (bar && command.type !== 'edit') {
        const rootTrigger = getRootTriggers(bar)[rootIndex];
        if (rootTrigger) getRuntime(bar).suppressPreview.add(rootTrigger);
      }
      closeMenusInBar(bar);

      switch (command.type) {
        case 'noop':
          return;
        case 'action':
          void store.runMenuAction(command.action);
          return;
        case 'recent':
          void store.openRecent(command.entry).catch((error: unknown) => {
            store.pushToast(
              t('openFailed', {
                error: isFileError(error) ? describeFileError(error) : String(error),
              }),
            );
          });
          return;
        case 'fullscreen':
          void toggleWindowFullscreen();
          return;
        case 'minimize':
          void minimizeWindow();
          return;
        case 'edit': {
          const target = bar ? getRuntime(bar).lastFocusedOutside : null;
          if (target && target.isConnected) {
            target.focus({ preventScroll: true });
          } else {
            document
              .querySelector<HTMLElement>(
                '[data-active-pane="true"] [contenteditable="true"], [data-active-pane="true"] .cm-content, main [contenteditable="true"], main .cm-content, main',
              )
              ?.focus({ preventScroll: true });
          }
          if (command.command === 'paste') {
            const pasted = document.execCommand?.('paste') ?? false;
            if (!pasted && navigator.clipboard?.readText) {
              void navigator.clipboard
                .readText()
                .then((text) => {
                  if (text) document.execCommand?.('insertText', false, text);
                })
                .catch(() => undefined);
            }
            return;
          }
          try {
            document.execCommand?.(command.command);
          } catch {
            // Ignore execCommand failures when no editable selection exists.
          }
          return;
        }
      }
    },
    [t],
  );

  const menus: MenuRootItem[] = useMemo(() => {
    const recentFilePaths = recentFilesEnabled
      ? recentFiles
          .filter((entry) => !entry.directory && entry.path)
          .slice(0, 10)
          .map((entry) => entry.path)
      : [];
    const recentFolderPaths = recentFilesEnabled
      ? recentFiles
          .filter((entry) => entry.directory && entry.path)
          .slice(0, 10)
          .map((entry) => entry.path)
      : [];

    return [
      {
        id: 'app',
        label: 'Mivark',
        brand: true,
        items: [
          {
            kind: 'item',
            id: 'about',
            label: t('about'),
            command: { type: 'action', action: 'about' },
          },
          {
            kind: 'item',
            id: 'settings',
            label: t('menuSettings'),
            shortcut: 'Ctrl+,',
            command: { type: 'action', action: 'settings' },
          },
          { kind: 'separator', id: 'app-sep-1' },
          {
            kind: 'item',
            id: 'quit',
            label: t('quit'),
            shortcut: 'Alt+F4',
            command: { type: 'action', action: 'quit' },
          },
        ],
      },
      {
        id: 'file',
        label: t('menuFile'),
        items: [
          {
            kind: 'item',
            id: 'open',
            label: t('menuOpenFile'),
            shortcut: 'Ctrl+O',
            command: { type: 'action', action: 'open' },
          },
          {
            kind: 'item',
            id: 'quick-open',
            label: t('menuQuickOpen'),
            shortcut: 'Ctrl+P',
            command: { type: 'action', action: 'quick-open' },
          },
          {
            kind: 'item',
            id: 'open-folder',
            label: t('menuOpenFolder'),
            shortcut: 'Ctrl+Alt+O',
            command: { type: 'action', action: 'open-folder' },
          },
          {
            kind: 'submenu',
            id: 'recent-files',
            label: t('recentFiles'),
            items: buildPathEntries(recentFilePaths, t('noMenuHistory'), false, 'recent-file'),
          },
          {
            kind: 'submenu',
            id: 'recent-folders',
            label: t('recentFolders'),
            items: buildPathEntries(recentFolderPaths, t('noMenuHistory'), true, 'recent-folder'),
          },
          {
            kind: 'submenu',
            id: 'projects',
            label: t('projects'),
            items: buildPathEntries(projects, t('noMenuProjects'), true, 'project'),
          },
          {
            kind: 'item',
            id: 'new',
            label: t('newFile'),
            shortcut: 'Ctrl+N',
            command: { type: 'action', action: 'new' },
          },
          {
            kind: 'item',
            id: 'new-json',
            label: t('newJson'),
            command: { type: 'action', action: 'new-json' },
          },
          {
            kind: 'item',
            id: 'new-window',
            label: t('newWindow'),
            shortcut: 'Ctrl+Shift+N',
            command: { type: 'action', action: 'new-window' },
          },
          { kind: 'separator', id: 'file-sep-1' },
          {
            kind: 'item',
            id: 'save',
            label: t('save'),
            shortcut: 'Ctrl+S',
            disabled: !canSaveActive,
            command: { type: 'action', action: 'save' },
          },
          {
            kind: 'item',
            id: 'save-as',
            label: t('saveAs'),
            shortcut: 'Ctrl+Shift+S',
            disabled: !canSaveActive,
            command: { type: 'action', action: 'save-as' },
          },
          {
            kind: 'item',
            id: 'save-all',
            label: t('saveAll'),
            shortcut: 'Ctrl+Alt+S',
            disabled: !canSaveAny,
            command: { type: 'action', action: 'save-all' },
          },
          { kind: 'separator', id: 'file-sep-2' },
          {
            kind: 'item',
            id: 'close-tab',
            label: t('menuCloseTab'),
            shortcut: 'Ctrl+W',
            disabled: !canCloseTab,
            command: { type: 'action', action: 'close-tab' },
          },
          {
            kind: 'item',
            id: 'close-folder',
            label: t('closeFolder'),
            disabled: !hasExplorer,
            command: { type: 'action', action: 'close-folder' },
          },
        ],
      },
      {
        id: 'edit',
        label: t('edit'),
        items: [
          {
            kind: 'item',
            id: 'undo',
            label: t('undo'),
            shortcut: 'Ctrl+Z',
            command: { type: 'edit', command: 'undo' },
          },
          {
            kind: 'item',
            id: 'redo',
            label: t('redo'),
            shortcut: 'Ctrl+Y',
            command: { type: 'edit', command: 'redo' },
          },
          { kind: 'separator', id: 'edit-sep-1' },
          {
            kind: 'item',
            id: 'cut',
            label: t('cut'),
            shortcut: 'Ctrl+X',
            command: { type: 'edit', command: 'cut' },
          },
          {
            kind: 'item',
            id: 'copy',
            label: t('copyStandard'),
            shortcut: 'Ctrl+C',
            command: { type: 'edit', command: 'copy' },
          },
          {
            kind: 'item',
            id: 'paste',
            label: t('paste'),
            shortcut: 'Ctrl+V',
            command: { type: 'edit', command: 'paste' },
          },
          {
            kind: 'item',
            id: 'select-all',
            label: t('selectAll'),
            shortcut: 'Ctrl+A',
            command: { type: 'edit', command: 'selectAll' },
          },
        ],
      },
      {
        id: 'view',
        label: t('view'),
        items: [
          {
            kind: 'item',
            id: 'open-welcome',
            label: t('openWelcome'),
            command: { type: 'action', action: 'open-welcome' },
          },
          {
            kind: 'item',
            id: 'toggle-sidebar',
            label: t('toggleSidebar'),
            shortcut: 'Ctrl+Shift+E',
            disabled: !hasExplorer,
            command: { type: 'action', action: 'toggle-sidebar' },
          },
          { kind: 'separator', id: 'view-sep-split' },
          {
            kind: 'item',
            id: 'split-right',
            label: t('splitRight'),
            shortcut: 'Ctrl+\\',
            disabled: !activeDoc,
            command: { type: 'action', action: 'split-right' },
          },
          {
            kind: 'item',
            id: 'split-down',
            label: t('splitDown'),
            disabled: !activeDoc,
            command: { type: 'action', action: 'split-down' },
          },
          {
            kind: 'item',
            id: 'focus-other-pane',
            label: t('focusOtherPane'),
            disabled: !isSplit,
            command: { type: 'action', action: 'focus-other-pane' },
          },
          {
            kind: 'item',
            id: 'close-pane',
            label: t('closeActivePane'),
            disabled: !isSplit,
            command: { type: 'action', action: 'close-pane' },
          },
          { kind: 'separator', id: 'view-sep-1' },
          {
            kind: 'item',
            id: 'toggle-fullscreen',
            label: t('toggleFullscreen'),
            shortcut: 'F11',
            command: { type: 'fullscreen' },
          },
          {
            kind: 'item',
            id: 'minimize',
            label: t('minimize'),
            command: { type: 'minimize' },
          },
        ],
      },
    ];
  }, [
    activeDoc,
    canCloseTab,
    canSaveActive,
    canSaveAny,
    hasExplorer,
    isSplit,
    projects,
    recentFiles,
    recentFilesEnabled,
    t,
  ]);

  const moveToRootTrigger = useCallback((fromTrigger: HTMLButtonElement, delta: -1 | 1) => {
    const bar = findMenuBar(fromTrigger);
    if (!bar) return;
    const triggers = getRootTriggers(bar);
    const index = triggers.indexOf(fromTrigger);
    if (index < 0 || !triggers.length) return;
    const nextIndex = (index + delta + triggers.length) % triggers.length;
    const nextTrigger = triggers[nextIndex];
    if (!nextTrigger) return;
    setRovingIndex(nextIndex);
    triggers.forEach((btn, i) => {
      btn.tabIndex = i === nextIndex ? 0 : -1;
    });
    closeMenusInBar(bar);
    getRuntime(bar).suppressPreview.delete(nextTrigger);
    nextTrigger.focus({ preventScroll: true });
    const nextPopover = nextTrigger.nextElementSibling;
    if (nextPopover instanceof HTMLElement && !isPopoverOpen(nextPopover)) {
      openPopoverElement(nextPopover, nextTrigger);
      if (!supportsPopover) handlePopoverOpened(bar, nextPopover, nextTrigger);
      else positionPopoverFallback(nextPopover, nextTrigger, false);
    }
  }, []);

  useEffect(() => {
    if (dialogOpen) closeMenusInBar(menubarRef.current);
  }, [dialogOpen]);

  useEffect(() => {
    const bar = menubarRef.current;
    if (!bar) return;
    const rt = getRuntime(bar);
    let focusTimer: number | undefined;
    const onWindowBlur = () => {
      rt.windowBlurGuard = true;
      closeMenusInBar(bar);
    };
    const onWindowFocus = () => {
      window.clearTimeout(focusTimer);
      focusTimer = window.setTimeout(() => {
        rt.windowBlurGuard = false;
      }, 0);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (bar.contains(target)) return;
      rt.lastFocusedOutside = target;
      closeMenusInBar(bar);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || bar.contains(event.target)) return;
      closeMenusInBar(bar);
    };

    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, []);

  useEffect(() => {
    const bar = menubarRef.current;
    if (!bar) return;

    const cleanups: Array<() => void> = [];
    bar.querySelectorAll<HTMLElement>('.app-menu-popover').forEach((popover) => {
      const trigger = popover.previousElementSibling;
      if (!(trigger instanceof HTMLElement)) return;

      if (supportsPopover) {
        const onToggle = (event: Event) => {
          const toggle = event as ToggleEvent;
          if (toggle.newState === 'open') {
            handlePopoverOpened(bar, popover, trigger);
          } else {
            handlePopoverClosed(bar, popover, trigger);
          }
        };
        popover.addEventListener('toggle', onToggle);
        cleanups.push(() => popover.removeEventListener('toggle', onToggle));
      }
    });

    if (!supportsFocusgroup) {
      bar.querySelectorAll<HTMLElement>('.app-menu-list').forEach((list) => {
        list.setAttribute('role', 'menu');
        list.querySelectorAll<HTMLButtonElement>('button:not([role])').forEach((btn) => {
          if (btn.closest('.app-menu-list') === list) {
            btn.setAttribute('role', 'menuitem');
          }
        });
        const onKeyDown = (event: KeyboardEvent) => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = getEnabledItems(list);
          if (!items.length) return;
          const active = document.activeElement;
          const current = active instanceof HTMLButtonElement ? items.indexOf(active) : -1;
          if (current < 0) return;
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
          event.preventDefault();
          event.stopImmediatePropagation();
          items[next]?.focus({ preventScroll: true });
        };
        list.addEventListener('keydown', onKeyDown, true);
        cleanups.push(() => list.removeEventListener('keydown', onKeyDown, true));
      });
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [menus]);

  return (
    <div
      ref={menubarRef}
      className="app-menubar"
      role="menubar"
      aria-label={t('appMenu')}
      data-tauri-drag-region="false"
    >
      {menus.map((root, index) => {
        const triggerId = `${baseId}-${root.id}-trigger`;
        const popoverId = `${baseId}-${root.id}-menu`;

        return (
          <Fragment key={root.id}>
            <button
              id={triggerId}
              type="button"
              role="menuitem"
              tabIndex={index === rovingIndex ? 0 : -1}
              className={
                root.brand ? 'app-menubar-trigger app-menubar-brand' : 'app-menubar-trigger'
              }
              aria-haspopup="menu"
              aria-expanded="false"
              {...invokerPropsFor(popoverId)}
              onPointerDown={(event) => {
                if (!event.isPrimary) return;
                const bar = findMenuBar(event.currentTarget);
                if (bar) {
                  const rt = getRuntime(bar);
                  rt.pointerTrigger = event.currentTarget;
                  if (document.activeElement !== event.currentTarget) {
                    rt.suppressPreview.add(event.currentTarget);
                  }
                }
                setRovingIndex(index);
              }}
              onPointerEnter={(event) => {
                const trigger = event.currentTarget;
                const bar = findMenuBar(trigger);
                if (!bar) return;
                const openRoot = [...bar.children].find(
                  (child) =>
                    child instanceof HTMLElement &&
                    child.classList.contains('app-menu-popover') &&
                    isPopoverOpen(child),
                );
                const ownPopover = trigger.nextElementSibling;
                if (!openRoot || openRoot === ownPopover) return;
                closeMenusInBar(bar);
                setRovingIndex(index);
                const rt = getRuntime(bar);
                rt.suppressPreview.delete(trigger);
                if (ownPopover instanceof HTMLElement) {
                  rt.hoverOpenedAt.set(ownPopover, Date.now());
                }
                trigger.focus({ preventScroll: true });
                if (ownPopover instanceof HTMLElement && !isPopoverOpen(ownPopover)) {
                  openPopoverElement(ownPopover, trigger);
                  if (!supportsPopover) handlePopoverOpened(bar, ownPopover, trigger);
                }
              }}
              onClick={(event) => {
                const trigger = event.currentTarget;
                const bar = findMenuBar(trigger);
                const popover = trigger.nextElementSibling;
                if (!bar || !(popover instanceof HTMLElement)) return;
                const rt = getRuntime(bar);
                if (isPopoverOpen(popover)) {
                  const hoveredAt = rt.hoverOpenedAt.get(popover);
                  if (hoveredAt !== undefined && Date.now() - hoveredAt < 350) {
                    rt.hoverOpenedAt.delete(popover);
                    event.preventDefault();
                    return;
                  }
                }
                if (supportsInvoker) {
                  if (rt.pointerTrigger !== trigger && !isPopoverOpen(popover)) {
                    rt.enterOnOpen.add(popover);
                  }
                  return;
                }
                if (!supportsPopover) {
                  if (isPopoverOpen(popover)) {
                    closePopoverElement(popover);
                    handlePopoverClosed(bar, popover, trigger);
                  } else {
                    if (rt.pointerTrigger !== trigger) rt.enterOnOpen.add(popover);
                    openPopoverElement(popover, trigger);
                    handlePopoverOpened(bar, popover, trigger);
                  }
                  return;
                }
                if (rt.pointerTrigger !== trigger && !isPopoverOpen(popover)) {
                  rt.enterOnOpen.add(popover);
                }
              }}
              onFocus={(event) => {
                const trigger = event.currentTarget;
                const bar = findMenuBar(trigger);
                if (!bar) return;
                const rt = getRuntime(bar);
                if (rt.windowBlurGuard) return;
                if (rt.suppressPreview.has(trigger)) {
                  rt.suppressPreview.delete(trigger);
                  return;
                }
                const popover = trigger.nextElementSibling;
                if (!(popover instanceof HTMLElement)) return;
                if (event.relatedTarget instanceof Node && popover.contains(event.relatedTarget)) {
                  return;
                }
                setRovingIndex(index);
                if (!isPopoverOpen(popover)) {
                  openPopoverElement(popover, trigger);
                  if (!supportsPopover) handlePopoverOpened(bar, popover, trigger);
                }
              }}
              onBlur={(event) => {
                const trigger = event.currentTarget;
                const bar = findMenuBar(trigger);
                const popover = trigger.nextElementSibling;
                if (!bar || !(popover instanceof HTMLElement) || !isPopoverOpen(popover)) return;
                const next = event.relatedTarget;
                if (next instanceof Node && popover.contains(next)) return;
                if (next instanceof Node && bar.contains(next)) return;
                closePopoverElement(popover);
              }}
              onKeyDown={(event) => {
                const trigger = event.currentTarget;
                const bar = findMenuBar(trigger);
                const popover = trigger.nextElementSibling;
                if (!bar || !(popover instanceof HTMLElement)) return;
                const rt = getRuntime(bar);
                if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  moveToRootTrigger(trigger, 1);
                } else if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  moveToRootTrigger(trigger, -1);
                } else if (
                  event.key === 'ArrowDown' ||
                  event.key === 'Home' ||
                  event.key === 'End'
                ) {
                  event.preventDefault();
                  const focusEnd = event.key === 'End';
                  if (isPopoverOpen(popover)) {
                    const list = popover.firstElementChild;
                    if (list instanceof HTMLElement) {
                      const items = getEnabledItems(list);
                      const target = focusEnd ? items.at(-1) : items[0];
                      target?.focus({ preventScroll: true });
                    }
                  } else {
                    rt.enterOnOpen.add(popover);
                    if (focusEnd) rt.endOnOpen.add(popover);
                    openPopoverElement(popover, trigger);
                    if (!supportsPopover) handlePopoverOpened(bar, popover, trigger);
                  }
                } else if (event.key === 'Escape' && isPopoverOpen(popover)) {
                  event.preventDefault();
                  event.stopPropagation();
                  rt.suppressPreview.add(trigger);
                  closePopoverElement(popover);
                  if (!supportsPopover) handlePopoverClosed(bar, popover, trigger);
                } else if (event.key === 'Tab') {
                  closeMenusInBar(bar);
                }
              }}
            >
              {root.brand ? <BrandMark /> : null}
              <span>{root.label}</span>
            </button>
            <div
              id={popoverId}
              {...({ popover: 'auto' } as React.HTMLAttributes<HTMLDivElement>)}
              className="app-menu-popover"
              onKeyDown={(event) => {
                const popover = event.currentTarget;
                const bar = findMenuBar(popover);
                const trigger = popover.previousElementSibling;
                if (!bar || !(trigger instanceof HTMLButtonElement)) return;
                const rt = getRuntime(bar);
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  rt.suppressPreview.add(trigger);
                  closePopoverElement(popover);
                  if (!supportsPopover) handlePopoverClosed(bar, popover, trigger);
                  trigger.focus({ preventScroll: true });
                } else if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  event.stopPropagation();
                  moveToRootTrigger(trigger, -1);
                } else if (event.key === 'ArrowRight') {
                  const target = event.target;
                  if (
                    target instanceof HTMLElement &&
                    target.classList.contains('app-menu-submenu-trigger')
                  ) {
                    return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  moveToRootTrigger(trigger, 1);
                } else if (event.key === 'Tab') {
                  rt.suppressPreview.add(trigger);
                  trigger.focus({ preventScroll: true });
                  closeMenusInBar(bar);
                }
              }}
            >
              <div
                {...({ focusgroup: 'menu nomemory' } as React.HTMLAttributes<HTMLDivElement>)}
                aria-labelledby={triggerId}
                className="app-menu-list"
              >
                <MenuEntries
                  entries={root.items}
                  rootIndex={index}
                  baseId={baseId}
                  onMoveToRoot={moveToRootTrigger}
                  onExecute={executeCommand}
                />
              </div>
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
