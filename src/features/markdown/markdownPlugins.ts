import remarkGfm from 'remark-gfm';
import type { PluggableList } from 'unified';

const PHRASING_CONTAINERS = new Set([
  'paragraph',
  'heading',
  'tableCell',
  'strong',
  'emphasis',
  'delete',
  'link',
  'mivarkUnderline',
]);

const BLOCK_CONTAINERS = new Set(['root', 'blockquote', 'listItem']);
const BR_PLACEHOLDER_PATTERN = /^<br\s*\/?\s*>$/i;

export interface MdastLikeNode {
  type: string;
  value?: string;
  children?: MdastLikeNode[];
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

function isBrHtml(node: MdastLikeNode): boolean {
  return (
    node.type === 'html' &&
    typeof node.value === 'string' &&
    BR_PLACEHOLDER_PATTERN.test(node.value.trim())
  );
}

function foldUnderlineChildren(children: MdastLikeNode[]): MdastLikeNode[] {
  const out: MdastLikeNode[] = [];
  const openStack: number[] = [];

  for (const child of children) {
    if (child.type === 'html' && child.value === '<u>') {
      openStack.push(out.length);
      out.push(child);
      continue;
    }

    if (child.type === 'html' && child.value === '</u>' && openStack.length > 0) {
      const openPos = openStack.pop()!;
      const inner = out.slice(openPos + 1);
      if (inner.length > 0) {
        out.length = openPos;
        out.push({
          type: 'mivarkUnderline',
          children: inner,
          data: { hName: 'u', hProperties: {} },
        });
        continue;
      }
    }

    transformUnderlineNode(child);
    out.push(child);
  }

  return out;
}

function transformUnderlineNode(node: MdastLikeNode): void {
  if (!Array.isArray(node.children)) return;
  if (PHRASING_CONTAINERS.has(node.type)) {
    node.children = foldUnderlineChildren(node.children);
    return;
  }
  for (const child of node.children) {
    transformUnderlineNode(child);
  }
}

/**
 * Pair bare `<u>...</u>` inline HTML tags in phrasing containers into
 * `mivarkUnderline` nodes while keeping malformed tags, attributes, and
 * arbitrary raw HTML inert.
 */
export function remarkUnderline() {
  return (tree: unknown): void => {
    transformUnderlineNode(tree as MdastLikeNode);
  };
}

function makeEmptyParagraphNode(): MdastLikeNode {
  return {
    type: 'paragraph',
    data: { hProperties: { className: ['mivark-empty-paragraph'] } },
    children: [{ type: 'break' }],
  };
}

function transformEmptyLineNode(node: MdastLikeNode): void {
  if (!Array.isArray(node.children)) return;

  if (BLOCK_CONTAINERS.has(node.type)) {
    node.children = node.children.map((child) => {
      if (isBrHtml(child)) return makeEmptyParagraphNode();
      transformEmptyLineNode(child);
      return child;
    });
    return;
  }

  if (node.type === 'paragraph' && node.children.length === 1 && isBrHtml(node.children[0]!)) {
    const existingData = node.data ?? {};
    const existingProps =
      existingData.hProperties && typeof existingData.hProperties === 'object'
        ? (existingData.hProperties as Record<string, unknown>)
        : {};
    node.data = {
      ...existingData,
      hProperties: { ...existingProps, className: ['mivark-empty-paragraph'] },
    };
    node.children = [{ type: 'break' }];
    return;
  }

  for (const child of node.children) {
    transformEmptyLineNode(child);
  }
}

export function remarkEmptyLinePlaceholder() {
  return (tree: unknown): void => {
    transformEmptyLineNode(tree as MdastLikeNode);
    transformTableBreaks(tree, 'break');
  };
}

function visitTableBreaks(tree: MdastLikeNode, type: 'break' | 'mivarkTableBreak', inCell = false) {
  const cell = inCell || tree.type === 'tableCell';
  if (!tree.children) return;
  if (
    tree.type === 'tableCell' &&
    tree.children.length === 1 &&
    isBrHtml(tree.children[0]!) &&
    tree.children[0]!.value?.toLowerCase() !== '<br>'
  ) {
    tree.children = [];
    return;
  }
  tree.children = tree.children.map((child) => {
    if (cell && isBrHtml(child)) return { type };
    visitTableBreaks(child, type, cell);
    return child;
  });
}

export function transformTableBreaks(tree: unknown, type: 'break' | 'mivarkTableBreak') {
  visitTableBreaks(tree as MdastLikeNode, type);
}

export const readerRemarkPlugins: PluggableList = [
  remarkGfm,
  remarkUnderline,
  remarkEmptyLinePlaceholder,
];
