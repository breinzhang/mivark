import { parserCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { imageSchema } from '@milkdown/kit/preset/commonmark';
import { InputRule, inputRules } from '@milkdown/kit/prose/inputrules';
import type { Fragment, Node as ProseNode } from '@milkdown/kit/prose/model';
import {
  Plugin,
  TextSelection,
  type EditorState,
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

interface MarkdownCandidate {
  isImage: boolean;
  start: number;
  raw: string;
  label: string;
  inner: string;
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
        quote = null;
        afterWhitespace = false;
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
  for (; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === '\n' || ch === '\r') return -1;
    if (ch !== '>' && ch !== '(' && ch !== ')') continue;
    if (isEscaped(text, i)) continue;
    if (ch === '>' && depth === 0) {
      // Skip an angle-bracketed destination <...> so unbalanced parens inside it stay inert.
      let j = i - 1;
      while (j >= 0 && text[j] !== '\n' && text[j] !== '\r') {
        if (text[j] === '<' && !isEscaped(text, j)) {
          i = j;
          break;
        }
        j--;
      }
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
  state: EditorState,
  replaceFrom: number,
  replaceTo: number,
): { pos: number; size: number } | null {
  const $from = state.doc.resolve(replaceFrom);
  const $to = state.doc.resolve(replaceTo);
  if ($from.depth < 1 || !$from.sameParent($to)) return null;
  if ($from.parent.type.name !== 'paragraph') return null;
  if (replaceFrom !== $from.start() || $to.parentOffset !== $to.parent.content.size) return null;
  const parent = $from.node($from.depth - 1);
  const index = $from.index($from.depth - 1);
  if (!parent.canReplaceWith(index, index + 1, imageBlockSchema.type(ctx))) return null;
  return { pos: $from.before($from.depth), size: $from.parent.nodeSize };
}

function buildImageTransaction(
  ctx: Ctx,
  state: EditorState,
  replaceFrom: number,
  replaceTo: number,
  src: string,
  alt: string,
  title: string | null,
): Transaction {
  const wholeParagraph = canReplaceWholeParagraphWithImageBlock(ctx, state, replaceFrom, replaceTo);
  if (wholeParagraph) {
    const blockNode = createImageBlockNode(ctx, src, alt, title);
    const tr = state.tr.replaceWith(
      wholeParagraph.pos,
      wholeParagraph.pos + wholeParagraph.size,
      blockNode,
    );
    const afterPos = wholeParagraph.pos + blockNode.nodeSize;
    const $after = tr.doc.resolve(Math.min(afterPos, tr.doc.content.size));
    if (!$after.nodeAfter && state.schema.nodes.paragraph) {
      tr.insert(afterPos, state.schema.nodes.paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, afterPos + 1));
    } else {
      tr.setSelection(TextSelection.near($after, 1));
    }
    return tr.scrollIntoView();
  }
  const inlineNode = imageSchema.type(ctx).create({ src, alt, title: title ?? '' });
  return state.tr.replaceWith(replaceFrom, replaceTo, inlineNode).scrollIntoView();
}

function rewriteFragmentLinkHref(
  state: EditorState,
  fragment: Fragment,
  href: string,
  title: string | null,
): ProseNode[] {
  const linkType = state.schema.marks.link!;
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
  state: EditorState,
  fragment: Fragment,
  href: string,
  title: string | null,
): ProseNode[] | null {
  const linkType = state.schema.marks.link;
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

function buildReferenceTransaction(
  ctx: Ctx,
  state: EditorState,
  replaceFrom: number,
  replaceTo: number,
  candidate: MarkdownCandidate,
  fromDocument = false,
): Transaction | null {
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
    if (hasEmbeddedNode) return null;
    if (exactAstMatch && astNode && astNode.type === 'image') {
      return buildImageTransaction(
        ctx,
        state,
        replaceFrom,
        replaceTo,
        astNode.url ?? '',
        astNode.alt ?? '',
        astNode.title ?? null,
      );
    }
    const { destination, title } = splitDestinationAndTitle(candidate.inner);
    const src = destination ? normalizeTargetReference(destination) : '';
    return buildImageTransaction(ctx, state, replaceFrom, replaceTo, src, candidate.label, title);
  }

  const linkType = state.schema.marks.link;
  if (!linkType || !state.doc.resolve(replaceFrom).parent.type.allowsMarkType(linkType))
    return null;

  if (hasEmbeddedNode) {
    if (!fromDocument) return null;
    let href: string;
    let title: string | null;
    if (exactAstMatch && astNode && astNode.type === 'link') {
      href = astNode.url ?? '';
      title = astNode.title ?? null;
    } else {
      const parsedFallback = splitDestinationAndTitle(candidate.inner);
      href = parsedFallback.destination ? normalizeTargetReference(parsedFallback.destination) : '';
      title = parsedFallback.title;
    }
    if (!href.trim()) return null;
    const labelFrom = replaceFrom + 1;
    const labelTo = labelFrom + candidate.label.length;
    if (
      labelTo > replaceTo ||
      state.doc.textBetween(labelFrom, labelTo, undefined, '\ufffc') !== candidate.label
    ) {
      return null;
    }
    const marked = applyLinkMarkToFragment(
      state,
      state.doc.slice(labelFrom, labelTo).content,
      href,
      title,
    );
    if (!marked) return null;
    return state.tr
      .replaceWith(replaceFrom, replaceTo, marked)
      .removeStoredMark(linkType)
      .scrollIntoView();
  }

  if (exactAstMatch && astNode && astNode.type === 'link') {
    const rawUrl = astNode.url ?? '';
    if (!rawUrl.trim()) return null;
    const title = astNode.title ?? null;
    const parsed = ctx.get(parserCtx)(candidate.raw);
    const content = parsed?.firstChild?.content;
    if (content && content.size > 0) {
      return state.tr
        .replaceWith(replaceFrom, replaceTo, rewriteFragmentLinkHref(state, content, rawUrl, title))
        .removeStoredMark(linkType)
        .scrollIntoView();
    }
    const display = candidate.label || pathName(rawUrl) || rawUrl;
    return state.tr
      .replaceWith(
        replaceFrom,
        replaceTo,
        state.schema.text(display, [linkType.create({ href: rawUrl, title })]),
      )
      .removeStoredMark(linkType)
      .scrollIntoView();
  }

  const { destination, title } = splitDestinationAndTitle(candidate.inner);
  if (!destination) return null;
  const href = normalizeTargetReference(destination);
  const display = candidate.label || pathName(destination.replaceAll('\\', '/')) || destination;
  const mark = linkType.create({ href, title });
  return state.tr
    .replaceWith(replaceFrom, replaceTo, state.schema.text(display, [mark]))
    .removeStoredMark(linkType)
    .scrollIntoView();
}

export function markdownLinkInput(ctx: Ctx) {
  return inputRules({
    rules: [
      new InputRule(
        /[^\n]*\]\([^\n]*\)$/,
        (state, match, from, to) => {
          const input = match[0]!;
          const candidate = extractTrailingMarkdownReference(input);
          if (!candidate) return null;
          return buildReferenceTransaction(ctx, state, from + candidate.start, to, candidate, true);
        },
        { inCodeMark: false },
      ),
    ],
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

function isInsideOpenMarkdownTarget(state: EditorState): boolean {
  const { $from } = state.selection;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  return /!?\[[^\n\]]*\]\([^\n)]*$/.test(before);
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
          view.dispatch(tr);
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
