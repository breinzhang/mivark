import { useState } from 'react';
import { useTranslation } from '../../shared/i18n/react';
import type { MarkdownHeading } from './headings';

const PAGE_SIZE = 200;

interface OutlineNode {
  heading: MarkdownHeading;
  children: OutlineNode[];
}

function outlineTree(headings: readonly MarkdownHeading[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const trail: OutlineNode[] = [];
  for (const heading of headings) {
    while (trail.length && trail.at(-1)!.heading.level >= heading.level) trail.pop();
    const node = { heading, children: [] };
    (trail.at(-1)?.children ?? roots).push(node);
    trail.push(node);
  }
  return roots;
}

function HeadingList({
  nodes,
  onJump,
}: {
  nodes: OutlineNode[];
  onJump(heading: MarkdownHeading): void;
}): React.ReactElement {
  const t = useTranslation();
  return (
    <ul>
      {nodes.map(({ heading, children }) => {
        const title = heading.title || t('markdownEmptyHeading');
        return (
          <li key={heading.id}>
            <button type="button" title={title} onClick={() => onJump(heading)}>
              {title}
            </button>
            {children.length ? <HeadingList nodes={children} onJump={onJump} /> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function MarkdownOutline({
  documentId,
  headings,
  onJump,
}: {
  documentId: string;
  headings: readonly MarkdownHeading[] | null | undefined;
  onJump(heading: MarkdownHeading): void;
}): React.ReactElement {
  const t = useTranslation();
  const [page, setPage] = useState(0);
  const pageCount = Math.ceil((headings?.length ?? 0) / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pageCount - 1));
  return (
    <nav
      id={`markdown-outline-${documentId}`}
      className="markdown-outline"
      aria-label={t('markdownOutline')}
    >
      <div className="markdown-outline-title">{t('markdownOutlineTitle')}</div>
      {headings?.length ? (
        <>
          <div className="markdown-outline-list">
            <HeadingList
              nodes={outlineTree(headings.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE))}
              onJump={onJump}
            />
          </div>
          {pageCount > 1 ? (
            <div className="markdown-outline-pages">
              <button type="button" disabled={current === 0} onClick={() => setPage(current - 1)}>
                {t('previousPage')}
              </button>
              <span>
                {current + 1} / {pageCount}
              </span>
              <button
                type="button"
                disabled={current === pageCount - 1}
                onClick={() => setPage(current + 1)}
              >
                {t('nextPage')}
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <p role="status">
          {headings === undefined
            ? t('markdownOutlinePreparing')
            : headings === null
              ? t('markdownOutlineFailed')
              : t('markdownOutlineEmpty')}
        </p>
      )}
    </nav>
  );
}
