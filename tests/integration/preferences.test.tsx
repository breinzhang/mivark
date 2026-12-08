import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useDocumentPreferences } from '../../src/app/Settings';
import { useAppStore } from '../../src/documents/store';
import { newUntitledMarkdown, type DocRecord } from '../../src/documents/model';

const { save: originalSave, prefs: originalPrefs } = useAppStore.getState();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useAppStore.setState({ save: originalSave, prefs: originalPrefs, docs: [], modal: null });
});

function namedDraft(): DocRecord {
  return {
    ...newUntitledMarkdown('autosave'),
    file: {
      path: '/dir/a.md',
      displayName: 'a.md',
      kind: 'markdown',
      fileToken: 't',
      sizeBytes: 1,
      modifiedAtMs: 1,
    },
    canonicalText: 'pending',
    revision: 1,
  };
}

function scheduleAutoSave(docs: DocRecord[]) {
  vi.useFakeTimers();
  const save = vi.fn().mockResolvedValue(true);
  useAppStore.setState({
    docs,
    save,
    modal: null,
    prefs: { ...originalPrefs, autoSave: true, autoSaveDelay: 500 },
  });
  renderHook(() => useDocumentPreferences());
  return save;
}

it('R01 resumes auto-save after cancelling a modal without another edit', async () => {
  const doc = namedDraft();
  const save = scheduleAutoSave([doc]);
  act(() => useAppStore.setState({ modal: { kind: 'confirm-close', docId: doc.id } }));
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(save).not.toHaveBeenCalled();
  act(() => useAppStore.setState({ modal: null }));
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(save).toHaveBeenCalledExactlyOnceWith(doc.id, { automatic: true });
});

it('only schedules dirty, named, non-paged text documents', async () => {
  const doc = namedDraft();
  const save = scheduleAutoSave([
    doc,
    { ...doc, id: 'clean', savedRevision: doc.revision },
    { ...doc, id: 'json', kind: 'json', file: { ...doc.file!, path: '/dir/a.json', kind: 'json' } },
    { ...doc, id: 'text', kind: 'text', file: { ...doc.file!, path: '/dir/.env', kind: 'text' } },
    { ...doc, id: 'untitled', file: null },
    { ...doc, id: 'virtual', file: { ...doc.file!, path: 'virtual:preview.md' } },
    { ...doc, id: 'paged', paged: true },
  ]);

  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(save.mock.calls).toEqual([
    [doc.id, { automatic: true }],
    ['json', { automatic: true }],
    ['text', { automatic: true }],
  ]);
});

it.each([
  {
    change: 'auto-save is disabled',
    update: () => useAppStore.setState((s) => ({ prefs: { ...s.prefs, autoSave: false } })),
  },
  {
    change: 'the delay is increased',
    update: () => useAppStore.setState((s) => ({ prefs: { ...s.prefs, autoSaveDelay: 1000 } })),
  },
  {
    change: 'a disk conflict is reported',
    update: (doc: DocRecord) =>
      useAppStore.setState({ docs: [{ ...doc, externalChanged: { kind: 'missing' } }] }),
  },
])('the expired timer rechecks state when $change before cleanup', ({ update }) => {
  const doc = namedDraft();
  const save = scheduleAutoSave([doc]);

  // Fire the old timer in the same batch as the change, before effects re-run.
  act(() => {
    update(doc);
    vi.advanceTimersByTime(500);
  });
  expect(save).not.toHaveBeenCalled();
});
