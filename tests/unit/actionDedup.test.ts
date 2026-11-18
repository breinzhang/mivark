import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireOnce } from '../../src/app/actionDedup';

/**
 * Review 2026-11-03 boundary item: the native menu event channel and the
 * WebView keydown channel share one dedup window, so an accelerator delivered
 * on both channels runs the action exactly once.
 *
 * The dedup map is module state, so each test uses its own action keys.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('fireOnce (shared menu/keydown dedup)', () => {
  it('runs an action once when both channels fire it back-to-back', () => {
    const fn = vi.fn();
    fireOnce('t1-save', fn); // e.g. native menu event
    fireOnce('t1-save', fn); // e.g. the same accelerator as a keydown
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('fires again after the dedup window has passed', () => {
    const fn = vi.fn();
    fireOnce('t2-save', fn);
    vi.advanceTimersByTime(31); // advances the mocked Date.now
    fireOnce('t2-save', fn); // a genuine second Cmd+S
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('tracks different actions independently', () => {
    const save = vi.fn();
    const open = vi.fn();
    fireOnce('t3-save', save);
    fireOnce('t3-open', open);
    expect(save).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
