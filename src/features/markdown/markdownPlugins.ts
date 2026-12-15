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
const EXTERNAL_LINK_SCHEME = /^(https?:|mailto:)/i;
const NON_URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_BACKSLASH_DRIVE_OR_UNC = /^(?:[a-z]:\\|\\\\)/i;
const WINDOWS_RELATIVE_BACKSLASH = /^\.\.?\\/;
const NON_ASCII_PUNCTUATION_AFTER_BACKSLASH = /\\[^!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\s]/;

export interface MdastLikeNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastLikeNode[];
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export function isWindowsBackslashPath(destination: string): boolean {
  const trimmed = destination.trim();
  if (!trimmed || !trimmed.includes('\\')) return false;
  if (EXTERNAL_LINK_SCHEME.test(trimmed) || trimmed.startsWith('#')) return false;
  if (WINDOWS_BACKSLASH_DRIVE_OR_UNC.test(trimmed) || WINDOWS_RELATIVE_BACKSLASH.test(trimmed)) {
    return true;
  }
  if (NON_URL_SCHEME.test(trimmed)) return false;
  // Treat backslashes as Windows directory separators only when followed by a
  // non-punctuation path character, leaving CommonMark punctuation escapes intact.
  return NON_ASCII_PUNCTUATION_AFTER_BACKSLASH.test(trimmed);
}

export function normalizeWindowsBackslashPath(destination: string): string {
  const trimmed = destination.trim();
  const hash = trimmed.indexOf('#');
  const pathPart = hash < 0 ? trimmed : trimmed.slice(0, hash);
  const fragment = hash < 0 ? '' : trimmed.slice(hash);
  const unescapedSyntax = pathPart.replace(/\\([()])/g, '$1');
  if (/^\\\\\?\\UNC\\/i.test(unescapedSyntax)) {
    return 'file://' + unescapedSyntax.slice(8).replace(/\\+/g, '/') + fragment;
  }
  if (/^\\\\\?\\[a-z]:\\/i.test(unescapedSyntax)) {
    return unescapedSyntax.slice(4).replace(/\\+/g, '/') + fragment;
  }
  if (unescapedSyntax.startsWith('\\\\')) {
    return 'file://' + unescapedSyntax.slice(2).replace(/\\+/g, '/') + fragment;
  }
  return unescapedSyntax.replace(/\\+/g, '/') + fragment;
}

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function extractDestinationToken(rawInner: string): string | null {
  const trimmed = rawInner.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<')) {
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === '>' && !isEscapedAt(trimmed, i)) {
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
    if (ch === '(' && !isEscapedAt(trimmed, i)) depth++;
    else if (ch === ')' && !isEscapedAt(trimmed, i)) {
      if (depth === 0) return trimmed.slice(0, i);
      depth--;
    }
  }
  return trimmed;
}

function extractRawDestination(source: string, node: MdastLikeNode): string | null {
  const pos = node.position as
    { start?: { offset?: number }; end?: { offset?: number } } | undefined;
  const start = pos?.start?.offset;
  const end = pos?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start) return null;
  const raw = source.slice(start, end);

  if (node.type === 'definition') {
    let i = 0;
    if (raw[i] !== '[') return null;
    i++;
    while (i < raw.length && (raw[i] !== ']' || isEscapedAt(raw, i))) i++;
    if (raw[i] !== ']' || raw[i + 1] !== ':') return null;
    return extractDestinationToken(raw.slice(i + 2));
  }

  if (node.type !== 'link' && node.type !== 'image') return null;
  if (!raw.endsWith(')')) return null;
  let i = node.type === 'image' ? 1 : 0;
  if (raw[i] !== '[') return null;
  let bracketDepth = 0;
  for (; i < raw.length; i++) {
    if (raw[i] !== '[' && raw[i] !== ']') continue;
    if (isEscapedAt(raw, i)) continue;
    if (raw[i] === '[') bracketDepth++;
    else if (raw[i] === ']') {
      bracketDepth--;
      if (bracketDepth === 0) break;
    }
  }
  if (bracketDepth !== 0 || raw[i + 1] !== '(') return null;
  return extractDestinationToken(raw.slice(i + 2, raw.length - 1));
}

export function recoverWindowsBackslashUrls(source: string, tree: MdastLikeNode): void {
  if (!source || !source.includes('\\')) return;
  const visit = (node: MdastLikeNode) => {
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
      const rawDest = extractRawDestination(source, node);
      if (rawDest && isWindowsBackslashPath(rawDest)) {
        node.url = normalizeWindowsBackslashPath(rawDest);
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
}

export function remarkWindowsBackslashLinks() {
  return (tree: unknown, file?: { value?: unknown } | string): void => {
    const source =
      typeof file === 'string' ? file : typeof file?.value === 'string' ? file.value : '';
    recoverWindowsBackslashUrls(source, tree as MdastLikeNode);
  };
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
  remarkWindowsBackslashLinks,
  remarkUnderline,
  remarkEmptyLinePlaceholder,
];
