import { describe, expect, it, vi } from 'vitest';
import {
  observeRelativeImages,
  resetResolvedImages,
  rewriteRelativeImages,
} from '../../src/features/markdown/richImages';

/**
 * R09 remaining gap: the WYSIWYG editor resolves relative image references
 * through the controlled mdasset protocol at the DOM level — the ProseMirror
 * document keeps the original relative src so serialization is unaffected.
 */

function makeHost(): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = '';
  document.body.appendChild(host);
  return host;
}

function addImg(host: HTMLElement, src: string | null): HTMLImageElement {
  const img = document.createElement('img');
  if (src !== null) img.setAttribute('src', src);
  host.appendChild(img);
  return img;
}

describe('rewriteRelativeImages', () => {
  it('rewrites a relative src through the resolver', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const resolve = vi.fn().mockResolvedValue('http://mdasset.test/d1/a1');
    rewriteRelativeImages(host, resolve);
    expect(resolve).toHaveBeenCalledWith('pic.png');
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/a1'));
    // marker records which literal was resolved
    expect(img.getAttribute('data-mivark-asset-src')).toBe('pic.png');
  });

  it('leaves scheme URLs and missing srcs untouched', async () => {
    const host = makeHost();
    const remote = addImg(host, 'https://example.com/x.png');
    const data = addImg(host, 'data:image/png;base64,xxx');
    const none = addImg(host, null);
    const resolve = vi.fn();
    rewriteRelativeImages(host, resolve);
    await Promise.resolve();
    expect(resolve).not.toHaveBeenCalled();
    expect(remote.getAttribute('src')).toBe('https://example.com/x.png');
    expect(data.getAttribute('src')).toBe('data:image/png;base64,xxx');
    expect(none.getAttribute('src')).toBeNull();
  });

  it('does not re-resolve an already resolved reference', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const resolve = vi.fn().mockResolvedValue('http://mdasset.test/d1/a1');
    rewriteRelativeImages(host, resolve);
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/a1'));
    resolve.mockClear();
    rewriteRelativeImages(host, resolve); // e.g. observer re-run after our own write
    await Promise.resolve();
    expect(resolve).not.toHaveBeenCalled();
    expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/a1');
  });

  it('re-resolves when the reference itself changes (user edit)', async () => {
    const host = makeHost();
    const img = addImg(host, 'a.png');
    const resolve = vi
      .fn()
      .mockResolvedValueOnce('http://mdasset.test/d1/a1')
      .mockResolvedValueOnce('http://mdasset.test/d1/b1');
    rewriteRelativeImages(host, resolve);
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/a1'));
    img.setAttribute('src', 'b.png'); // Milkdown re-rendered the node
    rewriteRelativeImages(host, resolve);
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/b1'));
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('keeps the original src when resolution fails', async () => {
    const host = makeHost();
    const img = addImg(host, 'gone.png');
    const resolve = vi.fn().mockRejectedValue(new Error('no root'));
    rewriteRelativeImages(host, resolve);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalled());
    await Promise.resolve();
    expect(img.getAttribute('src')).toBe('gone.png');
  });

  it('ignores an img the resolver rejects with null', async () => {
    const host = makeHost();
    const img = addImg(host, 'any.png');
    rewriteRelativeImages(host, () => Promise.resolve(null));
    await Promise.resolve();
    expect(img.getAttribute('src')).toBe('any.png');
    expect(img.hasAttribute('data-mivark-asset-src')).toBe(false);
  });
});

describe('observeRelativeImages', () => {
  it('resolves images appended later (Milkdown re-render)', async () => {
    const host = makeHost();
    const stop = observeRelativeImages(host, (src) =>
      Promise.resolve(`http://mdasset.test/d1/${src}`),
    );
    const img = addImg(host, 'late.png');
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/late.png'));
    stop();
    host.remove();
  });

  it('stops observing after the returned disposer runs', async () => {
    const host = makeHost();
    const stop = observeRelativeImages(host, (src) =>
      Promise.resolve(`http://mdasset.test/d1/${src}`),
    );
    stop();
    const img = addImg(host, 'after-stop.png');
    await new Promise((r) => setTimeout(r, 20));
    expect(img.getAttribute('src')).toBe('after-stop.png');
    host.remove();
  });
});

describe('resetResolvedImages (RR09)', () => {
  it('restores literal srcs and clears markers so a new root can re-resolve', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const untouched = addImg(host, 'https://example.com/remote.png');
    const resolve = vi
      .fn()
      .mockResolvedValueOnce('http://mdasset.test/d1/old-root-id')
      .mockResolvedValueOnce('http://mdasset.test/d1/new-root-id');
    rewriteRelativeImages(host, resolve);
    await vi.waitFor(() =>
      expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/old-root-id'),
    );

    // The document moved to another directory: reset, then re-resolve with
    // the (new-root) resolver — exactly what invalidateResolvedImages does.
    resetResolvedImages(host);
    expect(img.getAttribute('src')).toBe('pic.png');
    expect(img.hasAttribute('data-mivark-asset-src')).toBe(false);
    // Absolute/scheme'd srcs never carried a marker and stay untouched.
    expect(untouched.getAttribute('src')).toBe('https://example.com/remote.png');

    rewriteRelativeImages(host, resolve);
    await vi.waitFor(() =>
      expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/new-root-id'),
    );
    expect(resolve).toHaveBeenCalledTimes(2);
    host.remove();
  });
});

// ---------- fifth-round review regressions (G03) ----------
// A resolution still in flight when the document's asset root moves must not
// block the new root's resolution, write its (old-root) URL, or clear markers
// belonging to the new request.

function deferredResolution() {
  let resolve!: (v: string | null) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string | null>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PENDING = 'data-mivark-asset-pending';

describe('pending resolutions across root changes (G03)', () => {
  it('a pending old-root request neither blocks nor overwrites the new root (G03)', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const a = deferredResolution();
    rewriteRelativeImages(host, () => a.promise);
    expect(img.getAttribute(PENDING)).toBe('pic.png');

    // Root moved A → B while the request was still in flight.
    resetResolvedImages(host);
    const resolveB = vi.fn().mockResolvedValue('http://mdasset.test/d1/new-b1');
    rewriteRelativeImages(host, resolveB); // must NOT be deduped away by A's marker
    expect(resolveB).toHaveBeenCalledTimes(1);

    a.resolve('http://mdasset.test/d1/old-a1'); // old-root response arrives first
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/new-b1'));
    expect(img.getAttribute('data-mivark-asset-src')).toBe('pic.png');
    host.remove();
  });

  it('the old-root response arriving after the new one cannot overwrite it (G03)', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const a = deferredResolution();
    rewriteRelativeImages(host, () => a.promise);
    resetResolvedImages(host);
    const b = deferredResolution();
    rewriteRelativeImages(host, () => b.promise);
    b.resolve('http://mdasset.test/d1/new-b1');
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/new-b1'));
    a.resolve('http://mdasset.test/d1/old-a1');
    await new Promise((r) => setTimeout(r, 0)); // let the stale callback run
    expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/new-b1');
    host.remove();
  });

  it('A → B → C: only the LAST root wins (G03)', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const a = deferredResolution();
    rewriteRelativeImages(host, () => a.promise);
    resetResolvedImages(host);
    const b = deferredResolution();
    rewriteRelativeImages(host, () => b.promise);
    resetResolvedImages(host);
    const resolveC = vi.fn().mockResolvedValue('http://mdasset.test/d1/root-c1');
    rewriteRelativeImages(host, resolveC);
    expect(resolveC).toHaveBeenCalledTimes(1);
    a.resolve('http://mdasset.test/d1/old-a1');
    b.resolve('http://mdasset.test/d1/mid-b1');
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/root-c1'));
    await new Promise((r) => setTimeout(r, 0));
    expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/root-c1');
    host.remove();
  });

  it('a stale rejection never clears the NEW request’s pending marker (G03)', async () => {
    const host = makeHost();
    const img = addImg(host, 'pic.png');
    const a = deferredResolution();
    rewriteRelativeImages(host, () => a.promise);
    resetResolvedImages(host);
    const b = deferredResolution();
    rewriteRelativeImages(host, () => b.promise);
    expect(img.getAttribute(PENDING)).toBe('pic.png'); // B holds the marker now

    a.reject(new Error('old root gone')); // stale catch + finally run here
    await new Promise((r) => setTimeout(r, 0));
    expect(img.getAttribute(PENDING)).toBe('pic.png'); // still B's marker

    b.resolve('http://mdasset.test/d1/new-b1');
    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('http://mdasset.test/d1/new-b1'));
    expect(img.hasAttribute(PENDING)).toBe(false); // cleared by B's own finally
    host.remove();
  });

  it('stale callbacks on a detached host do not throw (G03)', async () => {
    const host = makeHost();
    addImg(host, 'pic.png');
    const a = deferredResolution();
    rewriteRelativeImages(host, () => a.promise);
    host.remove(); // component unmounted
    a.resolve('http://mdasset.test/d1/old-a1');
    await new Promise((r) => setTimeout(r, 0)); // must settle without throwing
  });
});
