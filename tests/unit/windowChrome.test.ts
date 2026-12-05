import { afterEach, describe, expect, it, vi } from 'vitest';

const startDraggingMock = vi.fn<() => Promise<void>>(() => Promise.resolve());
const toggleMaximizeMock = vi.fn<() => Promise<void>>(() => Promise.resolve());

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    startDragging: startDraggingMock,
    minimize: vi.fn(() => Promise.resolve()),
    toggleMaximize: toggleMaximizeMock,
    close: vi.fn(() => Promise.resolve()),
    isMaximized: vi.fn(() => Promise.resolve(false)),
    isFullscreen: vi.fn(() => Promise.resolve(false)),
    setFullscreen: vi.fn(() => Promise.resolve()),
    onResized: vi.fn(() => Promise.resolve(() => undefined)),
  }),
}));

const winWithTauri = window as unknown as {
  __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
};

afterEach(() => {
  startDraggingMock.mockReset();
  startDraggingMock.mockImplementation(() => Promise.resolve());
  toggleMaximizeMock.mockReset();
  toggleMaximizeMock.mockImplementation(() => Promise.resolve());
  delete winWithTauri.__TAURI_INTERNALS__;
  vi.resetModules();
});

describe('windowChrome drag hit-testing', () => {
  it('accepts direct and descendant targets inside data-tauri-drag-region="deep" and rejects excluded or interactive targets', async () => {
    const { isTitleBarDragTarget } = await import('../../src/app/windowChrome');

    const root = document.createElement('header');
    root.setAttribute('data-tauri-drag-region', 'deep');
    root.innerHTML = `
      <div class="titlebar-mac-traffic-space" data-tauri-drag-region="false"></div>
      <div class="titlebar-left">
        <div class="app-menubar" role="menubar" data-tauri-drag-region="false">
          <button type="button" role="menuitem"><span>File</span></button>
          <div class="app-menu-popover"><hr class="app-menu-separator" /></div>
        </div>
        <div class="titlebar-drag"></div>
      </div>
      <div class="titlebar-title"><span class="titlebar-title-text">Notes.md</span></div>
      <div class="window-controls" data-tauri-drag-region="false">
        <button type="button"><svg><path /></svg></button>
      </div>
      <a href="#x">Link</a>
      <div contenteditable="true">Editable</div>
      <div tabindex="0">Focusable</div>
    `;
    document.body.appendChild(root);

    try {
      expect(isTitleBarDragTarget(root, root)).toBe(true);
      expect(isTitleBarDragTarget(root.querySelector('.titlebar-left'), root)).toBe(true);
      expect(isTitleBarDragTarget(root.querySelector('.titlebar-drag'), root)).toBe(true);
      expect(isTitleBarDragTarget(root.querySelector('.titlebar-title'), root)).toBe(true);
      const titleText = root.querySelector('.titlebar-title-text')!;
      expect(isTitleBarDragTarget(titleText, root)).toBe(true);
      expect(isTitleBarDragTarget(titleText.firstChild, root)).toBe(true);

      expect(isTitleBarDragTarget(root.querySelector('.titlebar-mac-traffic-space'), root)).toBe(
        false,
      );
      expect(isTitleBarDragTarget(root.querySelector('.app-menubar'), root)).toBe(false);
      expect(isTitleBarDragTarget(root.querySelector('[role="menuitem"] span'), root)).toBe(false);
      expect(isTitleBarDragTarget(root.querySelector('.app-menu-separator'), root)).toBe(false);
      expect(isTitleBarDragTarget(root.querySelector('.window-controls'), root)).toBe(false);
      expect(isTitleBarDragTarget(root.querySelector('.window-controls svg path'), root)).toBe(
        false,
      );
      expect(isTitleBarDragTarget(root.querySelector('a'), root)).toBe(false);
      expect(isTitleBarDragTarget(root.querySelector('[contenteditable]'), root)).toBe(false);
      expect(isTitleBarDragTarget(root.querySelector('[tabindex="0"]'), root)).toBe(false);
      expect(isTitleBarDragTarget(document.body, root)).toBe(false);
      expect(isTitleBarDragTarget(null, root)).toBe(false);
    } finally {
      root.remove();
    }
  });

  it('respects self-only data-tauri-drag-region="true" without matching descendants', async () => {
    const { isTitleBarDragTarget } = await import('../../src/app/windowChrome');

    const root = document.createElement('header');
    root.setAttribute('data-tauri-drag-region', 'true');
    const child = document.createElement('span');
    root.appendChild(child);
    document.body.appendChild(root);

    try {
      expect(isTitleBarDragTarget(root, root)).toBe(true);
      expect(isTitleBarDragTarget(child, root)).toBe(false);
    } finally {
      root.remove();
    }
  });

  it('triggers drag only on single primary mouse press (detail === 1)', async () => {
    const { shouldStartTitleBarDrag } = await import('../../src/app/windowChrome');

    const root = document.createElement('header');
    root.setAttribute('data-tauri-drag-region', 'deep');
    const title = document.createElement('div');
    root.appendChild(title);
    document.body.appendChild(root);

    try {
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 0,
          buttons: 1,
          detail: 1,
          target: title,
          currentTarget: root,
        }),
      ).toBe(true);
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 0,
          buttons: 0,
          detail: 1,
          target: title,
          currentTarget: root,
        }),
      ).toBe(true);
      // Double-click and triple-click must not initiate drag.
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 0,
          buttons: 1,
          detail: 2,
          target: title,
          currentTarget: root,
        }),
      ).toBe(false);
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 0,
          buttons: 1,
          detail: 3,
          target: title,
          currentTarget: root,
        }),
      ).toBe(false);
      // Secondary, middle, chorded, and already-prevented events must not initiate drag.
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 2,
          buttons: 2,
          detail: 1,
          target: title,
          currentTarget: root,
        }),
      ).toBe(false);
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 1,
          buttons: 4,
          detail: 1,
          target: title,
          currentTarget: root,
        }),
      ).toBe(false);
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: false,
          button: 0,
          buttons: 3,
          detail: 1,
          target: title,
          currentTarget: root,
        }),
      ).toBe(false);
      expect(
        shouldStartTitleBarDrag({
          defaultPrevented: true,
          button: 0,
          buttons: 1,
          detail: 1,
          target: title,
          currentTarget: root,
        }),
      ).toBe(false);
    } finally {
      root.remove();
    }
  });
});

describe('startWindowDragging', () => {
  it('is a no-op outside the Tauri desktop runtime', async () => {
    const { startWindowDragging } = await import('../../src/app/windowChrome');
    await startWindowDragging();
    expect(startDraggingMock).not.toHaveBeenCalled();
  });

  it('invokes getCurrentWindow().startDragging() on non-macOS desktop runtimes', async () => {
    const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    try {
      const invokeMock = vi.fn((cmd: string) =>
        Promise.resolve(cmd === 'sync_document_watches' ? [] : undefined),
      );
      winWithTauri.__TAURI_INTERNALS__ = { invoke: invokeMock };
      const { startWindowDragging } = await import('../../src/app/windowChrome');
      await startWindowDragging();
      expect(startDraggingMock).toHaveBeenCalledTimes(1);
      expect(invokeMock).not.toHaveBeenCalledWith('start_window_drag', undefined);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('invokes start_window_drag on macOS and falls back to startDragging() if unavailable', async () => {
    const platformSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      let failDrag = false;
      const invokeMock = vi.fn((cmd: string) => {
        if (cmd === 'sync_document_watches') return Promise.resolve([]);
        if (cmd === 'start_window_drag' && failDrag) {
          return Promise.reject(new Error('unavailable'));
        }
        return Promise.resolve();
      });
      winWithTauri.__TAURI_INTERNALS__ = { invoke: invokeMock };

      const { startWindowDragging } = await import('../../src/app/windowChrome');
      await startWindowDragging();
      expect(invokeMock).toHaveBeenCalledWith('start_window_drag', undefined);
      expect(startDraggingMock).not.toHaveBeenCalled();

      failDrag = true;
      await startWindowDragging();
      expect(startDraggingMock).toHaveBeenCalledTimes(1);
    } finally {
      platformSpy.mockRestore();
    }
  });
});

describe('toggleMaximizeWindow', () => {
  it('is a no-op outside the Tauri desktop runtime', async () => {
    const { toggleMaximizeWindow } = await import('../../src/app/windowChrome');
    await toggleMaximizeWindow();
    expect(toggleMaximizeMock).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent in-flight toggle calls and allows subsequent calls after settlement', async () => {
    winWithTauri.__TAURI_INTERNALS__ = { invoke: vi.fn(() => Promise.resolve()) };
    let resolveFirst!: () => void;
    toggleMaximizeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    toggleMaximizeMock.mockImplementationOnce(() => Promise.resolve());

    const { toggleMaximizeWindow } = await import('../../src/app/windowChrome');
    const first = toggleMaximizeWindow();
    const overlapping = toggleMaximizeWindow();

    await vi.waitFor(() => expect(toggleMaximizeMock).toHaveBeenCalledTimes(1));
    resolveFirst();
    await Promise.all([first, overlapping]);
    expect(toggleMaximizeMock).toHaveBeenCalledTimes(1);

    await toggleMaximizeWindow();
    expect(toggleMaximizeMock).toHaveBeenCalledTimes(2);
  });
});
