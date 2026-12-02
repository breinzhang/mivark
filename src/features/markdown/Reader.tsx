import { useTranslation } from '../../shared/i18n/react';
import {
  createElement,
  startTransition,
  useEffect,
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
import { useDocumentScroll } from '../../documents/useDocumentScroll';
import { MermaidDiagram } from './MermaidDiagram';
import { isMermaidLanguage } from './mermaid';
import { isEmbeddedImage } from './embeddedImage';
import { readerRemarkPlugins } from './markdownPlugins';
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

function slugHeadingText(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      // eslint-disable-next-line no-control-regex -- strip control chars from ids
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-') || 'section'
  );
}

/** Extract raw text from a hast node tree (for heading slugs). */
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
  const anchor = !!href && href.length > 1 && href.startsWith('#');
  const local = !!href && !external && !anchor && !HAS_SCHEME.test(href);
  const blocked = !external && !anchor && !local;

  const openTarget = (target: string) => {
    const store = useAppStore.getState();
    const existing = store.docs.find((d) => d.file?.path === target);
    if (existing) {
      store.activate(existing.id);
      return;
    }
    // The click is explicit user intent (same trust level as a recent-file
    // click), so authorize the target before opening (R06/R14).
    void invoke('authorize_paths', { paths: [target] })
      .then(() => store.openPaths([target], { preview: true }))
      .catch(() => undefined);
  };

  const onClick = (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (external && href) {
      void invoke('open_external_url', { url: href }).catch(() => undefined);
      return;
    }
    if (anchor && href) {
      const id = slugHeadingText(decodeURIComponent(href.slice(1)));
      document.getElementById(`reader-h-${id}`)?.scrollIntoView({ behavior: 'smooth' });
      return;
    }
    if (local && href) {
      const store = useAppStore.getState();
      const doc = store.docs.find((d) => d.id === documentId);
      const basePath = doc?.file?.path ?? '';
      if (!basePath) return;
      if (basePath.startsWith('virtual:')) {
        // In-memory test documents have no directory; open the reference as-is.
        const target = href.split('#')[0] ?? href;
        if (target) openTarget(target);
        return;
      }
      // Path semantics live on the Rust side (RR08): it strips fragment and
      // query, percent-decodes, joins with the document's directory and
      // canonicalizes — correct for Windows backslash paths, UNC roots and
      // drive letters, which no frontend string surgery can replicate.
      void invoke('resolve_relative_target', { documentPath: basePath, reference: href })
        .then((target) => {
          if (target) openTarget(target);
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
}): React.ReactElement {
  const t = useTranslation();
  const { documentId, src, alt } = props;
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

  if (embedded) return <img src={src} alt={alt ?? ''} loading="lazy" />;
  if (failed) {
    return (
      <span className="img-placeholder" role="img" aria-label={alt ?? t('image')}>
        {t('imageUnavailable', { reason: failed })}
      </span>
    );
  }
  if (!resolved) {
    return <span className="img-placeholder">{t('inlineImageLoading')}</span>;
  }
  return <img src={resolved} alt={alt ?? ''} loading="lazy" />;
}

/**
 * Platform-correct mdasset URL (shared with the WYSIWYG image resolver and
 * the standalone image viewer; see shared/assetUrl.ts).
 */
export { buildAssetUrl } from '../../shared/assetUrl';

function ScrollableTable({ children }: { children?: ReactNode }): React.ReactElement {
  const t = useTranslation();
  return (
    <div className="table-scroll" tabIndex={0} aria-label={t('scrollableTable')}>
      <table>{children}</table>
    </div>
  );
}

// Keep short files synchronous. In Reader, parsing a large document must not
// keep the mode toolbar from responding while the user switches to editing.
const OFF_THREAD_MIN_LENGTH = 256 * 1024;

function usePreparedMarkdown(text: string | null): Root | null | undefined {
  const [prepared, setPrepared] = useState<{ text: string; tree: Root | null }>();

  useEffect(() => {
    if (text === null) return;

    let worker: Worker | undefined;
    let active = true;
    const finish = (tree: Root | null) => {
      worker?.terminate();
      if (active) startTransition(() => setPrepared({ text, tree }));
    };
    try {
      worker = new Worker(new URL('./reader.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }: MessageEvent<string | null>) => {
        try {
          finish(data === null ? null : (JSON.parse(data) as Root));
        } catch {
          finish(null);
        }
      };
      worker.onerror = () => finish(null);
      worker.onmessageerror = () => finish(null);
      worker.postMessage(text);
    } catch {
      queueMicrotask(() => finish(null));
    }
    return () => {
      active = false;
      worker?.terminate();
    };
  }, [text]);

  return prepared?.text === text ? prepared.tree : undefined;
}

export default function Reader(props: {
  documentId: string;
  text: string;
  split?: boolean;
}): React.ReactElement {
  const t = useTranslation();
  const { documentId, text, split } = props;
  const offThread = !split && text.length >= OFF_THREAD_MIN_LENGTH && typeof Worker !== 'undefined';
  const prepared = usePreparedMarkdown(offThread ? text : null);
  const preparing = offThread && prepared === undefined;
  const remarkPlugins = useMemo<PluggableList>(
    () => (prepared ? [() => () => prepared] : readerRemarkPlugins),
    [prepared],
  );
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  useDocumentScroll(documentId, split ? 'split' : 'read', scrollerRef, !preparing, readerRef);
  useEffect(() => {
    const pane = paneRef.current;
    const scroller = scrollerRef.current;
    const reader = readerRef.current;
    if (pane && scroller && reader) return installRenderedSearch(pane, scroller, reader);
  }, []);
  const components = useMemo<Components>(() => {
    const heading = (level: number) => {
      const H = (p: { node?: unknown; children?: ReactNode }) => {
        const id = `reader-h-${slugHeadingText(hastText(p.node))}`;
        return createElement(`h${level}`, { id }, p.children);
      };
      return H;
    };
    // Fenced mermaid blocks render as diagrams (ADR-0004); all other fenced
    // code keeps the default <pre><code> rendering. NOTE: hast stores
    // className as a string ARRAY.
    const pre = (p: { node?: unknown; children?: ReactNode }) => {
      const codeEl = hastChildren(p.node)[0];
      const cls = hastProps(codeEl).className;
      const clsStr = Array.isArray(cls) ? cls.join(' ') : typeof cls === 'string' ? cls : '';
      const lang = /language-([\w-]+)/.exec(clsStr)?.[1] ?? null;
      if (lang && isMermaidLanguage(lang)) {
        return <MermaidDiagram code={hastText(codeEl)} />;
      }
      return <pre>{p.children}</pre>;
    };
    return {
      a: (p: { href?: string; children?: ReactNode }) => (
        <SafeLink documentId={documentId} href={p.href}>
          {p.children}
        </SafeLink>
      ),
      img: (p: { src?: string; alt?: string }) => (
        <SafeImage documentId={documentId} src={p.src} alt={p.alt} />
      ),
      table: ScrollableTable,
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
      h1: heading(1),
      h2: heading(2),
      h3: heading(3),
      h4: heading(4),
      h5: heading(5),
      h6: heading(6),
    };
  }, [documentId]);
  return (
    <div className="reader-pane" data-search-pane="reader" ref={paneRef}>
      <div
        className={split ? 'reader-scroll split-reader' : 'reader-scroll'}
        ref={scrollerRef}
        tabIndex={0}
        aria-label={t('markdownReadingArea')}
      >
        <div className="reader" ref={readerRef} style={{ maxWidth: 'var(--reading-width, 100%)' }}>
          {preparing ? (
            <p role="status">{t('loading')}</p>
          ) : (
            <ReactMarkdown
              remarkPlugins={remarkPlugins}
              components={components}
              urlTransform={(value, key, node) =>
                key === 'src' && node.tagName === 'img' && isEmbeddedImage(value)
                  ? value
                  : defaultUrlTransform(value)
              }
            >
              {prepared ? '' : text}
            </ReactMarkdown>
          )}
        </div>
      </div>
    </div>
  );
}
