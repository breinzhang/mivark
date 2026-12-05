import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toggleMaximizeWindow } from '../../src/app/windowChrome';

const mockToggleMaximize = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    toggleMaximize: mockToggleMaximize,
  }),
}));

beforeEach(() => {
  mockToggleMaximize.mockReset();
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe('toggleMaximizeWindow', () => {
  it('is a no-op outside the Tauri desktop runtime', async () => {
    await toggleMaximizeWindow();
    expect(mockToggleMaximize).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent in-flight toggle calls and allows subsequent calls after settlement', async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: vi.fn() };
    let resolveFirst!: () => void;
    mockToggleMaximize.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    mockToggleMaximize.mockImplementationOnce(() => Promise.resolve());

    const first = toggleMaximizeWindow();
    const overlapping = toggleMaximizeWindow();

    await vi.waitFor(() => expect(mockToggleMaximize).toHaveBeenCalledTimes(1));
    resolveFirst();
    await Promise.all([first, overlapping]);
    expect(mockToggleMaximize).toHaveBeenCalledTimes(1);

    await toggleMaximizeWindow();
    expect(mockToggleMaximize).toHaveBeenCalledTimes(2);
  });
});
