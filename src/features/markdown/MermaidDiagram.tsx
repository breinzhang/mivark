import { useEffect, useState } from 'react';
import { renderMermaidSvg, sanitizeMermaidSvg } from './mermaid';

/**
 * Read-mode mermaid rendering (ADR-0004): the raw SVG from mermaid
 * (securityLevel 'strict') passes an SVG-aware DOMPurify again before
 * insertion — the app never renders unsanitized document-sourced markup, and
 * foreignObject label islands survive. Invalid diagram syntax keeps the
 * source readable next to the error instead of disappearing.
 *
 * Freshness is per-component: the effect's `cancelled` flag drops results of
 * old props/unmounted instances, and one diagram rendering never invalidates
 * another (H02 — every render delivers its own result).
 */
export function MermaidDiagram(props: { code: string }): React.ReactElement | null {
  const { code } = props;
  const [state, setState] = useState<{ svg: string | null; error: string | null }>({
    svg: null,
    error: null,
  });

  useEffect(() => {
    if (!code.trim()) return;
    let cancelled = false;
    void renderMermaidSvg(code)
      .then((svg) => {
        if (!cancelled) setState({ svg, error: null });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState({ svg: null, error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  if (!code.trim()) return null;

  if (state.error) {
    return (
      <figure className="mermaid-figure" data-testid="mermaid-error">
        <div className="mermaid-error">图表语法错误:{state.error.split('\n').pop()}</div>
        <pre>
          <code>{code}</code>
        </pre>
      </figure>
    );
  }
  if (!state.svg) {
    return (
      <div className="mermaid-diagram mermaid-loading" data-testid="mermaid-loading">
        图表渲染中…
      </div>
    );
  }
  return (
    <div
      className="mermaid-diagram"
      data-testid="mermaid-diagram"
      dangerouslySetInnerHTML={{ __html: sanitizeMermaidSvg(state.svg) }}
    />
  );
}
