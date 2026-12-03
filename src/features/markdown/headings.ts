export interface MarkdownHeading {
  id: string;
  title: string;
  level: number;
  line: number;
}

export interface MarkdownHeadingTarget {
  jumpToHeading(heading: MarkdownHeading, focus: boolean): boolean;
}

export function slugHeadingText(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      // eslint-disable-next-line no-control-regex -- preserve Reader's existing slug normalization
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-') || 'section'
  );
}

export function readerHeadingId(id: string): string {
  return `reader-h-${id}`;
}

export function findMarkdownHeading(
  headings: readonly MarkdownHeading[],
  fragment: string,
): MarkdownHeading | undefined {
  let id: string;
  try {
    id = decodeURIComponent(fragment);
  } catch {
    return undefined;
  }
  // Markdown's URL normalization can escape a malformed literal percent
  // sign. A heading ID never needs a percent sign after decoding.
  if (!id.trim() || id.includes('%')) return undefined;
  return (
    headings.find((heading) => heading.id === id) ??
    headings.find((heading) => heading.id === slugHeadingText(id))
  );
}

/** Keep the same leading YAML boundary as the rich editor. */
export function splitFrontmatter(full: string): { headerRaw: string; body: string } {
  const match = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(full);
  const end = match?.[0].length ?? 0;
  return { headerRaw: full.slice(0, end), body: full.slice(end) };
}
