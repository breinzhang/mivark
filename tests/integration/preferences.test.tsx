import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useDocumentPreferences } from '../../src/app/Settings';
import { useAppStore } from '../../src/documents/store';
import { newUntitledMarkdown } from '../../src/documents/model';

const originalSave = useAppStore.getState().save;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useAppStore.setState({ save: originalSave, docs: [], modal: null });
});

it('R01 resumes auto-save after cancelling a modal without another edit', async () => {
  vi.useFakeTimers();
  const doc = newUntitledMarkdown('autosave');
  doc.file = {
    path: '/dir/a.md',
    displayName: 'a.md',
    kind: 'markdown',
    fileToken: 't',
    sizeBytes: 1,
    modifiedAtMs: 1,
  };
  doc.canonicalText = 'pending';
  doc.revision = 1;
  const save = vi.fn().mockResolvedValue(true);
  useAppStore.setState({
    docs: [doc],
    save,
    modal: null,
    prefs: { ...useAppStore.getState().prefs, autoSave: true, autoSaveDelay: 500 },
  });
  renderHook(() => useDocumentPreferences());
  act(() => useAppStore.setState({ modal: { kind: 'confirm-close', docId: doc.id } }));
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(save).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ modal: null }));
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(save).toHaveBeenCalledExactlyOnceWith(doc.id, { automatic: true });
});
