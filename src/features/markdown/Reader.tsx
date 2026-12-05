import { useTranslation } from '../../shared/i18n/react';
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import type { Root } from 'mdast';
import type { PluggableList } from 'unified';
import { invoke } from '../../shared/ipc';
import { buildAssetUrl } from '../../shared/assetUrl';
import { useAppStore } from '../../documents/store';
import { useDocumentScroll, type ScrollTopHandoff } from '../../documents/useDocumentScroll';
import { MermaidDiagram } from './MermaidDiagram';
import { isMermaidLanguage } from './mermaid';
import { isEmbeddedImage } from './embeddedImage';
import type { MarkdownHeadingTarget } from './headings';
import { installRenderedSearch } from '../search/renderedSearch';

/**
 * Read mode: react-markdown + remark-gfm. Raw HTML is never rendered
 * (no rehype-raw). External links go through the controlled opener only on
 * user click; remote/local images are never fetched automatically — local
 * references are resolved through the mdasset protocol with backend path
 * validation (02-ARCHITECTURE.md §6).
 *
 * Link classes (R14): `#anchors` scroll in-page (headings carry slug ids),
 * relative `./doc.md` links open/activate local documents (click = explicit
 * user intent, so the target is authorized first), http(s)/mailto go through
 * the opener, everything else stays blocked.
 */

const SAFE_URL = /^(https?:|mailto:)/i;
const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Extract raw code text from a hast node tree. */
function hastText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; value?: unknown; children?: unknown[] };
  if (n.type === 'text') return typeof n.value === 'string' ? n.value : '';
  if (Array.isArray(n.children)) return n.children.map(hastText).join('');
  return '';
}

function hastChildren(node: unknown): unknown[] {
  if (node && typeof node === 'object' && 'children' in node) {
    const c = (node as { children?: unknown }).children;
    return Array.isArray(c) ? c : [];
  }
  return [];
}

function hastProps(node: unknown): Record<string, unknown> {
  if (node && typeof node === 'object' && 'properties' in node) {
    const p = (node as { properties?: unknown }).properties;
    return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  }
  return {};
}

/** Resolve a relative link target against the current document's directory. */
export function SafeLink(props: {
  documentId: string;
  href: string | undefined;
  children?: ReactNode;
}): React.ReactElement {
  const t = useTranslation();
  const { documentId, href, children } = props;
  const external = !!href && SAFE_URL.test(href);
  const anchor = !!href && href.startsWith('#');
  const local = !!href && !external && !anchor && !HAS_SCHEME.test(href);
  const blocked = !external && !anchor && !local;

  const openTarget = (target: string, fragment: string | undefined) => {
    const store = useAppStore.getState();
    const existing = store.docs.find((d) => d.file?.path === target);
    if (existing) {
      store.activate(existing.id);
      if (fragment) store.requestMarkdownNavigation(existing.id, fragment);
      return;
    }
    // The click is explicit user intent (same trust level as a recent-file
    // click), so authorize the target before opening (R06/R14).
    void invoke('authorize_paths', { paths: [target] })
      .then(() => store.openPaths([target], { preview: true, markdownFragment: fragment }))
      .catch(() => undefined);
  };

  const onClick = (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (external && href) {
      void invoke('open_external_url', { url: href }).catch(() => undefined);
      return;
    }
    if (anchor && href) {
      if (href.length > 1)
        useAppStore.getState().requestMarkdownNavigation(documentId, href.slice(1));
      return;
    }
    if (local && href) {
      const store = useAppStore.getState();
      const doc = store.docs.find((d) => d.id === documentId);
      const basePath = doc?.file?.path ?? '';
      if (!basePath) return;
      const hash = href.indexOf('#');
      const fragment = hash < 0 ? undefined : href.slice(hash + 1);
      if (basePath.startsWith('virtual:')) {
        // In-memory test documents have no directory; open the reference as-is.
        const target = href.split('#')[0] ?? href;
        if (target) openTarget(target, fragment);
        return;
      }
      // Path semantics live on the Rust side (RR08): it strips fragment and
      // query, percent-decodes, joins with the document's directory and
      // canonicalizes — correct for Windows backslash paths, UNC roots and
      // drive letters, which no frontend string surgery can replicate.
      void invoke('resolve_relative_target', { documentPath: basePath, reference: href })
        .then((target) => {
          if (target) openTarget(target, fragment);
        })
        .catch(() => undefined);
    }
  };

  return (
    <a
      href={blocked ? undefined : href}
      title={blocked ? t('blockedLink', { link: href ?? t('emptyLink') }) : undefined}
      onClick={onClick}
    >
      {children}
      {blocked ? ' ⛔' : ''}
    </a>
  );
}

/** Resolve a local image reference through register_asset; never fetch remote. */
export function SafeImage(props: {
  documentId: string;
  src: string | undefined;
  alt?: string;
  eager?: boolean;
}): React.ReactElement {
  const t = useTranslation();
  const { documentId, src, alt, eager } = props;
  // Asset-root version (RR09): when the document moves to another directory
  // (saveAs), a previously resolved id points into the OLD root — reset and
  // re-resolve against the new one.
  const assetRootRevision = useAppStore(
    (s) => s.docs.find((d) => d.id === documentId)?.assetRootRevision ?? 0,
  );

  // Deterministic rejection is computed during render — no network, no state.
  const embedded = !!src && isEmbeddedImage(src);
  const blocked = !src
    ? 'emptyImageReference'
    : /^(https?:|data:|blob:|javascript:)/i.test(src.trim())
      ? 'blockedImage'
      : null;

  const [state, setState] = useState<{
    resolved: string | null;
    failed: boolean;
    src: string | undefined;
    rootRev: number;
  }>({ resolved: null, failed: false, src, rootRev: assetRootRevision });
  if (state.src !== src || state.rootRev !== assetRootRevision) {
    // Reset derived state when the reference or the asset root changes
    // (during render).
    setState({ resolved: null, failed: false, src, rootRev: assetRootRevision });
  }
  const resolved =
    !blocked && state.src === src && state.rootRev === assetRootRevision ? state.resolved : null;
  const failed = blocked
    ? t(blocked)
    : state.src === src && state.rootRev === assetRootRevision && state.failed
      ? t('imagePathUnavailable')
      : null;

  useEffect(() => {
    if (embedded || blocked || state.src !== src || state.resolved || state.failed) return;
    let cancelled = false;
    void invoke('register_asset', { documentId, reference: src as string })
      .then((asset) => {
        if (!cancelled)
          setState({
            resolved: buildAssetUrl(documentId, asset.assetId),
            failed: false,
            src,
            rootRev: assetRootRevision,
          });
      })
      .catch(() => {
        if (!cancelled)
          setState({
            resolved: null,
            failed: true,
            src,
            rootRev: assetRootRevision,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [
    documentId,
    src,
    blocked,
    embedded,
    state.resolved,
    state.failed,
    state.src,
    state.rootRev,
    assetRootRevision,
  ]);

  const loading = eager ? 'eager' : 'lazy';
  if (embedded) return <img src={src} alt={alt ?? ''} loading={loading} />;
  if (failed) {
    return (
      <span className="img-placeholder" role="img" aria-label={alt ?? t('image')}>
        {t('imageUnavailable', { reason: failed })}
      </span>
    );
  }
  if (!resolved) {
    return (
      <span className="img-placeholder" data-image-loading="">
        {t('inlineImageLoading')}
      </span>
    );
  }
  return <img src={resolved} alt={alt ?? ''} loading={loading} />;
}

/**
 * Platform-correct mdasset URL (shared with the WYSIWYG image resolver and
 * the standalone image viewer; see shared/assetUrl.ts).
 */
export { buildAssetUrl } from '../../shared/assetUrl';

function ScrollableTable({
  children,
  print,
}: {
  children?: ReactNode;
  print: boolean;
}): React.ReactElement {
  const t = useTranslation();
  return (
    <div
      className="table-scroll"
      tabIndex={print ? undefined : 0}
      aria-label={print ? undefined : t('scrollableTable')}
    >
      <table>{children}</table>
    </div>
  );
}

export const MarkdownContent = memo(function MarkdownContent({
  documentId,
  tree,
  print = false,
}: {
  documentId: string;
  tree: Root | null | undefined;
  print?: boolean;
}): React.ReactElement {
  const t = useTranslation();
  const remarkPlugins = useMemo<PluggableList>(() => (tree ? [() => () => tree] : []), [tree]);
  const components = useMemo<Components>(() => {
    // Fenced mermaid blocks render as diagrams (ADR-0004); all other fenced
    // code keeps the default <pre><code> rendering. NOTE: hast stores
    // className as a string ARRAY.
    const pre = (p: { node?: unknown; children?: ReactNode }) => {
      const codeEl = hastChildren(p.node)[0];
      const cls = hastProps(codeEl).className;
      const clsStr = Array.isArray(cls) ? cls.join(' ') : typeof cls === 'string' ? cls : '';
      const lang = /language-([\w-]+)/.exec(clsStr)?.[1] ?? null;
      if (lang && isMermaidLanguage(lang)) {
        return <MermaidDiagram code={hastText(codeEl)} print={print} />;
      }
      return <pre>{p.children}</pre>;
    };
    return {
      a: ({ href, children }) =>
        print ? (
          <a
            href={href && SAFE_URL.test(href) ? href : undefined}
            tabIndex={-1}
            onClick={(event) => event.preventDefault()}
          >
            {children}
          </a>
        ) : (
          <SafeLink documentId={documentId} href={href}>
            {children}
          </SafeLink>
        ),
      img: (p: { src?: string; alt?: string }) => (
        <SafeImage documentId={documentId} src={p.src} alt={p.alt} eager={print} />
      ),
      table: ({ children }) => <ScrollableTable print={print}>{children}</ScrollableTable>,
      ul: ({ className, children }) => (
        <ul className={className} role="list">
          {children}
        </ul>
      ),
      ol: ({ node, start, className, children }) => {
        const items = node?.children.filter((child) => child.type === 'element').length ?? 1;
        const markerLength = String((start ?? 1) + items - 1).length + 1;
        return (
          <ol
            className={className}
            role="list"
            start={start}
            style={
              {
                '--list-marker-chars': markerLength,
                '--list-start': (start ?? 1) - 1,
              } as CSSProperties
            }
          >
            {children}
          </ol>
        );
      },
      pre,
    };
  }, [documentId, print]);
  if (tree === undefined) return <p role="status">{t('loading')}</p>;
  if (tree === null) return <p role="status">{t('markdownPreparationFailed')}</p>;
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      components={components}
      urlTransform={(value, key, node) =>
        key === 'src' && node.tagName === 'img' && isEmbeddedImage(value)
          ? value
          : defaultUrlTransform(value)
      }
    />
  );
});

function captureScrollTop(scroller: HTMLElement, content: HTMLElement) {
  const range = scroller.scrollHeight - scroller.clientHeight;
  const progress = range > 0 ? Math.max(0, Math.min(1, scroller.scrollTop / range)) : 0;
  const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
  const blocks = Array.from(content.children);
  const index = blocks.findIndex((block) => block.getBoundingClientRect().bottom > viewportTop);
  const block = blocks[index];
  const bounds = block?.getBoundingClientRect();
  const tag = block?.localName;
  const text = block?.textContent?.trim();
  const offset = bounds ? (viewportTop - bounds.top) / Math.max(1, bounds.height) : 0;

  return (target: HTMLElement) => {
    const targetRange = target.scrollHeight - target.clientHeight;
    // Match the visible block across layouts with different fonts and spacing.
    // Custom blocks can render different markup, so fall back to scroll progress.
    const match = target.querySelector('.ProseMirror')?.children[index];
    if (
      !match ||
      progress === 0 ||
      progress === 1 ||
      match.localName !== tag ||
      match.textContent?.trim() !== text
    ) {
      return progress * targetRange;
    }
    const bounds = match.getBoundingClientRect();
    const viewportTop = target.getBoundingClientRect().top + target.clientTop;
    const top = target.scrollTop + bounds.top - viewportTop + offset * bounds.height;
    return Math.max(0, Math.min(targetRange, top));
  };
}

function Reader(props: {
  documentId: string;
  tree: Root | null | undefined;
  split?: boolean;
  headingTarget(target: MarkdownHeadingTarget | null): void;
  scrollHandoff: ScrollTopHandoff;
}): React.ReactElement {
  const t = useTranslation();
  const { documentId, tree, split, headingTarget, scrollHandoff } = props;
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  useDocumentScroll(documentId, split ? 'split' : 'read', scrollerRef, !!tree, readerRef);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const reader = readerRef.current;
    if (split || !scroller || !reader) return;
    return () => {
      const { activeId, docs } = useAppStore.getState();
      if (
        activeId === documentId &&
        docs.find((doc) => doc.id === documentId)?.mode === 'wysiwyg'
      ) {
        scrollHandoff.current = captureScrollTop(scroller, reader);
      }
    };
  }, [documentId, scrollHandoff, split]);
  useEffect(() => {
    const pane = paneRef.current;
    const scroller = scrollerRef.current;
    const reader = readerRef.current;
    if (pane && scroller && reader) return installRenderedSearch(pane, scroller, reader);
  }, []);
  useEffect(() => {
    headingTarget({
      jumpToHeading(heading, focus) {
        const target = readerRef.current?.querySelector<HTMLElement>(
          `[data-markdown-heading-id="${CSS.escape(heading.id)}"]`,
        );
        if (!target) return false;
        target.scrollIntoView({ block: 'center' });
        if (focus) target.focus({ preventScroll: true });
        return true;
      },
    });
    return () => headingTarget(null);
  }, [headingTarget]);

  return (
    <div className="reader-pane" data-search-pane="reader" ref={paneRef}>
      <div
        className={split ? 'reader-scroll split-reader' : 'reader-scroll'}
        ref={scrollerRef}
        tabIndex={0}
        aria-label={t('markdownReadingArea')}
      >
        <div className="reader" ref={readerRef} style={{ maxWidth: 'var(--reading-width, 100%)' }}>
          <MarkdownContent tree={tree} documentId={documentId} />
        </div>
      </div>
    </div>
  );
}

export default memo(Reader);
