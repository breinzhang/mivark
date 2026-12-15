/**
 * Relative-image resolution for the WYSIWYG editor (R09).
 *
 * Crepe offers no image-src rewrite hook, so this works at the DOM level:
 * `<img>` elements rendered by ProseMirror get their `src` attribute pointed
 * at the controlled mdasset URL, while the ProseMirror document state keeps
 * the original relative reference — serialization (getMarkdown) therefore
 * never persists the rewritten URL into the file.
 */

export type ImageResolver = (src: string) => Promise<string | null>;

/** Anything with a URL scheme (http:, data:, mdasset:, …) is left alone; Windows drive paths still resolve. */
const HAS_SCHEME = /^(?![a-zA-Z]:[/\\])[a-zA-Z][a-zA-Z0-9+.-]*:/;
/** Marks an img whose current relative src was already resolved. */
const RESOLVED_ATTR = 'data-mivark-asset-src';
/** Marks an img whose literal src has a resolution request in flight. */
const PENDING_ATTR = 'data-mivark-asset-pending';

/**
 * Per-host resolution epoch (G03): bumped by resetResolvedImages whenever the
 * document's asset root moves. Every in-flight request captured the epoch it
 * started under; once the epoch advances, the request resolved against the
 * OLD root and must not touch the DOM again — neither write its (now wrong)
 * URL nor clear a pending marker that belongs to a NEW request. Stale
 * requests may still have registered an asset token in the backend; those are
 * reclaimed wholesale by the next release_document_assets (root rebind /
 * document close).
 */
const rootEpochs = new WeakMap<HTMLElement, number>();
const epochOf = (root: HTMLElement): number => rootEpochs.get(root) ?? 0;

export function rewriteRelativeImages(root: HTMLElement, resolve: ImageResolver): void {
  const epoch = epochOf(root);
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('img'))) {
    const literal = img.getAttribute('src');
    if (!literal || HAS_SCHEME.test(literal)) continue;
    if (img.getAttribute(RESOLVED_ATTR) === literal) continue;
    // The MutationObserver and an explicit rewrite pass (root change, F04)
    // can race on the same reset src — one resolution per literal at a time.
    if (img.getAttribute(PENDING_ATTR) === literal) continue;
    img.setAttribute(PENDING_ATTR, literal);
    resolve(literal)
      .then((url) => {
        // Root changed mid-flight (G03): this URL points into the old
        // directory — applying it would show a wrong/stale image.
        if (epochOf(root) !== epoch) return;
        // The node may have been re-rendered or removed while resolving.
        if (!url || img.getAttribute('src') !== literal) return;
        img.setAttribute(RESOLVED_ATTR, literal);
        img.setAttribute('src', url);
      })
      .catch(() => {
        /* resolution failed (no bound root / missing file): keep the broken
           relative src; the guard/user sees the image is unavailable */
      })
      .finally(() => {
        // Stale request (G03): the marker may already belong to a new
        // request against the new root — reset dropped the old markers, so
        // leave everything to the current epoch's callbacks.
        if (epochOf(root) !== epoch) return;
        if (img.getAttribute(PENDING_ATTR) === literal) img.removeAttribute(PENDING_ATTR);
      });
  }
}

/**
 * Undo every DOM-level rewrite: restore the literal relative src and drop the
 * resolved marker (RR09). Called when the document's asset root changed — the
 * mdasset URLs resolved against the OLD root are stale; after this the
 * observer/rewrite pass re-resolves each reference against the new root.
 */
export function resetResolvedImages(root: HTMLElement): void {
  // Expire every in-flight resolution FIRST (G03): a pending request
  // captured the old root, so whatever it returns must never reach the DOM
  // and its finally() must not clear markers set by newer requests.
  rootEpochs.set(root, epochOf(root) + 1);
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('img'))) {
    const literal = img.getAttribute(RESOLVED_ATTR);
    if (literal) {
      img.removeAttribute(RESOLVED_ATTR);
      img.setAttribute('src', literal);
    }
    // Drop PENDING markers too (G03): without this the next rewrite pass
    // would skip these imgs (one-resolution-per-literal dedup) and they
    // could never re-resolve against the new root. The requests those
    // markers belonged to are dead — the epoch bump above silences their
    // callbacks.
    img.removeAttribute(PENDING_ATTR);
  }
}

/**
 * Keep the editor's images resolved across Milkdown re-renders. Setting the
 * rewritten src re-triggers the observer, but the second pass finds a scheme'd
 * src + matching marker and skips — no loop.
 */
export function observeRelativeImages(host: HTMLElement, resolve: ImageResolver): () => void {
  const mo = new MutationObserver(() => rewriteRelativeImages(host, resolve));
  mo.observe(host, { subtree: true, childList: true, attributeFilter: ['src'] });
  rewriteRelativeImages(host, resolve);
  return () => mo.disconnect();
}
