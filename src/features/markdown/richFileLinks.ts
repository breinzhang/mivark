import { parserCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { imageSchema } from '@milkdown/kit/preset/commonmark';
import type { Fragment, Mark, Node as ProseNode, Schema } from '@milkdown/kit/prose/model';
import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Selection,
  type Transaction,
} from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { absolutePath, pathName } from '../../shared/fileActions';
import { invoke } from '../../shared/ipc';
import { parseToAst } from './guard';
import {
  externalLink,
  fileLinkReference,
  isWindowsBackslashPath,
  isWindowsPath,
  normalizeWindowsBackslashPath,
  showLinkError,
} from './fileLinks';

export interface MarkdownCandidate {
  isImage: boolean;
  start: number;
  raw: string;
  label: string;
  inner: string;
}

export interface MarkdownReferenceSpan extends MarkdownCandidate {
  end: number;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function findMatchingOpen(text: string, closeIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = closeIndex; i >= 0; i--) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch !== open && ch !== close) continue;
    if (isEscaped(text, i)) continue;
    if (ch === close) {
      depth++;
    } else if (ch === open) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingDestinationParen(text: string, openParen: number): number {
  let i = openParen + 1;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;

  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  let afterWhitespace = false;

  if (text[i] === '<') {
    i++;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '\n' || ch === '\r') return -1;
      if (ch === '<' && !isEscaped(text, i)) return -1;
      if (ch === '>' && !isEscaped(text, i)) {
        i++;
        break;
      }
      i++;
    }
    if (i > text.length || text[i - 1] !== '>') return -1;
    afterWhitespace = false;
  }

  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (quote !== null) {
      if (ch === quote && !isEscaped(text, i)) {
        // CommonMark only allows optional whitespace between a closing title quote and `)`.
        let k = i + 1;
        while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
        return k < text.length && text[k] === ')' ? k : -1;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      afterWhitespace = true;
      continue;
    }
    if (afterWhitespace && parenDepth === 0 && (ch === '"' || ch === "'") && !isEscaped(text, i)) {
      quote = ch;
      afterWhitespace = false;
      continue;
    }
    afterWhitespace = false;
    if (ch === '(' && !isEscaped(text, i)) {
      parenDepth++;
    } else if (ch === ')' && !isEscaped(text, i)) {
      if (parenDepth === 0) return i;
      parenDepth--;
    }
  }
  return -1;
}

function findOpenParenForTrailingClose(text: string, closeParen: number): number {
  let i = closeParen - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i--;

  // Skip a trailing quoted title ("..." or '...') so parentheses inside it do
  // not confuse backward paren matching.
  const titleEnd = i;
  if (i >= 0 && (text[i] === '"' || text[i] === "'") && !isEscaped(text, i)) {
    const quote = text[i]!;
    let j = i - 1;
    while (j >= 0) {
      if (text[j] === '\n' || text[j] === '\r') break;
      if (
        text[j] === quote &&
        !isEscaped(text, j) &&
        j > 0 &&
        (text[j - 1] === ' ' || text[j - 1] === '\t')
      ) {
        i = j - 1;
        break;
      }
      j--;
    }
    if (i === titleEnd) i = closeParen - 1;
  }

  let depth = 0;
  let noOpenAngleBefore = false;
  for (; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (ch !== '>' && ch !== '(' && ch !== ')') continue;
    if (isEscaped(text, i)) continue;
    if (ch === '>' && depth === 0) {
      if (noOpenAngleBefore) continue;
      // Skip an angle-bracketed destination <...> so unbalanced parens inside it stay inert.
      let j = i - 1;
      let hitAngleBoundary = false;
      while (j >= 0 && text[j] !== '\n' && text[j] !== '\r') {
        if (text[j] === '<' && !isEscaped(text, j)) {
          i = j;
          hitAngleBoundary = true;
          break;
        }
        if (text[j] === '>' && !isEscaped(text, j)) {
          hitAngleBoundary = true;
          break;
        }
        j--;
      }
      if (!hitAngleBoundary) noOpenAngleBefore = true;
      continue;
    }
    if (ch === ')') {
      depth++;
    } else if (ch === '(') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

export function extractTrailingMarkdownReference(text: string): MarkdownCandidate | null {
  if (!text.endsWith(')')) return null;
  const closeParen = text.length - 1;
  const openParen = findOpenParenForTrailingClose(text, closeParen);
  if (openParen < 2 || text[openParen - 1] !== ']' || isEscaped(text, openParen - 1)) return null;
  if (findClosingDestinationParen(text, openParen) !== closeParen) return null;
  const openBracket = findMatchingOpen(text, openParen - 1, '[', ']');
  if (openBracket < 0) return null;
  const isImage =
    openBracket > 0 && text[openBracket - 1] === '!' && !isEscaped(text, openBracket - 1);
  const start = isImage ? openBracket - 1 : openBracket;
  return {
    isImage,
    start,
    raw: text.slice(start),
    label: text.slice(openBracket + 1, openParen - 1),
    inner: text.slice(openParen + 1, closeParen),
  };
}

export function extractWholeMarkdownReference(text: string): MarkdownCandidate | null {
  if (!text.endsWith(')')) return null;
  const isImage = text.startsWith('![');
  const openBracket = isImage ? 1 : 0;
  if (text[openBracket] !== '[') return null;

  let bracketDepth = 0;
  let closeBracket = -1;
  for (let i = openBracket; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '\r') return null;
    if (ch !== '[' && ch !== ']') continue;
    if (isEscaped(text, i)) continue;
    if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
    }
  }
  const openParen = closeBracket + 1;
  const closeParen = text.length - 1;
  if (closeBracket < 0 || text[openParen] !== '(') return null;
  if (findClosingDestinationParen(text, openParen) !== closeParen) return null;
  return {
    isImage,
    start: 0,
    raw: text,
    label: text.slice(openBracket + 1, closeBracket),
    inner: text.slice(openParen + 1, closeParen),
  };
}

export function findMarkdownReferences(text: string): MarkdownReferenceSpan[] {
  if (!text.includes('](') || !text.includes(')')) return [];
  const n = text.length;
  const isEscapedArr = new Uint8Array(n);
  const matchingOpenBracket = new Int32Array(n).fill(-1);
  const enclosingOpenParen = new Int32Array(n).fill(-1);
  const prevDoubleQuote = new Int32Array(n).fill(-1);
  const prevSingleQuote = new Int32Array(n).fill(-1);
  const prevOpenAngle = new Int32Array(n).fill(-1);
  const prevCloseAngle = new Int32Array(n).fill(-1);

  const bracketStack: number[] = [];
  const parenStack: number[] = [];
  const openParenHasTitleQuote = new Set<number>();
  let slashes = 0;
  let lastDoubleQuote = -1;
  let lastSingleQuote = -1;
  let lastOpenAngle = -1;
  let lastCloseAngle = -1;
  let hasAnyCloseAngle = false;

  for (let i = 0; i < n; i++) {
    const ch = text[i]!;
    const esc = (slashes & 1) === 1;
    isEscapedArr[i] = esc ? 1 : 0;
    slashes = ch === '\\' ? slashes + 1 : 0;

    if (ch === '\n' || ch === '\r') {
      bracketStack.length = 0;
      parenStack.length = 0;
      lastDoubleQuote = -1;
      lastSingleQuote = -1;
      lastOpenAngle = -1;
      lastCloseAngle = -1;
      continue;
    }

    prevDoubleQuote[i] = lastDoubleQuote;
    prevSingleQuote[i] = lastSingleQuote;
    prevOpenAngle[i] = lastOpenAngle;
    prevCloseAngle[i] = lastCloseAngle;

    if (!esc) {
      if (ch === '[') {
        bracketStack.push(i);
      } else if (ch === ']' && bracketStack.length > 0) {
        matchingOpenBracket[i] = bracketStack.pop()!;
      } else if (ch === '(') {
        parenStack.push(i);
      } else if (ch === ')' && parenStack.length > 0) {
        parenStack.pop();
      } else if (ch === '"') {
        if (parenStack.length > 0 && i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
          openParenHasTitleQuote.add(parenStack[parenStack.length - 1]!);
        }
        lastDoubleQuote = i;
      } else if (ch === "'") {
        if (parenStack.length > 0 && i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
          openParenHasTitleQuote.add(parenStack[parenStack.length - 1]!);
        }
        lastSingleQuote = i;
      } else if (ch === '<') {
        lastOpenAngle = i;
      } else if (ch === '>') {
        lastCloseAngle = i;
        hasAnyCloseAngle = true;
      }
    }

    enclosingOpenParen[i] = parenStack.length > 0 ? parenStack[parenStack.length - 1]! : -1;
  }

  const results: MarkdownReferenceSpan[] = [];
  const closingByOpen = new Map<number, number>();

  for (let closeParen = 0; closeParen < n; closeParen++) {
    if (text[closeParen] !== ')' || isEscapedArr[closeParen]) continue;
    let cursor = closeParen - 1;
    while (cursor >= 0 && (text[cursor] === ' ' || text[cursor] === '\t')) cursor--;
    if (cursor < 0) continue;

    if (!isEscapedArr[cursor] && (text[cursor] === '"' || text[cursor] === "'")) {
      const openQuote = text[cursor] === '"' ? prevDoubleQuote[cursor]! : prevSingleQuote[cursor]!;
      if (openQuote > 0 && (text[openQuote - 1] === ' ' || text[openQuote - 1] === '\t')) {
        cursor = openQuote - 1;
        while (cursor >= 0 && (text[cursor] === ' ' || text[cursor] === '\t')) cursor--;
      }
    }
    if (cursor < 0) continue;

    if (!isEscapedArr[cursor] && text[cursor] === '>') {
      const openAngle = prevOpenAngle[cursor]!;
      if (openAngle > 0 && prevCloseAngle[cursor]! < openAngle) {
        cursor = openAngle - 1;
        while (cursor >= 0 && (text[cursor] === ' ' || text[cursor] === '\t')) cursor--;
      }
    }
    if (cursor < 0) continue;

    const openParen = enclosingOpenParen[cursor]!;
    if (openParen < 2 || text[openParen - 1] !== ']' || isEscapedArr[openParen - 1]) continue;
    const openBracket = matchingOpenBracket[openParen - 1]!;
    if (openBracket < 0) continue;

    let firstNonWs = openParen + 1;
    while (firstNonWs < closeParen && (text[firstNonWs] === ' ' || text[firstNonWs] === '\t')) {
      firstNonWs++;
    }
    const startsWithAngle = text[firstNonWs] === '<' && !isEscapedArr[firstNonWs];
    if (startsWithAngle && !hasAnyCloseAngle) continue;

    // Fast path: without an angle destination or a depth-0 quoted title on this
    // openParen, enclosingOpenParen already proved paren balance.
    if (startsWithAngle || openParenHasTitleQuote.has(openParen)) {
      let verifiedClose = closingByOpen.get(openParen);
      if (verifiedClose === undefined) {
        verifiedClose = findClosingDestinationParen(text, openParen);
        closingByOpen.set(openParen, verifiedClose);
      }
      if (verifiedClose !== closeParen) continue;
    }

    const isImage =
      openBracket > 0 && text[openBracket - 1] === '!' && !isEscapedArr[openBracket - 1];
    const start = isImage ? openBracket - 1 : openBracket;
    const end = closeParen + 1;

    let firstEnclosed = results.length;
    while (firstEnclosed > 0 && results[firstEnclosed - 1]!.start >= start) {
      firstEnclosed--;
    }
    if (firstEnclosed < results.length) {
      // Only a link may enclose inner image(s) inside its [label]; never swallow
      // an inner link or any reference sitting inside the (...) destination.
      let canEnclose = !isImage;
      for (let k = firstEnclosed; k < results.length && canEnclose; k++) {
        const inner = results[k]!;
        if (!inner.isImage || inner.start < openBracket + 1 || inner.end > openParen - 1) {
          canEnclose = false;
        }
      }
      if (!canEnclose) continue;
      results.length = firstEnclosed;
    }
    if (results.length > 0 && results[results.length - 1]!.end > start) continue;

    results.push({
      isImage,
      start,
      end,
      raw: text.slice(start, end),
      label: text.slice(openBracket + 1, openParen - 1),
      inner: text.slice(openParen + 1, closeParen),
    });
  }

  return results;
}

function unescapeTitle(raw: string): string {
  return raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
}

function splitDestinationAndTitle(inner: string): { destination: string; title: string | null } {
  const trimmed = inner.trim();
  if (!trimmed) return { destination: '', title: null };
  const angleMatch =
    /^<([^>\r\n]+)>(?:\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\)))?$/.exec(
      trimmed,
    );
  if (angleMatch) {
    const rawTitle = angleMatch[2] ?? angleMatch[3] ?? angleMatch[4];
    return {
      destination: angleMatch[1]!.trim(),
      title: rawTitle !== undefined ? unescapeTitle(rawTitle) : null,
    };
  }
  const titleMatch =
    /^(.*?)\s+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\))$/.exec(trimmed);
  if (titleMatch && titleMatch[1]!.trim()) {
    const rawTitle = titleMatch[2] ?? titleMatch[3] ?? titleMatch[4] ?? '';
    return {
      destination: titleMatch[1]!.trim(),
      title: unescapeTitle(rawTitle),
    };
  }
  return { destination: trimmed, title: null };
}

function encodeMarkdownUrlChars(value: string): string {
  const unbalanced = new Set<number>();
  const openStack: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '(') {
      openStack.push(i);
    } else if (value[i] === ')') {
      if (openStack.length > 0) openStack.pop();
      else unbalanced.add(i);
    }
  }
  for (const idx of openStack) unbalanced.add(idx);

  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (/[\s<>"]/.test(ch) || unbalanced.has(i)) {
      out += '%' + ch.charCodeAt(0).toString(16).toUpperCase();
    } else {
      out += ch;
    }
  }
  return out;
}

export function normalizeTargetReference(destination: string): string {
  const trimmed = destination.trim();
  if (!trimmed) return '';
  if (externalLink.test(trimmed)) return trimmed.replace(/\s+/g, '%20');
  if (isWindowsBackslashPath(trimmed)) {
    return encodeMarkdownUrlChars(normalizeWindowsBackslashPath(trimmed));
  }
  return encodeMarkdownUrlChars(trimmed);
}

function createImageBlockNode(ctx: Ctx, src: string, alt: string, title: string | null): ProseNode {
  const ratio = Number(alt);
  const numeric = alt.trim().length > 0 && ratio > 0 && Number.isFinite(ratio);
  return imageBlockSchema.type(ctx).create({
    src,
    caption: title ?? '',
    ratio: numeric ? ratio : 1,
    alt: numeric ? null : alt,
  });
}

function canReplaceWholeParagraphWithImageBlock(
  ctx: Ctx,
  doc: ProseNode,
  replaceFrom: number,
  replaceTo: number,
): { pos: number; size: number } | null {
  const $from = doc.resolve(replaceFrom);
  const $to = doc.resolve(replaceTo);
  if ($from.depth < 1 || !$from.sameParent($to)) return null;
  if ($from.parent.type.name !== 'paragraph') return null;
  if (replaceFrom !== $from.start() || $to.parentOffset !== $to.parent.content.size) return null;
  const parent = $from.node($from.depth - 1);
  const index = $from.index($from.depth - 1);
  if (!parent.canReplaceWith(index, index + 1, imageBlockSchema.type(ctx))) return null;
  return { pos: $from.before($from.depth), size: $from.parent.nodeSize };
}

interface ApplyReferenceResult {
  applied: boolean;
  replacedWholeBlock: boolean;
}

function applyImageToTransaction(
  ctx: Ctx,
  schema: Schema,
  tr: Transaction,
  replaceFrom: number,
  replaceTo: number,
  src: string,
  alt: string,
  title: string | null,
  placeCaretAfterBlock: boolean,
): ApplyReferenceResult {
  const wholeParagraph = canReplaceWholeParagraphWithImageBlock(
    ctx,
    tr.doc,
    replaceFrom,
    replaceTo,
  );
  if (wholeParagraph) {
    const blockNode = createImageBlockNode(ctx, src, alt, title);
    tr.replaceWith(wholeParagraph.pos, wholeParagraph.pos + wholeParagraph.size, blockNode);
    const afterPos = wholeParagraph.pos + blockNode.nodeSize;
    const $after = tr.doc.resolve(Math.min(afterPos, tr.doc.content.size));
    if (placeCaretAfterBlock) {
      if (!$after.nodeAfter && schema.nodes.paragraph) {
        tr.insert(afterPos, schema.nodes.paragraph.create());
        tr.setSelection(TextSelection.create(tr.doc, afterPos + 1));
      } else {
        tr.setSelection(TextSelection.near($after, 1));
      }
    }
    return { applied: true, replacedWholeBlock: true };
  }
  const inlineNode = imageSchema.type(ctx).create({ src, alt, title: title ?? '' });
  tr.replaceWith(replaceFrom, replaceTo, inlineNode);
  return { applied: true, replacedWholeBlock: false };
}

function rewriteFragmentLinkHref(
  schema: Schema,
  fragment: Fragment,
  href: string,
  title: string | null,
): ProseNode[] {
  const linkType = schema.marks.link!;
  const nodes: ProseNode[] = [];
  fragment.forEach((child) => {
    const marks = child.marks.map((mark) =>
      mark.type === linkType ? linkType.create({ ...mark.attrs, href, title }) : mark,
    );
    nodes.push(child.mark(marks));
  });
  return nodes;
}

function applyLinkMarkToFragment(
  schema: Schema,
  fragment: Fragment,
  href: string,
  title: string | null,
): ProseNode[] | null {
  const linkType = schema.marks.link;
  if (!linkType || fragment.size === 0) return null;
  const mark = linkType.create({ href, title });
  const nodes: ProseNode[] = [];
  let valid = true;
  fragment.forEach((child) => {
    if (!child.isInline) {
      valid = false;
      return;
    }
    nodes.push(child.mark(mark.addToSet(child.marks)));
  });
  return valid && nodes.length > 0 ? nodes : null;
}

const isCodeMark = (mark: Mark) => Boolean(mark.type.spec.code);

function rangeHasMark(
  doc: ProseNode,
  from: number,
  to: number,
  predicate: (mark: Mark) => boolean,
): boolean {
  if (from >= to) return false;
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.isInline && node.marks.some(predicate)) {
      found = true;
      return false;
    }
  });
  return found;
}

function hasNestedReferenceViolation(candidate: MarkdownCandidate): boolean {
  if (findMarkdownReferences(candidate.inner).length > 0) return true;
  return findMarkdownReferences(candidate.label).some((span) => !span.isImage);
}

function canConvertDocumentRange(
  doc: ProseNode,
  schema: Schema,
  replaceFrom: number,
  replaceTo: number,
  candidate: MarkdownCandidate,
): boolean {
  if (replaceFrom < 0 || replaceTo > doc.content.size || replaceFrom >= replaceTo) return false;
  const $from = doc.resolve(replaceFrom);
  const $to = doc.resolve(replaceTo);
  if (!$from.sameParent($to) || $from.parent.type.spec.code) return false;

  const linkType = schema.marks.link;
  if (linkType && rangeHasMark(doc, replaceFrom, replaceTo, (mark) => mark.type === linkType)) {
    return false;
  }

  if (candidate.isImage) {
    return !rangeHasMark(doc, replaceFrom, replaceTo, isCodeMark);
  }

  if (!linkType || !$from.parent.type.allowsMarkType(linkType)) return false;
  const labelFrom = replaceFrom + 1;
  const labelTo = labelFrom + candidate.label.length;
  if (labelTo > replaceTo) return false;
  if (rangeHasMark(doc, replaceFrom, labelFrom, isCodeMark)) return false;
  if (rangeHasMark(doc, labelTo, replaceTo, isCodeMark)) return false;
  return true;
}

function applyReferenceToTransaction(
  ctx: Ctx,
  schema: Schema,
  tr: Transaction,
  replaceFrom: number,
  replaceTo: number,
  candidate: MarkdownCandidate,
  options: {
    fromDocument: boolean;
    allowEmptyImage: boolean;
    placeCaretAfterBlock: boolean;
  },
): ApplyReferenceResult {
  const notApplied: ApplyReferenceResult = {
    applied: false,
    replacedWholeBlock: false,
  };
  const astBlock = parseToAst(candidate.raw).children.at(-1);
  const astNode =
    astBlock?.type === 'paragraph' && astBlock.children.length === 1
      ? (astBlock.children[0] ?? null)
      : null;
  const exactAstMatch =
    astNode !== null &&
    astNode.position?.start.offset === 0 &&
    astNode.position?.end.offset === candidate.raw.length;

  const hasEmbeddedNode = candidate.label.includes('\ufffc');

  if (candidate.isImage) {
    if (hasEmbeddedNode) return notApplied;
    if (exactAstMatch && astNode && astNode.type === 'image') {
      const src = astNode.url ?? '';
      if (!options.allowEmptyImage && !src.trim()) return notApplied;
      return applyImageToTransaction(
        ctx,
        schema,
        tr,
        replaceFrom,
        replaceTo,
        src,
        astNode.alt ?? '',
        astNode.title ?? null,
        options.placeCaretAfterBlock,
      );
    }
    if (findMarkdownReferences(candidate.inner).length > 0) return notApplied;
    const { destination, title } = splitDestinationAndTitle(candidate.inner);
    if (!options.allowEmptyImage && !destination) return notApplied;
    const src = destination ? normalizeTargetReference(destination) : '';
    return applyImageToTransaction(
      ctx,
      schema,
      tr,
      replaceFrom,
      replaceTo,
      src,
      candidate.label,
      title,
      options.placeCaretAfterBlock,
    );
  }

  const linkType = schema.marks.link;
  if (!linkType || !tr.doc.resolve(replaceFrom).parent.type.allowsMarkType(linkType)) {
    return notApplied;
  }

  const labelFrom = replaceFrom + 1;
  const labelTo = labelFrom + candidate.label.length;
  const hasRichDocumentLabel =
    options.fromDocument &&
    labelFrom < labelTo &&
    labelTo <= replaceTo &&
    (hasEmbeddedNode || rangeHasMark(tr.doc, labelFrom, labelTo, (mark) => mark.type !== linkType));

  if (hasEmbeddedNode && !options.fromDocument) return notApplied;

  if (hasRichDocumentLabel) {
    let href: string;
    let title: string | null;
    if (exactAstMatch && astNode && astNode.type === 'link') {
      href = astNode.url ?? '';
      title = astNode.title ?? null;
    } else {
      if (hasNestedReferenceViolation(candidate)) return notApplied;
      const parsedFallback = splitDestinationAndTitle(candidate.inner);
      href = parsedFallback.destination ? normalizeTargetReference(parsedFallback.destination) : '';
      title = parsedFallback.title;
    }
    if (!href.trim()) return notApplied;
    if (
      labelTo > replaceTo ||
      tr.doc.textBetween(labelFrom, labelTo, undefined, '\ufffc') !== candidate.label
    ) {
      return notApplied;
    }
    const marked = applyLinkMarkToFragment(
      schema,
      tr.doc.slice(labelFrom, labelTo).content,
      href,
      title,
    );
    if (!marked) return notApplied;
    tr.replaceWith(replaceFrom, replaceTo, marked).removeStoredMark(linkType);
    return { applied: true, replacedWholeBlock: false };
  }

  if (exactAstMatch && astNode && astNode.type === 'link') {
    const rawUrl = astNode.url ?? '';
    if (!rawUrl.trim()) return notApplied;
    const title = astNode.title ?? null;
    const parsed = ctx.get(parserCtx)(candidate.raw);
    const content = parsed?.firstChild?.content;
    if (content && content.size > 0) {
      const nodes = rewriteFragmentLinkHref(schema, content, rawUrl, title);
      tr.replaceWith(replaceFrom, replaceTo, nodes).removeStoredMark(linkType);
      return { applied: true, replacedWholeBlock: false };
    }
    const display = candidate.label || pathName(rawUrl) || rawUrl;
    const textNode = schema.text(display, [linkType.create({ href: rawUrl, title })]);
    tr.replaceWith(replaceFrom, replaceTo, textNode).removeStoredMark(linkType);
    return { applied: true, replacedWholeBlock: false };
  }

  if (hasNestedReferenceViolation(candidate)) return notApplied;
  const { destination, title } = splitDestinationAndTitle(candidate.inner);
  if (!destination) return notApplied;
  const href = normalizeTargetReference(destination);
  const display = candidate.label || pathName(destination.replaceAll('\\', '/')) || destination;
  const mark = linkType.create({ href, title });
  const textNode = schema.text(display, [mark]);
  tr.replaceWith(replaceFrom, replaceTo, textNode).removeStoredMark(linkType);
  return { applied: true, replacedWholeBlock: false };
}

function buildReferenceTransaction(
  ctx: Ctx,
  state: EditorState,
  replaceFrom: number,
  replaceTo: number,
  candidate: MarkdownCandidate,
  fromDocument = false,
  allowEmptyImage = true,
): Transaction | null {
  const tr = state.tr;
  const result = applyReferenceToTransaction(
    ctx,
    state.schema,
    tr,
    replaceFrom,
    replaceTo,
    candidate,
    {
      fromDocument,
      allowEmptyImage,
      placeCaretAfterBlock: true,
    },
  );
  if (!result.applied) return null;
  return tr.scrollIntoView();
}

interface TextRange {
  from: number;
  to: number;
}

interface LinkAutoRenderState {
  pending: TextRange[];
  dirty: TextRange[];
}

type LinkAutoRenderMeta = LinkAutoRenderState | 'skip';

const MARKDOWN_LINK_AUTO_RENDER_KEY = new PluginKey<LinkAutoRenderState>(
  'MIVARK_MARKDOWN_LINK_AUTO_RENDER',
);

function sameRanges(a: readonly TextRange[], b: readonly TextRange[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.from !== b[i]!.from || a[i]!.to !== b[i]!.to) return false;
  }
  return true;
}

function isSelectionInsideSpan(selection: Selection, from: number, to: number): boolean {
  return selection.to > from && selection.from < to;
}

function rangeIntersectsSpan(range: TextRange, from: number, to: number): boolean {
  if (range.from === range.to) return range.from > from && range.from < to;
  return range.from < to && range.to > from;
}

function isRenderableCandidate(candidate: MarkdownCandidate, allowEmptyImage: boolean): boolean {
  if (candidate.isImage) {
    if (candidate.label.includes('\ufffc')) return false;
    if (allowEmptyImage) return true;
    return splitDestinationAndTitle(candidate.inner).destination.length > 0;
  }
  return splitDestinationAndTitle(candidate.inner).destination.length > 0;
}

function collectDirtyRanges(tr: Transaction): TextRange[] {
  const ranges: TextRange[] = [];
  for (let i = 0; i < tr.steps.length; i++) {
    const rest = tr.mapping.slice(i + 1);
    tr.steps[i]!.getMap().forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const from = rest.map(newStart, -1);
      const to = rest.map(newEnd, 1);
      ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
    });
  }
  return ranges;
}

function findEnclosingPendingCandidate(
  state: EditorState,
  pending: readonly TextRange[],
  pos: number,
): { from: number; to: number; candidate: MarkdownReferenceSpan } | null {
  for (const range of pending) {
    if (pos !== range.to - 1) continue;
    if (range.from < 0 || range.to > state.doc.content.size) continue;
    const $from = state.doc.resolve(range.from);
    const $to = state.doc.resolve(range.to);
    if (!$from.sameParent($to) || $from.parent.type.spec.code) continue;
    const blockStart = $from.start();
    const blockText = $from.parent.textBetween(0, $from.parent.content.size, undefined, '\ufffc');
    const relFrom = range.from - blockStart;
    const relTo = range.to - blockStart;
    for (const span of findMarkdownReferences(blockText)) {
      if (
        span.start === relFrom &&
        span.end === relTo &&
        isRenderableCandidate(span, false) &&
        canConvertDocumentRange(state.doc, state.schema, range.from, range.to, span)
      ) {
        return { from: range.from, to: range.to, candidate: span };
      }
    }
  }
  return null;
}

function flushMarkdownReferences(ctx: Ctx, view: EditorView, forceAllPending: boolean): void {
  if (view.isDestroyed || view.composing) return;
  const pluginState = MARKDOWN_LINK_AUTO_RENDER_KEY.getState(view.state);
  if (!pluginState || (pluginState.dirty.length === 0 && pluginState.pending.length === 0)) {
    return;
  }

  const { state } = view;
  const { doc, schema, selection } = state;
  const blockPositions = new Set<number>();

  const recordBlockAt = (pos: number) => {
    if (pos < 0 || pos > doc.content.size) return;
    const $pos = doc.resolve(pos);
    if ($pos.parent.isTextblock && !$pos.parent.type.spec.code) {
      blockPositions.add($pos.start());
    }
  };

  for (const range of pluginState.pending) recordBlockAt(range.from);
  for (const range of pluginState.dirty) {
    recordBlockAt(range.from);
    recordBlockAt(range.to);
  }

  interface MatchEntry {
    from: number;
    to: number;
    candidate: MarkdownReferenceSpan;
  }

  const ready: MatchEntry[] = [];
  const stillPending: TextRange[] = [];

  for (const blockStart of blockPositions) {
    const $start = doc.resolve(blockStart);
    const parent = $start.parent;
    const blockEnd = blockStart + parent.content.size;
    const blockText = parent.textBetween(0, parent.content.size, undefined, '\ufffc');
    const spans = findMarkdownReferences(blockText);
    if (spans.length === 0) continue;

    for (const span of spans) {
      const from = blockStart + span.start;
      const to = blockStart + span.end;
      if (to > blockEnd) continue;

      const wasTracked =
        pluginState.pending.some((p) => p.from === from && p.to === to) ||
        pluginState.dirty.some((d) => rangeIntersectsSpan(d, from, to));
      if (!wasTracked) continue;
      if (!isRenderableCandidate(span, false)) continue;
      if (!canConvertDocumentRange(doc, schema, from, to, span)) continue;

      if (!forceAllPending && isSelectionInsideSpan(selection, from, to)) {
        stillPending.push({ from, to });
      } else {
        ready.push({ from, to, candidate: span });
      }
    }
  }

  if (ready.length === 0) {
    if (pluginState.dirty.length > 0 || !sameRanges(stillPending, pluginState.pending)) {
      const meta: LinkAutoRenderState = { pending: stillPending, dirty: [] };
      view.dispatch(
        state.tr.setMeta('addToHistory', false).setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, meta),
      );
    }
    return;
  }

  ready.sort((a, b) => b.from - a.from);
  const tr = state.tr;
  const selWasEmpty = selection.empty;
  const selPos = selection.from;
  let selectionBeforeSpan: number | null = null;
  let handledWholeBlockSelection = false;
  let appliedCount = 0;

  for (const entry of ready) {
    const $entryStart = tr.doc.resolve(entry.from);
    const wholeBlockRange =
      $entryStart.depth >= 1
        ? { from: $entryStart.before($entryStart.depth), to: $entryStart.after($entryStart.depth) }
        : null;
    const placeCaretAfterBlock =
      wholeBlockRange !== null &&
      selection.from >= wholeBlockRange.from &&
      selection.to <= wholeBlockRange.to;

    const result = applyReferenceToTransaction(
      ctx,
      schema,
      tr,
      entry.from,
      entry.to,
      entry.candidate,
      {
        fromDocument: true,
        allowEmptyImage: false,
        placeCaretAfterBlock,
      },
    );
    if (!result.applied) continue;
    appliedCount++;

    if (result.replacedWholeBlock && placeCaretAfterBlock) {
      handledWholeBlockSelection = true;
    } else if (selWasEmpty && selPos === entry.from) {
      selectionBeforeSpan = entry.from;
    }
  }

  if (appliedCount === 0) {
    if (pluginState.dirty.length > 0 || !sameRanges(stillPending, pluginState.pending)) {
      const meta: LinkAutoRenderState = { pending: stillPending, dirty: [] };
      view.dispatch(
        state.tr.setMeta('addToHistory', false).setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, meta),
      );
    }
    return;
  }

  if (!handledWholeBlockSelection && selectionBeforeSpan !== null) {
    const mapped = tr.mapping.map(selectionBeforeSpan, -1);
    tr.setSelection(TextSelection.create(tr.doc, mapped));
  }

  const mappedPending = stillPending
    .map((p) => ({ from: tr.mapping.map(p.from, 1), to: tr.mapping.map(p.to, -1) }))
    .filter((p) => p.from < p.to && p.to <= tr.doc.content.size);

  if (schema.marks.link) tr.removeStoredMark(schema.marks.link);
  tr.setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, {
    pending: mappedPending,
    dirty: [],
  } satisfies LinkAutoRenderState);
  view.dispatch(tr);
}

export function markdownLinkInput(ctx: Ctx) {
  let compositionTimer: ReturnType<typeof setTimeout> | null = null;

  return new Plugin<LinkAutoRenderState>({
    key: MARKDOWN_LINK_AUTO_RENDER_KEY,
    state: {
      init: () => ({ pending: [], dirty: [] }),
      apply(tr, value) {
        const meta = tr.getMeta(MARKDOWN_LINK_AUTO_RENDER_KEY) as LinkAutoRenderMeta | undefined;
        if (meta && meta !== 'skip') return meta;
        if (tr.getMeta('history$')) return { pending: [], dirty: [] };

        const docSize = tr.doc.content.size;
        const pending = value.pending
          .map((range) => ({
            from: tr.mapping.map(range.from, 1),
            to: tr.mapping.map(range.to, -1),
          }))
          .filter((range) => range.from >= 0 && range.from < range.to && range.to <= docSize);

        const dirty = value.dirty
          .map((range) => ({
            from: tr.mapping.map(range.from, -1),
            to: tr.mapping.map(range.to, 1),
          }))
          .filter((range) => range.from >= 0 && range.from <= range.to && range.to <= docSize);

        if (tr.docChanged && meta !== 'skip') {
          dirty.push(...collectDirtyRanges(tr));
        }

        return { pending, dirty };
      },
    },
    props: {
      handleTextInput(view, from, to, text) {
        if (view.composing) return false;
        const { state } = view;
        const $from = state.doc.resolve(from);
        if (from !== to && !$from.sameParent(state.doc.resolve(to))) return false;
        if ($from.parent.type.spec.code || $from.marks().some(isCodeMark)) return false;

        // Prevent Milkdown's emphasis/strikethrough input rules from corrupting
        // file paths containing `_`, `*`, or `~` while typing inside `(...)`.
        if ((text === '_' || text === '*' || text === '~') && isInsideOpenMarkdownTarget(state)) {
          view.dispatch(state.tr.insertText(text, from, to).scrollIntoView());
          return true;
        }

        if (text !== ')') return false;

        // Overtype closing `)` when cursor sits right before the closing `)` of
        // a completed skeleton-edited reference like `[xxx](./xxx|)`.
        if (from === to) {
          const pluginState = MARKDOWN_LINK_AUTO_RENDER_KEY.getState(state);
          const enclosing = pluginState
            ? findEnclosingPendingCandidate(state, pluginState.pending, from)
            : null;
          if (enclosing) {
            const tr = buildReferenceTransaction(
              ctx,
              state,
              enclosing.from,
              enclosing.to,
              enclosing.candidate,
              true,
              false,
            );
            if (tr) {
              tr.setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, {
                pending: [],
                dirty: [],
              } satisfies LinkAutoRenderState);
              view.dispatch(tr);
              return true;
            }
          }
        }

        const blockStart = from - $from.parentOffset;
        const beforeText =
          $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc') + text;
        const candidate = extractTrailingMarkdownReference(beforeText);
        if (!candidate) return false;

        const replaceFrom = blockStart + candidate.start;
        if (!canConvertDocumentRange(state.doc, state.schema, replaceFrom, from, candidate)) {
          return false;
        }

        const tr = buildReferenceTransaction(ctx, state, replaceFrom, to, candidate, true, true);
        if (!tr) return false;
        tr.setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, {
          pending: [],
          dirty: [],
        } satisfies LinkAutoRenderState);
        view.dispatch(tr);
        return true;
      },
      handleKeyDown(view, event) {
        if (
          event.key !== 'Enter' ||
          event.isComposing ||
          view.composing ||
          event.shiftKey ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey
        ) {
          return false;
        }
        const { state } = view;
        if (!state.selection.empty) return false;
        const pluginState = MARKDOWN_LINK_AUTO_RENDER_KEY.getState(state);
        if (!pluginState || pluginState.pending.length === 0) return false;

        const enclosing = findEnclosingPendingCandidate(
          state,
          pluginState.pending,
          state.selection.from,
        );
        if (!enclosing) return false;

        const tr = state.tr;
        const result = applyReferenceToTransaction(
          ctx,
          state.schema,
          tr,
          enclosing.from,
          enclosing.to,
          enclosing.candidate,
          {
            fromDocument: true,
            allowEmptyImage: false,
            placeCaretAfterBlock: true,
          },
        );
        if (!result.applied) return false;
        if (state.schema.marks.link) tr.removeStoredMark(state.schema.marks.link);
        tr.setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, {
          pending: [],
          dirty: [],
        } satisfies LinkAutoRenderState);
        view.dispatch(tr.scrollIntoView());
        // If a standalone image block already created the following paragraph,
        // consume Enter; otherwise let ProseMirror split into a new line below the link.
        return result.replacedWholeBlock;
      },
      handleDOMEvents: {
        blur(view) {
          flushMarkdownReferences(ctx, view, true);
          return false;
        },
        compositionend(view) {
          if (compositionTimer !== null) clearTimeout(compositionTimer);
          // ProseMirror's endComposition flushes DOM changes after 20ms; check after it settles.
          compositionTimer = setTimeout(() => {
            compositionTimer = null;
            flushMarkdownReferences(ctx, view, false);
          }, 30);
          return false;
        },
      },
    },
    view() {
      return {
        update(view) {
          flushMarkdownReferences(ctx, view, false);
        },
        destroy() {
          if (compositionTimer !== null) {
            clearTimeout(compositionTimer);
            compositionTimer = null;
          }
        },
      };
    },
  });
}

export function normalizeLinkEditorInput(target: Element) {
  const input = target.closest('.link-edit')?.querySelector<HTMLInputElement>('.input-area');
  const href = input?.value.trim();
  if (!input || !href) return;
  const windows = isWindowsPath(href);
  const normalized = windows
    ? absolutePath(href).replaceAll('\\', '/')
    : href
        .replace(/^file:\/\/\/(?=[a-z]:\/)/i, '')
        .replace(/^file:\/\/(?=\/)/i, '')
        .replace(/^file:(?=\/\/)/i, '');
  const escaped = windows && href.includes('\\') ? normalized.replaceAll('#', '%23') : normalized;
  const reference = escaped.replace(/^([a-z]):(?=\/)/i, '$1%3A');
  if (reference === href) return;
  input.value = reference;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function isInsideOpenMarkdownTargetText(before: string): boolean {
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i]!;
    if (ch === '\n' || ch === '\r') return false;
    if (ch !== '(' && ch !== ')') continue;
    if (isEscaped(before, i)) continue;
    if (ch === ')') {
      depth++;
    } else if (ch === '(') {
      if (depth > 0) {
        depth--;
      } else {
        return (
          i >= 2 &&
          before[i - 1] === ']' &&
          !isEscaped(before, i - 1) &&
          findMatchingOpen(before, i - 1, '[', ']') >= 0
        );
      }
    }
  }
  return false;
}

function isInsideOpenMarkdownTarget(state: EditorState): boolean {
  const { $from } = state.selection;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  return isInsideOpenMarkdownTargetText(before);
}

export function windowsPathPaste(ctx: Ctx) {
  return new Plugin({
    props: {
      handleDOMEvents: {
        paste(view, event) {
          const clipboard = event.clipboardData;
          const rawText = clipboard?.getData('text/plain') ?? '';
          const text = rawText.trim().replace(/^"(.+)"$/, '$1');
          const { $from, from, to } = view.state.selection;
          if (
            !text ||
            /[\r\n]/.test(text) ||
            clipboard?.files.length ||
            $from.parent.type.spec.code ||
            $from.marks().some((mark) => mark.type.spec.code)
          )
            return false;

          if (isWindowsPath(text)) {
            if (
              isInsideOpenMarkdownTarget(view.state) ||
              !$from.parent.type.allowsMarkType(view.state.schema.marks.link!)
            )
              return false;
            event.preventDefault();
            insertLink(view, text, fileLinkReference(text));
            return true;
          }

          const html = clipboard?.getData('text/html') ?? '';
          const hasSemanticHtml = /<(?:a|img)\b/i.test(html);
          if (hasSemanticHtml) return false;
          const candidate = extractWholeMarkdownReference(rawText.trim());
          if (!candidate) return false;
          const tr = buildReferenceTransaction(ctx, view.state, from, to, candidate);
          if (!tr) return false;
          event.preventDefault();
          view.dispatch(tr.setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, 'skip'));
          return true;
        },
      },
    },
  });
}

function insertLink(view: EditorView, label: string, href: string) {
  const { state } = view;
  const mark = state.schema.marks.link!.create({ href });
  view.dispatch(
    state.tr
      .replaceSelectionWith(state.schema.text(label, [mark]), false)
      .removeStoredMark(mark.type)
      .setMeta(MARKDOWN_LINK_AUTO_RENDER_KEY, 'skip')
      .scrollIntoView(),
  );
}

export async function pickFileLink(view: EditorView) {
  const { doc, selection } = view.state;
  try {
    const path = await invoke('pick_markdown_file');
    if (
      !path ||
      view.isDestroyed ||
      !view.dom.isConnected ||
      view.state.doc !== doc ||
      !view.state.selection.eq(selection)
    )
      return;
    insertLink(
      view,
      pathName(isWindowsPath(path) ? path.replaceAll('\\', '/') : path),
      fileLinkReference(path),
    );
    view.focus();
  } catch (error) {
    showLinkError(error);
  }
}
