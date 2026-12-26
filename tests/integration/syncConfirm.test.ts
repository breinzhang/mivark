import { afterEach, expect, it } from 'vitest';
import { useSyncStore } from '../../src/features/sync/syncStore';

const first = {
  jobId: 'first',
  root: '/first',
  sourceId: 'source',
  deleteLocal: ['a'],
  deleteRemote: [],
};
const second = {
  jobId: 'second',
  root: '/second',
  sourceId: 'source',
  deleteLocal: [],
  deleteRemote: ['b'],
};

afterEach(() => useSyncStore.setState({ pendingConfirm: null, pendingConfirms: [] }));

it('keeps concurrent confirmations and advances when one task finishes', () => {
  useSyncStore.getState().setConfirm(first);
  useSyncStore.getState().setConfirm(second);
  expect(useSyncStore.getState().pendingConfirm?.jobId).toBe('first');
  useSyncStore.getState().applyStatus({
    jobId: null,
    root: first.root,
    sourceId: first.sourceId,
    state: 'idle',
    progress: { done: 0, total: 0, bytes: 0 },
  });
  expect(useSyncStore.getState().pendingConfirm?.jobId).toBe('second');
  useSyncStore.getState().clearConfirm('second');
  expect(useSyncStore.getState().pendingConfirm).toBeNull();
});
