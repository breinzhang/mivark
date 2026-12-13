import { expect, it } from 'vitest';
import { useSyncStore } from '../../src/features/sync/syncStore';

it('keeps the last completed run while the next run is in progress', () => {
  const event = {
    root: '/project',
    sourceId: 'a',
    jobId: 'job',
    progress: { done: 0, total: 1, bytes: 0 },
  };
  const lastRun = {
    finishedAtMs: 123,
    uploaded: 1,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    skipped: [],
    overwritten: [],
    errors: [],
    retryNextRun: false,
  };
  const { applyStatus } = useSyncStore.getState();
  applyStatus({ ...event, state: 'idle', lastRun });
  for (const state of ['scanning', 'transferring'] as const) {
    applyStatus({ ...event, state });
    expect(useSyncStore.getState().statuses[event.root]?.lastRun).toEqual(lastRun);
  }
});
