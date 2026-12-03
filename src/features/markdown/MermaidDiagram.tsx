import { useTranslation } from '../../shared/i18n/react';
import { useEffect, useState } from 'react';
import { THEME_CHANGE_EVENT } from '../../shared/themes';
import { renderMermaidSvg, sanitizeMermaidSvg } from './mermaid';

/**
 * Read-mode mermaid rendering (ADR-0004): the raw SVG from mermaid
 * (securityLevel 'strict') passes an SVG-aware DOMPurify again before
 * insertion — the app never renders unsanitized document-sourced markup, and
 * foreignObject label islands survive. Invalid diagram syntax keeps the
 * source readable next to the error instead of disappearing.
 *
 * Each component cancels its own superseded requests. Other diagrams still
 * receive their results from the shared queue (H02).
 */
export function MermaidDiagram(props: {
  code: string;
  print?: boolean;
}): React.ReactElement | null {
  const t = useTranslation();
  const { code, print } = props;
  const [state, setState] = useState<{ svg: string | null; error: string | null }>({
    svg: null,
    error: null,
  });

  useEffect(() => {
    if (!code.trim()) return;
    let pending: AbortController | undefined;
    const refresh = () => {
      pending?.abort();
      const { signal } = (pending = new AbortController());
      void renderMermaidSvg(code, signal, print)
        .then((svg) => {
          if (!signal.aborted) setState({ svg, error: null });
        })
        .catch((e: unknown) => {
          if (signal.aborted) return;
          setState({ svg: null, error: e instanceof Error ? e.message : String(e) });
        });
    };
    if (!print) document.addEventListener(THEME_CHANGE_EVENT, refresh);
    refresh();
    return () => {
      document.removeEventListener(THEME_CHANGE_EVENT, refresh);
      pending?.abort();
    };
  }, [code, print]);

  if (!code.trim()) return null;

  if (state.error) {
    return (
      <figure className="mermaid-figure" data-testid="mermaid-error">
        <div className="mermaid-error">
          {t('diagramError', { error: state.error.split('\n').pop() ?? '' })}
        </div>
        <pre>
          <code>{code}</code>
        </pre>
      </figure>
    );
  }
  if (!state.svg) {
    return (
      <div className="mermaid-diagram mermaid-loading" data-testid="mermaid-loading">
        {t('diagramLoading')}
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
