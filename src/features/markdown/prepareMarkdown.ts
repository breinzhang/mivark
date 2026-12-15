import type { Heading, Root } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { isWindowsBackslashPath, normalizeWindowsBackslashPath } from './fileLinks';
import { parseFrontmatter, type FrontmatterData } from './frontmatter';
import { slugHeadingText, splitFrontmatter, type MarkdownHeading } from './headings';
import { readerRemarkPlugins, type MdastLikeNode } from './markdownPlugins';

export interface PreparedMarkdown {
  tree: Root;
  headings: MarkdownHeading[];
  frontmatter: FrontmatterData | null;
}

const processor = unified().use(remarkParse).use(readerRemarkPlugins);

function headingText(node: MdastLikeNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (node.type === 'image' || node.type === 'imageReference') {
    return typeof node.alt === 'string' ? node.alt : '';
  }
  if (node.type === 'break') return ' ';
  return node.children?.map(headingText).join('') ?? '';
}

function skipEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function extractDestinationToken(rawInner: string): string | null {
  const trimmed = rawInner.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<')) {
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === '>' && !skipEscaped(trimmed, i)) {
        return trimmed.slice(1, i);
      }
      if (trimmed[i] === '\n' || trimmed[i] === '\r') return null;
    }
    return null;
  }
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (/\s/.test(ch)) return trimmed.slice(0, i);
    if (ch === '(' && !skipEscaped(trimmed, i)) depth++;
    else if (ch === ')' && !skipEscaped(trimmed, i)) {
      if (depth === 0) return trimmed.slice(0, i);
      depth--;
    }
  }
  return trimmed;
}

function extractRawDestination(body: string, node: MdastLikeNode): string | null {
  const pos = node.position as
    { start?: { offset?: number }; end?: { offset?: number } } | undefined;
  const start = pos?.start?.offset;
  const end = pos?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return null;
  const raw = body.slice(start, end);

  if (node.type === 'definition') {
    let i = 0;
    if (raw[i] !== '[') return null;
    i++;
    while (i < raw.length && (raw[i] !== ']' || skipEscaped(raw, i))) i++;
    if (raw[i] !== ']' || raw[i + 1] !== ':') return null;
    return extractDestinationToken(raw.slice(i + 2));
  }

  if (node.type !== 'link' && node.type !== 'image') return null;
  if (!raw.endsWith(')')) return null;
  let i = node.type === 'image' ? 1 : 0;
  if (raw[i] !== '[') return null;
  let bracketDepth = 0;
  for (; i < raw.length; i++) {
    if (skipEscaped(raw, i)) continue;
    if (raw[i] === '[') bracketDepth++;
    else if (raw[i] === ']') {
      bracketDepth--;
      if (bracketDepth === 0) break;
    }
  }
  if (bracketDepth !== 0 || raw[i + 1] !== '(') return null;
  return extractDestinationToken(raw.slice(i + 2, raw.length - 1));
}

function recoverWindowsBackslashUrl(body: string, node: MdastLikeNode): void {
  if (node.type !== 'link' && node.type !== 'image' && node.type !== 'definition') return;
  const rawDest = extractRawDestination(body, node);
  if (!rawDest || !isWindowsBackslashPath(rawDest)) return;
  node.url = normalizeWindowsBackslashPath(rawDest);
}

export function prepareMarkdown(text: string): PreparedMarkdown {
  const { headerRaw, body } = splitFrontmatter(text);
  const frontmatter = parseFrontmatter(headerRaw);
  const headerLineOffset = headerRaw ? headerRaw.split('\n').length - 1 : 0;
  const tree = processor.runSync(processor.parse(body)) as Root;
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const headings: MarkdownHeading[] = [];

  const visit = (node: MdastLikeNode) => {
    recoverWindowsBackslashUrl(body, node);
    if (node.type !== 'heading') {
      node.children?.forEach(visit);
      return;
    }

    const heading = node as unknown as Heading;
    const position = heading.position?.start;
    if (position) {
      const plainText = headingText(node);
      const base = slugHeadingText(plainText);
      let id = base;
      let suffix = nextSuffix.get(base) ?? 1;
      while (used.has(id)) id = `${base}-${suffix++}`;
      nextSuffix.set(base, suffix);
      used.add(id);
      headings.push({
        id,
        title: plainText.trim().replace(/\s+/g, ' '),
        level: heading.depth,
        line: position.line + headerLineOffset,
      });
      heading.data = {
        ...heading.data,
        hProperties: {
          ...heading.data?.hProperties,
          'data-markdown-heading-id': id,
          tabIndex: -1,
        },
      };
    }
    node.children?.forEach(visit);
  };
  visit(tree as unknown as MdastLikeNode);
  return { tree, headings, frontmatter };
}
