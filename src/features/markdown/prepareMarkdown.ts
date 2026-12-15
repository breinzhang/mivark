import type { Heading, Root } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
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

export function prepareMarkdown(text: string): PreparedMarkdown {
  const { headerRaw, body } = splitFrontmatter(text);
  const frontmatter = parseFrontmatter(headerRaw);
  const headerLineOffset = headerRaw ? headerRaw.split('\n').length - 1 : 0;
  const tree = processor.runSync(processor.parse(body), body) as Root;
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const headings: MarkdownHeading[] = [];

  const visit = (node: MdastLikeNode) => {
    if (node.type !== 'heading') {
      node.children?.forEach(visit);
      return;
    }

    const heading = node as unknown as Heading;
    const position = heading.position?.start;
    if (!position) return;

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
  };
  visit(tree as unknown as MdastLikeNode);
  return { tree, headings, frontmatter };
}
