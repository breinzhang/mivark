import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useAppEvents } from '../../src/app/useAppEvents';
import { setIpcBackend } from '../../src/shared/ipc';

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
  await waitFor(() => expect(registrations).toHaveLength(5));
  for (const registration of registrations) {
    expect(registration.target).toEqual(
      registration.event === 'mivark://external-change'
        ? { kind: 'Any' }
        : { kind: 'WebviewWindow', label: 'main-1' },
    );
  }
});
