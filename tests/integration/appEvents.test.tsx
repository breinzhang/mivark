import { syncLocale } from '../../src/shared/i18n/locale';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useAppEvents } from '../../src/app/useAppEvents';
import { setIpcBackend } from '../../src/shared/ipc';
import { PROJECTS_KEY, useAppStore } from '../../src/documents/store';
import { saveLastOpen } from '../../src/documents/session';
import { INITIAL_UPDATE_STATE, type UpdateState } from '../../src/shared/types';

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  Reflect.deleteProperty(window, '__TAURI_EVENT_PLUGIN_INTERNALS__');
});

it('R06 waits for the open listener before marking the window ready', async () => {
  let registered!: () => void;
  const registration = new Promise<number>((resolve) => {
    registered = () => resolve(1);
  });
  const invoke = vi.fn((cmd: string, args?: { event?: string }) => {
    if (cmd === 'plugin:event|listen') {
      return args?.event === 'mivark://open-paths' ? registration : Promise.resolve(2);
    }
    if (cmd === 'take_pending_folder') return Promise.resolve(null);
    return Promise.resolve([]);
  });
  setIpcBackend(null);
  Reflect.set(window, '__TAURI_INTERNALS__', {
    invoke,
    transformCallback: () => 1,
    metadata: { currentWindow: { label: 'main-test' } },
  });
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => undefined });
  renderHook(() => useAppEvents());
  await waitFor(() =>
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'plugin:event|listen')).toBe(true),
  );
  const drainedEarly = invoke.mock.calls.some(([cmd]) => cmd === 'take_pending_open_paths');
  await act(async () => {
    registered();
  });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('take_pending_open_paths', undefined));
  expect(drainedEarly).toBe(false);
});

it('registers document and native-drop listeners only for this webview window', async () => {
  const registrations: { event: string; target: unknown }[] = [];
  const invoke = vi.fn((command: string, args?: { event: string; target: unknown }) => {
    if (command === 'plugin:event|listen' && args) {
      registrations.push(args);
      return Promise.resolve(registrations.length);
    }
    if (command === 'take_pending_folder') return Promise.resolve(null);
    return Promise.resolve([]);
  });
  setIpcBackend(null);
  Reflect.set(window, '__TAURI_INTERNALS__', {
    invoke,
    transformCallback: () => 1,
    metadata: { currentWindow: { label: 'main-1' } },
  });
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => undefined });
  renderHook(() => useAppEvents());
  await waitFor(() => expect(registrations).toHaveLength(6));
  for (const registration of registrations) {
    expect(registration.target).toEqual(
      registration.event === 'mivark://external-change' ||
        registration.event === 'mivark://update-state'
        ? { kind: 'Any' }
        : { kind: 'WebviewWindow', label: 'main-1' },
    );
  }
});

it.each([
  { label: 'main', pending: [], target: '/previous.md' },
  { label: 'main', pending: ['/requested.md'], target: '/requested.md' },
  { label: 'main-1', pending: [], target: undefined },
])(
  'honors the startup target for $label with pending paths $pending',
  async ({ label, pending, target }) => {
    const initial = useAppStore.getState();
    const lastOpen = localStorage.getItem('mivark.lastOpen');
    const openPaths = vi.fn<(paths: string[]) => Promise<void>>(() => Promise.resolve());
    const invoke = vi.fn((command: string, args?: { paths?: string[] }) => {
      switch (command) {
        case 'take_pending_folder':
          return Promise.resolve(null);
        case 'take_pending_open_paths':
          return Promise.resolve(pending);
        case 'authorize_paths':
          return Promise.resolve(args?.paths ?? []);
        case 'path_is_directory':
          return Promise.resolve(false);
        default:
          return Promise.resolve(1);
      }
    });
    setIpcBackend(null);
    Reflect.set(window, '__TAURI_INTERNALS__', {
      invoke,
      transformCallback: () => 1,
      metadata: { currentWindow: { label } },
    });
    Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      unregisterListener: () => undefined,
    });
    useAppStore.setState({ workspaceDir: null, docs: [], activeId: null, openPaths });
    saveLastOpen({ path: '/previous.md', directory: false });
    const view = renderHook(() => useAppEvents());
    try {
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith('take_pending_open_paths', undefined),
      );
      if (target) {
        await waitFor(() => expect(openPaths).toHaveBeenCalledTimes(1));
        expect(openPaths.mock.calls[0]?.[0]).toEqual([target]);
      } else {
        expect(openPaths).not.toHaveBeenCalled();
      }
      if (pending.length)
        expect(invoke).not.toHaveBeenCalledWith('authorize_paths', expect.anything());
    } finally {
      view.unmount();
      useAppStore.setState(initial);
      if (lastOpen === null) localStorage.removeItem('mivark.lastOpen');
      else localStorage.setItem('mivark.lastOpen', lastOpen);
    }
  },
);

it('syncs saved projects and opens menu selections independently of recent history', async () => {
  const initial = useAppStore.getState();
  const storedProjects = localStorage.getItem(PROJECTS_KEY);
  const storedLocale = localStorage.getItem('mivark.locale');
  const openRecent = vi.fn(() => Promise.resolve());
  const callbacks: Array<(event: { payload: unknown }) => void> = [];
  let menuCallback: ((event: { payload: unknown }) => void) | undefined;
  const invoke = vi.fn((command: string, args?: { event?: string; handler?: number }) => {
    if (command === 'plugin:event|listen') {
      if (args?.event === 'mivark://menu') menuCallback = callbacks[args.handler!];
      return Promise.resolve(args?.handler);
    }
    if (command === 'take_pending_folder') return Promise.resolve(null);
    return Promise.resolve([]);
  });
  setIpcBackend(null);
  Reflect.set(window, '__TAURI_INTERNALS__', {
    invoke,
    transformCallback: (callback: (event: { payload: unknown }) => void) =>
      callbacks.push(callback) - 1,
    metadata: { currentWindow: { label: 'main' } },
  });
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => undefined });
  const project = '/work/notes';
  const removedProject = '/work/references';
  localStorage.setItem(PROJECTS_KEY, JSON.stringify([project, removedProject]));
  useAppStore.setState({
    openRecent,
    prefs: { ...initial.prefs, recentFilesEnabled: false },
    projects: [project, removedProject],
  });
  try {
    const view = renderHook(() => useAppEvents());
    await waitFor(() => expect(menuCallback).toBeDefined());
    expect(invoke).toHaveBeenCalledWith('sync_app_menu', {
      locale: 'zh-CN',
      entries: [],
      projects: [project, removedProject],
    });

    const select = (path: string) =>
      menuCallback!({ payload: { action: 'open-project', project: path } });
    act(() => select('/work/not-saved'));
    expect(openRecent).not.toHaveBeenCalled();
    act(() => select(project));
    expect(openRecent).toHaveBeenCalledWith({ path: project, directory: true });

    act(() => {
      localStorage.setItem(PROJECTS_KEY, '[]');
      window.dispatchEvent(new StorageEvent('storage', { key: PROJECTS_KEY }));
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('sync_app_menu', {
        locale: 'zh-CN',
        entries: [],
        projects: [],
      }),
    );
    act(() => select(removedProject));
    expect(openRecent).toHaveBeenCalledTimes(1);

    act(() => {
      localStorage.setItem('mivark.locale', 'ja');
      window.dispatchEvent(new StorageEvent('storage', { key: 'mivark.locale' }));
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('sync_app_menu', {
        locale: 'ja',
        entries: [],
        projects: [],
      }),
    );
    view.unmount();
  } finally {
    if (storedLocale === null) localStorage.removeItem('mivark.locale');
    else localStorage.setItem('mivark.locale', storedLocale);
    syncLocale(new StorageEvent('storage', { key: 'mivark.locale' }));
    if (storedProjects === null) localStorage.removeItem(PROJECTS_KEY);
    else localStorage.setItem(PROJECTS_KEY, storedProjects);
    useAppStore.setState({
      openRecent: initial.openRecent,
      prefs: initial.prefs,
      projects: initial.projects,
    });
  }
});

it('checks for updates on main window, syncs state on secondary windows, and applies update events', async () => {
  const initial = useAppStore.getState();
  const callbacks: Array<(event: { payload: unknown }) => void> = [];
  let updateCallback: ((event: { payload: unknown }) => void) | undefined;
  const invoke = vi.fn((command: string, args?: { event?: string; handler?: number }) => {
    if (command === 'plugin:event|listen') {
      if (args?.event === 'mivark://update-state') updateCallback = callbacks[args.handler!];
      return Promise.resolve(args?.handler);
    }
    if (command === 'take_pending_folder') return Promise.resolve(null);
    if (command === 'check_for_update' || command === 'get_update_state') {
      return Promise.resolve(INITIAL_UPDATE_STATE);
    }
    return Promise.resolve([]);
  });
  setIpcBackend(null);
  Reflect.set(window, '__TAURI_INTERNALS__', {
    invoke,
    transformCallback: (callback: (event: { payload: unknown }) => void) =>
      callbacks.push(callback) - 1,
    metadata: { currentWindow: { label: 'main' } },
  });
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => undefined });
  useAppStore.setState({ appUpdate: INITIAL_UPDATE_STATE });

  const mainView = renderHook(() => useAppEvents());
  try {
    await waitFor(() => expect(updateCallback).toBeDefined());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('check_for_update', undefined));

    const readyState: UpdateState = {
      status: 'ready',
      version: '0.1.7',
      downloadedBytes: 2048,
      totalBytes: 2048,
      percent: 100,
      notes: 'Bug fixes',
      error: null,
    };
    act(() => updateCallback!({ payload: readyState }));
    expect(useAppStore.getState().appUpdate).toEqual(readyState);
    mainView.unmount();

    Reflect.set(window, '__TAURI_INTERNALS__', {
      invoke,
      transformCallback: (callback: (event: { payload: unknown }) => void) =>
        callbacks.push(callback) - 1,
      metadata: { currentWindow: { label: 'main-2' } },
    });
    const secondaryView = renderHook(() => useAppEvents());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_update_state', undefined));
    secondaryView.unmount();
  } finally {
    useAppStore.setState({ appUpdate: initial.appUpdate });
  }
});
