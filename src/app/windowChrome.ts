import { getCurrentWindow } from '@tauri-apps/api/window';
import { useAppStore } from '../documents/store';
import { isMac } from '../shared/fileActions';
import { invoke, isTauriRuntime } from '../shared/ipc';

export type WindowChromeMode = 'windows' | 'macos' | 'none';

export interface WindowChromeState {
  maximized: boolean;
  fullscreen: boolean;
  focused: boolean;
}

const NON_DRAG_SELECTOR = [
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menubar"]',
  '[role="menu"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="option"]',
  '[data-tauri-drag-region="false"]',
].join(',');

export function isTitleBarDragTarget(target: EventTarget | null, root: HTMLElement): boolean {
  const startEl: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!startEl || !root.contains(startEl)) return false;

  let el: Element | null = startEl;
  while (el) {
    const dragAttr = el.getAttribute('data-tauri-drag-region');
    if (dragAttr === 'false') return false;
    if (el.matches(NON_DRAG_SELECTOR) && dragAttr === null) return false;
    if (dragAttr === 'deep') return true;
    if (dragAttr === '' || dragAttr === 'true') return el === startEl;
    if (el === root) break;
    el = el.parentElement;
  }
  return false;
}

export interface TitleBarDragMouseEvent {
  defaultPrevented: boolean;
  button: number;
  buttons: number;
  detail: number;
  target: EventTarget | null;
  currentTarget: HTMLElement;
}

export function shouldStartTitleBarDrag(event: TitleBarDragMouseEvent): boolean {
  if (event.defaultPrevented) return false;
  if (event.button !== 0) return false;
  if (event.buttons !== 0 && event.buttons !== 1) return false;
  if (event.detail !== 1) return false;
  return isTitleBarDragTarget(event.target, event.currentTarget);
}

export async function startWindowDragging(): Promise<void> {
  if (!isTauriRuntime()) return;
  if (isMac) {
    try {
      await invoke('start_window_drag');
      return;
    } catch {
      // Fall back to Tauri's window API if the custom drag helper is unavailable.
    }
  }
  try {
    await getCurrentWindow().startDragging();
  } catch {
    // Ignore window action errors outside desktop runtime.
  }
}

function parseChromeMode(value: string | null | undefined): WindowChromeMode | null {
  return value === 'windows' || value === 'macos' || value === 'none' ? value : null;
}

export function getWindowChromeMode(): WindowChromeMode {
  if (typeof document !== 'undefined') {
    const override = parseChromeMode(document.documentElement.dataset.chromeOverride);
    if (override) return override;
  }
  if (typeof window !== 'undefined') {
    const param = parseChromeMode(new URLSearchParams(window.location.search).get('chrome'));
    if (param) return param;
  }
  if (isTauriRuntime()) {
    return isMac ? 'macos' : 'windows';
  }
  return 'none';
}

export async function minimizeWindow(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().minimize();
  } catch {
    // Ignore window action errors outside desktop runtime.
  }
}

let toggleMaximizePending: Promise<void> | null = null;

export function toggleMaximizeWindow(): Promise<void> {
  if (!isTauriRuntime()) return Promise.resolve();
  if (toggleMaximizePending) return toggleMaximizePending;
  toggleMaximizePending = (async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().toggleMaximize();
    } catch {
      // Ignore window action errors outside desktop runtime.
    } finally {
      toggleMaximizePending = null;
    }
  })();
  return toggleMaximizePending;
}

export async function closeCurrentWindow(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
    } catch {
      // Ignore window action errors outside desktop runtime.
    }
    return;
  }
  await useAppStore.getState().requestWindowClose();
}

export async function toggleWindowFullscreen(): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      await win.setFullscreen(!(await win.isFullscreen()));
    } catch {
      // Ignore window action errors outside desktop runtime.
    }
    return;
  }
  if (typeof document === 'undefined') return;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen?.();
    } else {
      await document.documentElement.requestFullscreen?.();
    }
  } catch {
    // Fullscreen can be rejected in non-gesture or headless browser environments.
  }
}

export function subscribeWindowChromeState(
  onChange: (state: WindowChromeState) => void,
): () => void {
  let disposed = false;
  let state: WindowChromeState = {
    maximized: false,
    fullscreen: typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false,
    focused: typeof document !== 'undefined' ? document.hasFocus() : true,
  };
  const emit = (patch: Partial<WindowChromeState>) => {
    if (disposed) return;
    const next = { ...state, ...patch };
    if (
      next.maximized === state.maximized &&
      next.fullscreen === state.fullscreen &&
      next.focused === state.focused
    ) {
      return;
    }
    state = next;
    onChange(state);
  };

  onChange(state);

  const cleanups: Array<() => void> = [];
  if (typeof window !== 'undefined') {
    const onFocus = () => emit({ focused: true });
    const onBlur = () => emit({ focused: false });
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    cleanups.push(() => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    });
  }

  if (!isTauriRuntime()) {
    if (typeof document !== 'undefined') {
      const onFullscreenChange = () => emit({ fullscreen: Boolean(document.fullscreenElement) });
      document.addEventListener('fullscreenchange', onFullscreenChange);
      cleanups.push(() => document.removeEventListener('fullscreenchange', onFullscreenChange));
    }
    return () => {
      disposed = true;
      for (const cleanup of cleanups) cleanup();
    };
  }

  let unlistenResize: (() => void) | null = null;
  void import('@tauri-apps/api/window')
    .then(async ({ getCurrentWindow }) => {
      if (disposed) return;
      const win = getCurrentWindow();
      const refresh = async () => {
        const [maximized, fullscreen] = await Promise.all([
          win.isMaximized().catch(() => false),
          win.isFullscreen().catch(() => false),
        ]);
        emit({ maximized, fullscreen });
      };
      await refresh();
      if (disposed) return;
      const off = await win.onResized(() => {
        void refresh();
      });
      if (disposed) off();
      else unlistenResize = off;
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    unlistenResize?.();
    for (const cleanup of cleanups) cleanup();
  };
}
