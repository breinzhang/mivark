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

it('R06 waits for the open listener before draining the window queue', async () => {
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

it('scopes native listeners to this window except for app-wide update and sync events', async () => {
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
  const appEvents = [
    'mivark://update-state',
    'mivark://update-config',
    'mivark://sync-config',
    'mivark://sync-status',
    'mivark://sync-confirm',
  ];
  const windowEvents = [
    'mivark://external-change',
    'mivark://open-paths',
    'mivark://menu',
    'mivark://close-requested',
  ];
  const expected = [...appEvents, ...windowEvents].sort();
  await waitFor(() => expect(registrations.map(({ event }) => event).sort()).toEqual(expected));
  for (const { event, target } of registrations) {
    expect(target).toEqual(
      appEvents.includes(event) ? { kind: 'Any' } : { kind: 'WebviewWindow', label: 'main-1' },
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
          return Promise.resolve(
            pending.length
              ? [{ source: 'launch', items: pending.map((path) => ({ kind: 'file', path })) }]
              : [],
          );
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

it.each(['pending', 'during restore'] as const)(
  'restores Hot Exit before opening a main-window request %s',
  async (timing) => {
    const initial = useAppStore.getState();
    const lastOpen = localStorage.getItem('mivark.lastOpen');
    const draft = '# unsaved at exit';
    const snapshot = { version: 1, tabs: [{ kind: 'markdown', text: draft, active: true }] };
    const request = { source: 'launch', items: [{ kind: 'file', path: '/requested.md' }] };
    const queue = timing === 'pending' ? [request] : [];
    const finishRestore = () => window.dispatchEvent(new Event('finish-hot-exit-restore'));
    const restored = new Promise((resolve) =>
      window.addEventListener('finish-hot-exit-restore', () => resolve(snapshot), { once: true }),
    );
    const openPaths = vi.fn<(paths: string[]) => Promise<void>>(async () => {
      expect(useAppStore.getState().docs[0]?.canonicalText).toBe(draft);
    });
    const callbacks: Array<(event: { payload: unknown }) => void> = [];
    let notify!: (event: { payload: unknown }) => void;
    const invoke = vi.fn((command: string, args?: { event?: string; handler?: number }) => {
      switch (command) {
        case 'plugin:event|listen':
          if (args?.event === 'mivark://open-paths') notify = callbacks[args.handler!]!;
          return Promise.resolve(args?.handler);
        case 'take_pending_folder':
          return Promise.resolve(null);
        case 'take_pending_open_paths':
          return Promise.resolve(queue.splice(0));
        case 'load_unsaved_session':
          return restored;
        default:
          return Promise.resolve(1);
      }
    });
    setIpcBackend(null);
    Reflect.set(window, '__TAURI_INTERNALS__', {
      invoke,
      transformCallback: (callback: (event: { payload: unknown }) => void) =>
        callbacks.push(callback) - 1,
      metadata: { currentWindow: { label: 'main' } },
    });
    Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', {
      unregisterListener: () => undefined,
    });
    useAppStore.setState({
      workspaceDir: null,
      docs: [],
      activeId: null,
      openPaths,
    });
    saveLastOpen({ path: '/previous.md', directory: false });
    const view = renderHook(() => useAppEvents());
    try {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('load_unsaved_session', undefined));
      if (timing === 'during restore') {
        queue.push(request);
        notify({ payload: null });
      }
      expect(openPaths).not.toHaveBeenCalled();
      finishRestore();
      await waitFor(() => expect(openPaths.mock.calls).toEqual([[['/requested.md']]]));
      expect(useAppStore.getState().docs[0]?.canonicalText).toBe(draft);
      expect(useAppStore.getState().docs[0]?.revision).toBeGreaterThan(0);
      expect(invoke).not.toHaveBeenCalledWith('authorize_paths', expect.anything());
    } finally {
      finishRestore();
      view.unmount();
      useAppStore.setState(initial);
      if (lastOpen === null) localStorage.removeItem('mivark.lastOpen');
      else localStorage.setItem('mivark.lastOpen', lastOpen);
    }
  },
);

it('drains cold and live batches in order and ignores duplicate wake-ups', async () => {
  const initial = useAppStore.getState();
  const cold = { source: 'drop', items: [{ kind: 'folder', path: '/project' }] } as const;
  const live = { source: 'launch', items: [{ kind: 'file', path: '/tail.md' }] } as const;
  const finishColdBatch = () => window.dispatchEvent(new Event('finish-cold-batch'));
  const openNativeBatches = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) =>
          window.addEventListener('finish-cold-batch', () => resolve(), { once: true }),
        ),
    )
    .mockResolvedValue(undefined);
  const queue: (typeof cold | typeof live)[] = [cold];
  const callbacks: Array<(event: { payload: unknown }) => void> = [];
  let notify!: (event: { payload: unknown }) => void;
  const commands = vi.fn((command: string, args?: { event?: string; handler?: number }) => {
    switch (command) {
      case 'plugin:event|listen':
        if (args?.event === 'mivark://open-paths') notify = callbacks[args.handler!]!;
        return Promise.resolve(args?.handler);
      case 'take_pending_folder':
        return Promise.resolve(null);
      case 'take_pending_open_paths':
        return Promise.resolve(queue.splice(0));
      default:
        return Promise.resolve(1);
    }
  });
  setIpcBackend(null);
  Reflect.set(window, '__TAURI_INTERNALS__', {
    invoke: commands,
    transformCallback: (callback: (event: { payload: unknown }) => void) =>
      callbacks.push(callback) - 1,
    metadata: { currentWindow: { label: 'main-1' } },
  });
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => undefined });
  useAppStore.setState({ openNativeBatches });
  const view = renderHook(() => useAppEvents());
  try {
    await waitFor(() => expect(openNativeBatches).toHaveBeenCalledWith([cold]));
    act(() => {
      queue.push(live);
      notify({ payload: ['/unsolicited.md'] });
      notify({ payload: null });
    });
    expect(openNativeBatches).toHaveBeenCalledTimes(1);
    finishColdBatch();
    await waitFor(() =>
      expect(
        commands.mock.calls.filter(([name]) => name === 'take_pending_open_paths'),
      ).toHaveLength(3),
    );
    expect(openNativeBatches.mock.calls).toEqual([[[cold]], [[live]]]);
    expect(commands).not.toHaveBeenCalledWith('authorize_paths', expect.anything());
  } finally {
    finishColdBatch();
    view.unmount();
    useAppStore.setState(initial);
  }
});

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

it('blocks native menu actions while dialogs are open and still handles a system window close', async () => {
  const initial = useAppStore.getState();
  const callbacks = new Map<string, (event: { payload: unknown }) => void>();
  const handlers: Array<(event: { payload: unknown }) => void> = [];
  const invoke = vi.fn((command: string, args?: { event: string; handler: number }) => {
    if (command === 'plugin:event|listen' && args) {
      callbacks.set(args.event, handlers[args.handler]!);
      return Promise.resolve(args.handler);
    }
    if (command === 'take_pending_folder') return Promise.resolve(null);
    return Promise.resolve([]);
  });
  const openRecent = vi.fn(() => Promise.resolve());
  setIpcBackend(null);
  Reflect.set(window, '__TAURI_INTERNALS__', {
    invoke,
    transformCallback: (callback: (event: { payload: unknown }) => void) =>
      handlers.push(callback) - 1,
    metadata: { currentWindow: { label: 'main-1' } },
  });
  Reflect.set(window, '__TAURI_EVENT_PLUGIN_INTERNALS__', { unregisterListener: () => undefined });

  useAppStore.setState({ docs: [], projects: ['/project'], openRecent });
  const view = renderHook(() => useAppEvents());
  const sendMenu = (action: string, project?: string) =>
    callbacks.get('mivark://menu')!({ payload: { action, project } });
  const requestClose = () => callbacks.get('mivark://close-requested')!({ payload: null });
  try {
    await waitFor(() => {
      expect(callbacks.has('mivark://menu')).toBe(true);
      expect(callbacks.has('mivark://close-requested')).toBe(true);
    });
    for (const dialog of [
      { modal: { kind: 'confirm-close', docId: 'doc' } } as const,
      { modal: { kind: 'quick-open', docId: '' } } as const,
      { settingsOpen: true },
    ]) {
      act(() => {
        useAppStore.setState({ modal: null, settingsOpen: false, ...dialog });
        for (const action of [
          'quick-open',
          'open',
          'new',
          'new-window',
          'quit',
          'settings',
          'close-tab',
        ]) {
          sendMenu(action);
        }
        sendMenu('open-project', '/project');
      });
      expect(useAppStore.getState()).toMatchObject(dialog);
    }
    expect(useAppStore.getState().docs).toEqual([]);
    expect(openRecent).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('confirm_close', undefined);
    expect(invoke).not.toHaveBeenCalledWith('save_unsaved_session', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('pick_open_files', undefined);
    expect(invoke).not.toHaveBeenCalledWith('window_menu_action', expect.anything());

    act(() => {
      useAppStore.setState({ settingsOpen: false });
      sendMenu('new-window');
      sendMenu('quit');
      sendMenu('open-project', '/project');
    });
    expect(invoke).toHaveBeenCalledWith('window_menu_action', { action: 'new-window' });
    expect(invoke).toHaveBeenCalledWith('window_menu_action', { action: 'quit' });
    expect(openRecent).toHaveBeenCalledWith({ path: '/project', directory: true });

    act(() => {
      useAppStore.setState({ modal: { kind: 'quick-open', docId: '' } });
      requestClose();
    });
    expect(useAppStore.getState().modal).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('confirm_close', undefined));
    expect(invoke).toHaveBeenCalledWith('save_unsaved_session', {
      snapshot: expect.objectContaining({ tabs: [] }),
    });
  } finally {
    view.unmount();
    useAppStore.setState(initial);
  }
});

it('checks for updates on main window, syncs state on secondary windows, and applies update events', async () => {
  const initial = useAppStore.getState();
  const config = {
    schema: 1,
    source: 'npmMirror',
    autoCheck: true,
    customRegistry: null,
    revision: 1,
  };
  const callbacks: Array<(event: { payload: unknown }) => void> = [];
  let updateCallback: ((event: { payload: unknown }) => void) | undefined;
  let configCallback: ((event: { payload: unknown }) => void) | undefined;
  const invoke = vi.fn((command: string, args?: { event?: string; handler?: number }) => {
    if (command === 'plugin:event|listen') {
      if (args?.event === 'mivark://update-state') updateCallback = callbacks[args.handler!];
      if (args?.event === 'mivark://update-config') configCallback = callbacks[args.handler!];
      return Promise.resolve(args?.handler);
    }
    if (command === 'take_pending_folder') return Promise.resolve(null);
    if (command === 'initialize_update_config') return Promise.resolve(config);
    if (command === 'get_update_config') return Promise.resolve(null);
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
  useAppStore.setState({ appUpdate: INITIAL_UPDATE_STATE, updateConfig: null });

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

    invoke.mockClear();
    useAppStore.setState({ updateConfig: null });
    Reflect.set(window, '__TAURI_INTERNALS__', {
      invoke,
      transformCallback: (callback: (event: { payload: unknown }) => void) =>
        callbacks.push(callback) - 1,
      metadata: { currentWindow: { label: 'main-2' } },
    });
    const secondaryView = renderHook(() => useAppEvents());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('get_update_state', undefined));
    expect(invoke).toHaveBeenCalledWith('get_update_config', undefined);
    expect(useAppStore.getState().updateConfig).toBeNull();
    await useAppStore.getState().checkForUpdate(true);
    expect(invoke).not.toHaveBeenCalledWith('check_for_update', expect.anything());
    act(() => configCallback!({ payload: { ...config, autoCheck: false } }));
    expect(useAppStore.getState().updateConfig?.autoCheck).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith('initialize_update_config', expect.anything());
    secondaryView.unmount();
  } finally {
    useAppStore.setState(initial);
  }
});
