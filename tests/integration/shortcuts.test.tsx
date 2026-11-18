import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useShortcuts } from '../../src/app/useShortcuts';
import { useAppStore } from '../../src/documents/store';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('does not turn native modifier combinations into new-document or file-open actions', () => {
  useAppStore.setState({ docs: [], activeId: null });
  const create = vi.spyOn(useAppStore.getState(), 'openNewMarkdown');
  renderHook(() => useShortcuts());
  for (const modifiers of [
    { key: 'N', metaKey: true, shiftKey: true },
    { key: 'N', ctrlKey: true, shiftKey: true },
    { key: 'o', metaKey: true, altKey: true },
    { key: 's', ctrlKey: true, altKey: true },
    { key: 'f', metaKey: true, ctrlKey: true },
  ]) {
    const event = new KeyboardEvent('keydown', { ...modifiers, bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
  }
  expect(create).not.toHaveBeenCalled();
  expect(useAppStore.getState().docs).toHaveLength(0);
});
