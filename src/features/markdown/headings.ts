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
  const firstBreak = full.indexOf('\n');
  if (firstBreak === -1) return { headerRaw: '', body: full };

  const firstEnd = firstBreak > 0 && full[firstBreak - 1] === '\r' ? firstBreak - 1 : firstBreak;
  if (!/^---[ \t]*$/.test(full.slice(0, firstEnd))) {
    return { headerRaw: '', body: full };
  }

  let lineStart = firstBreak + 1;
  while (lineStart < full.length) {
    const lineBreak = full.indexOf('\n', lineStart);
    const lineEnd =
      lineBreak === -1
        ? full.length
        : lineBreak > lineStart && full[lineBreak - 1] === '\r'
          ? lineBreak - 1
          : lineBreak;
    if (/^---[ \t]*$/.test(full.slice(lineStart, lineEnd))) {
      const end = lineBreak === -1 ? full.length : lineBreak + 1;
      return { headerRaw: full.slice(0, end), body: full.slice(end) };
    }
    if (lineBreak === -1) break;
    lineStart = lineBreak + 1;
  }

  return { headerRaw: '', body: full };
}
