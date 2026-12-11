import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useRef, useState } from 'react';
import type { MarkdownHeading, MarkdownHeadingTarget } from './headings';
import { createRichMarkdownAdapter, type RichMarkdownAdapterLike } from './richAdapter';
import { registerFlush, registerImageInserter } from '../../documents/editorRegistry';
import { stashRichEditor, takeStashedRichEditor } from './richStash';
import { useAppStore } from '../../documents/store';
import { useDocumentScroll, type ScrollTopHandoff } from '../../documents/useDocumentScroll';
import { invoke } from '../../shared/ipc';
import { buildAssetUrl } from '../../shared/assetUrl';
import type { AssetInfo } from '../../shared/types';

/**
 * WYSIWYG mode: Milkdown Crepe behind the adapter. Mounts only when the
 * quick guard allowed the document; if the mounted round-trip check finds
 * serialization damage the store is informed and the app switches back to
 * source mode without ever touching canonicalText (04-04/04-06).
 *
 * Undo history survives mode/tab switches (R13): on unmount the live Crepe
 * instance is stashed (DOM detached) and re-attached when the document text
 * is unchanged on the next mount. Relative images resolve through the
 * controlled mdasset protocol (R09).
 */
/**
 * Milkdown/ProseMirror requires real layout APIs (Range.getClientRects) that
 * jsdom does not implement; in the vitest jsdom environment we mount a stub
 * instead. Real WYSIWYG behavior is verified by Playwright E2E in Chromium.
 */
const JSDOM_ENV = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);

export default function RichEditor(props: {
  docId: string;
  text: string;
  headings?: readonly MarkdownHeading[];
  headingTarget(target: MarkdownHeadingTarget | null): void;
  scrollHandoff: ScrollTopHandoff;
}): React.ReactElement {
  const t = useTranslation();
  const { docId, text, headings, headingTarget } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const adapterRef = useRef<RichMarkdownAdapterLike | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  useDocumentScroll(docId, 'wysiwyg', hostRef, ready, undefined, props.scrollHandoff);
  const applyEdit = useAppStore((s) => s.applyEdit);
  const showSelectionToolbar = useAppStore((s) => s.prefs.showSelectionToolbar);
  const showBlockEditButtons = useAppStore((s) => s.prefs.showBlockEditButtons);
  // Asset-root version (RR09): saveAs to a different directory bumps it and
  // this effect re-resolves every relative image against the new root.
  const assetRootRevision = useAppStore(
    (s) => s.docs.find((d) => d.id === docId)?.assetRootRevision ?? 0,
  );
  useEffect(() => {
    adapterRef.current?.syncAssetRootRevision(assetRootRevision);
  }, [assetRootRevision]);

  useEffect(() => {
    const host = hostRef.current;
    const pane = paneRef.current;
    if (!host || !pane || JSDOM_ENV) return; // jsdom cannot host ProseMirror
    let disposedForUnmount = false;
    let mountedOk = false; // fully mounted & eligible → stash on unmount

    // Relative image references resolve through register_asset → mdasset
    // (R09). Virtual/test documents without a bound root simply fail here
    // and keep the broken relative src.
    const resolveImage = (src: string) =>
      invoke('register_asset', { documentId: docId, reference: src })
        .then((asset: AssetInfo) => buildAssetUrl(docId, asset.assetId))
        .catch(() => null);

    // Resume a stashed editor when the text still matches (R13): undo
    // history, selection and scroll survive the mode/tab switch. Every stash
    // entry was created by this component as a full adapter — the stash API
    // is only narrowed for testability.
    const stashed = takeStashedRichEditor(docId, text) as RichMarkdownAdapterLike | null;
    const adapter: RichMarkdownAdapterLike = stashed ?? createRichMarkdownAdapter();
    adapterRef.current = adapter;
    const currentAssetRootRevision = () =>
      useAppStore.getState().docs.find((d) => d.id === docId)?.assetRootRevision ?? 0;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSynced = text;
    let userEdited = false;
    const mountedGeneration =
      useAppStore.getState().docs.find((d) => d.id === docId)?.generation ?? 0;
    const composeFull = () => adapter.getHeaderRaw() + adapter.exportMarkdownBody();
    const syncIfChanged = () => {
      if (!userEdited) return; // Milkdown normalization alone never dirties
      const cur = useAppStore.getState().docs.find((d) => d.id === docId);
      if (!cur || cur.generation !== mountedGeneration) return; // stale editor
      const full = composeFull();
      if (full !== lastSynced) {
        lastSynced = full;
        // The store now holds exactly this text — record it as the stash
        // resume snapshot (RR02).
        adapter.markSynced(full);
        applyEdit(docId, full);
      }
    };
    const isStale = () => {
      const cur = useAppStore.getState().docs.find((d) => d.id === docId);
      return !cur || cur.generation !== mountedGeneration;
    };
    // Flush registration MUST happen only after a successful mount: a denied
    // document has no adapter state and an empty flush would clobber the
    // canonical text (T-004: 不修改文档). A stale editor (document reloaded
    // underneath) flushes to null so it can never overwrite fresh content (R07).
    let unregisterFlush: (() => void) | null = null;

    const cleanupFns: Array<() => void> = [];

    const subscribeAndRegister = () => {
      unregisterFlush = registerFlush(docId, (intent) => {
        if (isStale()) return null;
        if (!userEdited) return lastSynced;
        // userEdited is set by the SYNCHRONOUS doc-change tap (RR01), so
        // this export reads the live ProseMirror document — never a stale
        // pre-debounce copy.
        const full = composeFull();
        if (intent === 'snapshot') return full;
        lastSynced = full;
        adapter.markSynced(full);
        return full;
      });
      // The synchronous transaction tap (RR01): flag + debounce-schedule on
      // every real doc change. The old async markdownUpdated path carried a
      // 200ms library-internal debounce and lost input typed right before a
      // mode switch / save / close.
      const offSync = adapter.onSyncDocChange(() => {
        userEdited = true;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          syncIfChanged();
        }, 200);
      });
      cleanupFns.push(
        offSync,
        registerImageInserter(docId, (reference, alt) => {
          if (isStale() || !adapter.insertImage(reference, alt)) return false;
          if (timer) clearTimeout(timer);
          timer = null;
          syncIfChanged();
          return true;
        }),
      );
      const offSearch = adapter.attachSearch(pane, host);
      if (offSearch) cleanupFns.push(offSearch);
      mountedOk = true;
      setReady(true);
    };

    if (stashed) {
      stashed.reattach(host);
      // F04: the revision effect above cannot run while this component is
      // unmounted, and on remount it fires BEFORE adapterRef is set — so a
      // root change that happened while the editor was stashed (saveAs from
      // another tab/mode) is caught HERE, comparing the revision recorded on
      // the adapter against the current one.
      adapter.syncAssetRootRevision(currentAssetRootRevision());
      subscribeAndRegister();
    } else {
      // Allow an already superseded effect (including StrictMode's probe)
      // to cancel before building a heavyweight document.
      void Promise.resolve()
        .then(() =>
          disposedForUnmount
            ? null
            : adapter.mount(host, text, {
                documentId: docId,
                resolveImage,
                onImageError: (message) => useAppStore.getState().pushToast(message),
                assetRootRevision: currentAssetRootRevision(),
              }),
        )
        .then((guard) => {
          if (disposedForUnmount || !guard) return;
          if (!guard.allowed || !guard.semanticEquivalent) {
            // Switch first: a successful setMode clears any guard banner, so
            // the denial message must be written after it to stay visible.
            useAppStore.getState().setMode(docId, 'source');
            useAppStore.getState().setRichEligibility(docId, false, guard.reasons);
            useAppStore.getState().setGuardBanner(docId, 'richUnavailableBack');
            return;
          }
          subscribeAndRegister();
          // F04: the root may have moved while mount() was awaiting.
          adapter.syncAssetRootRevision(currentAssetRootRevision());
        })
        .catch((e: unknown) => {
          if (!disposedForUnmount) setMountError(String(e));
        });
    }

    return () => {
      disposedForUnmount = true;
      if (timer) clearTimeout(timer);
      // Flush actual user edits only (04-06): pure Milkdown normalization
      // never marks the document dirty.
      syncIfChanged();
      for (const off of cleanupFns) off();
      unregisterFlush?.();
      adapterRef.current = null;
      const current = useAppStore.getState().docs.find((doc) => doc.id === docId);
      if (
        mountedOk &&
        current?.generation === mountedGeneration &&
        current.richEligibility.allowed &&
        current.canonicalText.length <= 256 * 1024
      ) {
        // Keep the editor alive for the next mount (R13) — undo history and
        // view state are inside the Crepe instance and cannot be transplanted.
        stashRichEditor(docId, adapter);
      } else {
        adapter.dispose();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount exactly once per key
  }, [docId]);

  useEffect(() => {
    if (ready && headings) adapterRef.current?.setHeadings(headings);
  }, [ready, headings]);

  useEffect(() => {
    if (!ready || !adapterRef.current) return;
    headingTarget(adapterRef.current);
    return () => headingTarget(null);
  }, [ready, headingTarget]);

  return (
    <div
      className="rich-editor-wrap"
      data-testid="rich-editor"
      data-selection-toolbar={showSelectionToolbar}
      data-block-edit-buttons={showBlockEditButtons}
      ref={paneRef}
    >
      {mountError ? (
        <div className="editor-error">{t('richInitFailed', { error: mountError })}</div>
      ) : null}
      {!ready && !mountError && !JSDOM_ENV ? (
        <div className="editor-loading">{t('richInitializing')}</div>
      ) : null}
      <div ref={hostRef} />
    </div>
  );
}
