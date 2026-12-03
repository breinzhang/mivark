import { t } from '../../shared/i18n/locale';
// Shared mermaid rendering (WYSIWYG code-block preview + Reader).
//
// Security (ADR-0004): mermaid runs with securityLevel 'strict' — input is
// DOMPurify-sanitized by the library itself, click callbacks and HTML labels
// are disabled — and every embedding site passes output through an SVG-aware
// DOMPurify pass (the code-block component's own preview sanitizer, mirrored
// here for the Reader). No script execution and no remote fetch ever
// originate from document content (02-ARCHITECTURE §6 invariant). mermaid
// itself is lazily imported so documents without diagrams never pay the
// bundle cost.
import DOMPurify from 'dompurify';
import type { MermaidConfig } from 'mermaid';
import { getTheme, themes, type ThemeId } from '../../shared/themes';

export function isMermaidLanguage(language: string): boolean {
  return language.trim().toLowerCase() === 'mermaid';
}

/**
 * SVG-aware DOMPurify pass for embedding mermaid output (Reader path). Mirrors
 * the sanitizer the code-block component uses for its preview: keeps
 * `foreignObject` HTML islands (mermaid's node labels) while still stripping
 * anything active — a plain DOMPurify.sanitize() blanks those labels.
 */
let svgSanitizer: ((dirty: string) => string) | null = null;

export function sanitizeMermaidSvg(svg: string): string {
  if (!svgSanitizer) {
    const purify = DOMPurify();
    purify.addHook('uponSanitizeElement', (node, data) => {
      if (data.tagName === 'foreignobject') {
        const el = node as Element;
        const parent = el.parentElement;
        if (!parent || parent.namespaceURI !== 'http://www.w3.org/2000/svg') {
          el.parentNode?.removeChild(el);
        }
      }
    });
    svgSanitizer = (dirty: string) =>
      purify.sanitize(dirty, {
        ADD_TAGS: ['foreignObject'],
        ADD_ATTR: ['xmlns'],
        // Without this DOMPurify rejects HTML children of foreignObject (svg
        // namespace check), blanking mermaid's node labels.
        HTML_INTEGRATION_POINTS: { foreignobject: true },
      });
  }
  return svgSanitizer(svg);
}

let mermaidPromise: Promise<typeof import('mermaid')> | null = null;
let configuredTheme: ThemeId | undefined;

function configureMermaid(mermaid: (typeof import('mermaid'))['default'], print: boolean): void {
  const root = document.documentElement;
  const { id, scheme } = getTheme(print ? 'light' : root.dataset.theme) ?? themes[0];
  if (configuredTheme === id) return;

  let appearance: Pick<MermaidConfig, 'theme' | 'themeVariables'>;
  if (id === 'light' || id === 'dark') {
    appearance = { theme: id === 'dark' ? 'dark' : 'default' };
  } else {
    const styles = getComputedStyle(root);
    const color = (token: string) => styles.getPropertyValue(token).trim();
    const foreground = color('--fg');
    appearance = {
      theme: 'base',
      themeVariables: {
        darkMode: scheme === 'dark',
        background: color('--bg'),
        textColor: foreground,
        lineColor: color('--fg-secondary'),
        primaryColor: color('--bg-elevated'),
        primaryTextColor: foreground,
        primaryBorderColor: color('--accent'),
        secondaryColor: color('--bg-chrome'),
        secondaryTextColor: foreground,
        tertiaryColor: color('--bg-subtle'),
        tertiaryTextColor: foreground,
      },
    };
  }

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    ...appearance,
    // Pure SVG <text> labels survive the SVG sanitization pass.
    flowchart: { htmlLabels: false },
    class: { htmlLabels: false },
    er: { useMaxWidth: true },
    sequence: { useMaxWidth: true },
  });
  configuredTheme = id;
}

/** Render ids must be unique per call; a monotonic counter does it. */
let idCounter = 0;

async function renderUnchecked(code: string, print = false): Promise<string> {
  const { default: mermaid } = await (mermaidPromise ??= import('mermaid'));
  // Mermaid uses global configuration. Only reconfigure inside the render queue.
  configureMermaid(mermaid, print);
  idCounter += 1;
  // Mermaid needs a mounted element for text measurement. Own the staging
  // node so a failed render can never leave its temporary SVG in the window.
  const staging = document.createElement('div');
  staging.className = 'mermaid-render-staging';
  staging.setAttribute('aria-hidden', 'true');
  document.body.append(staging);
  try {
    const { svg } = await mermaid.render(`mivark-mermaid-${idCounter}`, code, staging);
    return svg;
  } finally {
    staging.remove();
  }
}

/**
 * All mermaid renders (Reader + code-block preview) share ONE serial queue:
 * mermaid keeps global state during a render, and serialization keeps the
 * pipeline deterministic for multi-diagram documents. Unlike a global
 * staleness token, every queued task still delivers its OWN result — unrelated
 * diagrams never cancel each other (H02).
 */
let renderChain: Promise<unknown> = Promise.resolve();

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const run = renderChain.then(task, task);
  renderChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Render `code` to an SVG string (Reader path). Skip work superseded by the
 * same caller while it was queued; other diagrams still receive their results.
 */
export async function renderMermaidSvg(
  code: string,
  signal?: AbortSignal,
  print = false,
): Promise<string> {
  return enqueueRender(() => {
    if (signal?.aborted) throw signal.reason;
    return renderUnchecked(code, print);
  });
}

/** Short, sanitized-safe HTML for an invalid diagram. */
export function mermaidErrorHtml(message: string): string {
  const brief = message.split('\n').filter(Boolean).slice(-1)[0] ?? String(message);
  const safe = brief.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c);
  return `<div class="mermaid-error" role="img" aria-label="${t('diagramErrorLabel')}">${t('diagramError', { error: safe })}</div>`;
}

export type CodeBlockPreviewApplier = (value: string | HTMLElement | null) => void;

/**
 * Freshness identity of ONE code-block node view (H03 + round-7 I01). The
 * Crepe code-block component invokes renderPreview with no node identity, so
 * the node-view adapter layer (mermaidBlockView.ts) constructs one token per
 * block and passes it along:
 *
 * - `generation` is bumped by EVERY renderPreview call of that block — the
 *   component only calls it when the block's text/language changed, so each
 *   call supersedes all earlier requests of the SAME block.
 * - `alive` flips false when the node view is destroyed (block deleted,
 *   editor disposed) and never recovers.
 *
 * A queued render may only apply while its block is alive AND no newer
 * request superseded it. Content NEVER identifies a block: identical diagram
 * text in two blocks is legitimate, and twin content must not validate a
 * switched-away block's stale render (round-7 I01).
 */
export interface MermaidPreviewBlockToken {
  generation: number;
  alive: boolean;
  delay: number;
  timer: ReturnType<typeof setTimeout> | null;
  themeListener?: () => void;
}

export function createMermaidPreviewBlockToken(delay = 250): MermaidPreviewBlockToken {
  return { generation: 0, alive: true, delay, timer: null };
}

export function invalidateMermaidPreview(block: MermaidPreviewBlockToken): void {
  block.generation += 1;
  if (block.timer !== null) {
    clearTimeout(block.timer);
    block.timer = null;
  }
}

/**
 * CodeBlockConfig.renderPreview hook (Crepe CodeMirror feature): mermaid code
 * blocks get a live diagram preview; every other language returns null and
 * keeps the plain CodeMirror editor.
 *
 * Renders run through one global serial queue (see enqueueRender) and apply
 * only while their block's token is still current — a render that waited in
 * the queue while its block switched to a plain language (or was edited /
 * deleted / unmounted) must NOT write an old diagram back into the preview
 * ref the component has already cleared (H03).
 */
export function mermaidRenderPreview(
  language: string,
  content: string,
  applyPreview: CodeBlockPreviewApplier,
  block: MermaidPreviewBlockToken,
): void | null {
  invalidateMermaidPreview(block);
  if (!block.alive || !isMermaidLanguage(language) || !content.trim()) return null;

  const request = block.generation;
  const isCurrent = () => block.alive && block.generation === request;
  const render = () => {
    block.timer = null;
    void enqueueRender(async () => {
      if (!isCurrent()) return;
      try {
        const svg = await renderUnchecked(content);
        if (isCurrent()) applyPreview(svg);
      } catch (error) {
        if (isCurrent()) {
          applyPreview(mermaidErrorHtml(error instanceof Error ? error.message : String(error)));
        }
      }
    });
  };
  if (block.delay > 0) block.timer = setTimeout(render, block.delay);
  else render();
  return undefined;
}
